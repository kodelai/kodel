/**
 * The skills of a project on this machine (`docs/skills.md`): where each source keeps its folders, how a folder is
 * read and checked, the store that keeps every version a run pinned, and the catalog a role sees.
 *
 * - The project's own skills are under the state base (`<project folder>/skills/<name>/`, saved by a person or by an
 *   accepted proposal) or in the repository (`.kodel/skills/<name>/`), as the person chose (`skills.store`); found as
 *   the pipelines' place is when not chosen. In the repository they are read from the committed `HEAD`, never from
 *   the working tree: an agent of a run can write the files, and what the next step or the manager is given must not
 *   change with that.
 * - The node's are under the state base (`<base>/skills/node/<name>/`).
 * - Kodel's own come with the build (`kodel`), a plugin's with the plugin.
 * - The store keeps every version a run pinned (`<base>/skills/store/<hash>.json`) and never removes one: a run is
 *   given what it pinned, and the history can tell two versions apart.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import {
  type CatalogSkill,
  KodelError,
  type PinnedSkill,
  parseSkillHead,
  redactText,
  renderSkillText,
  resolveSkillCatalog,
  SKILL_FILE,
  SKILL_MAX_BYTES,
  SKILL_MAX_FILES,
  SKILL_ROLES,
  type SkillCatalog,
  type SkillEntry,
  type SkillFile,
  type SkillList,
  type SkillRole,
  type SkillSourceKind,
  type SkillStore,
  skillContentKey,
  skillEntryRef,
  skillFilesProblems,
  skillsToPin,
  skillToolNames,
} from "@kodel-ai/pipeline-core";
import type { SkillSettings } from "@kodel-ai/pipeline-core/node";
import { parse } from "yaml";
import { git } from "./git-run";
import { type ProjectHome, projectHome, readProjectSettings } from "./project-settings";
import { realPath } from "./real-path";
import { SESSION_SKILLS_DIR } from "./sandbox/policy";
import { resolveBase } from "./storage-paths";

/** The version of a skill: the sha256 of its files (`skillContentKey`). */
export const skillHash = (files: readonly SkillFile[]): string =>
  createHash("sha256").update(skillContentKey(files)).digest("hex");

/**
 * Runs one write of a shared file or folder of skills at a time in this process: two accepts of a person (two requests
 * of the window, a save beside an accept) must not interleave their read and write.
 */
const serials = new Map<string, Promise<unknown>>();
function serial<T>(key: string, run: () => Promise<T>): Promise<T> {
  const before = serials.get(key) ?? Promise.resolve();
  const next = before.then(run, run);
  const kept = next.catch(() => undefined);
  serials.set(key, kept);
  void kept.then(() => {
    if (serials.get(key) === kept) serials.delete(key);
  });
  return next;
}

/** A skill's folder relative to its source: `.kodel/skills` in a repository. */
export const PROJECT_SKILLS_DIR = ".kodel/skills";

// ── reading a folder ────────────────────────────────────────────────────────

const decoder = new TextDecoder("utf-8", { fatal: true });

/** A folder's files as text, or why it cannot be a skill (a link, too many files or bytes, a file that is not text). */
export async function readSkillDir(
  dir: string,
): Promise<{ files: SkillFile[] } | { problems: string[] }> {
  const files: SkillFile[] = [];
  const problems: string[] = [];
  let bytes = 0;
  const walk = async (at: string, prefix: string): Promise<void> => {
    let names: string[];
    try {
      names = (await readdir(at)).sort();
    } catch {
      problems.push(`cannot read ${prefix === "" ? "the folder" : prefix}`);
      return;
    }
    for (const name of names) {
      if (files.length > SKILL_MAX_FILES || bytes > SKILL_MAX_BYTES) return;
      const path = prefix === "" ? name : `${prefix}/${name}`;
      // A file that goes while the folder is read (a save renames the folder aside) is a folder that cannot be read.
      const info = await lstat(join(at, name)).catch(() => undefined);
      if (info === undefined) {
        problems.push(`cannot read ${path}`);
      } else if (info.isSymbolicLink()) {
        problems.push(`"${path}" is a link; a skill keeps files only`);
      } else if (info.isDirectory()) {
        await walk(join(at, name), path);
      } else if (info.isFile()) {
        bytes += info.size;
        if (bytes > SKILL_MAX_BYTES) break;
        const raw = await readFile(join(at, name)).catch(() => undefined);
        if (raw === undefined) {
          problems.push(`cannot read ${path}`);
          continue;
        }
        try {
          files.push({ path, text: decoder.decode(raw) });
        } catch {
          problems.push(`"${path}" is not text; a skill keeps text files only`);
        }
      }
    }
  };
  await walk(dir, "");
  if (files.length > SKILL_MAX_FILES) problems.push(`a skill has at most ${SKILL_MAX_FILES} files`);
  if (bytes > SKILL_MAX_BYTES) problems.push(`a skill has at most ${SKILL_MAX_BYTES} bytes`);
  return problems.length > 0 ? { problems } : { files };
}

/** The skills of a folder of the committed tree (`HEAD`), each as its files, with the problems of each. */
async function readCommittedSkills(
  root: string,
  dir: string,
): Promise<Map<string, { files: SkillFile[] } | { problems: string[] }>> {
  const out = new Map<string, { files: SkillFile[] } | { problems: string[] }>();
  let listing: string;
  try {
    listing = (
      await git(["ls-tree", "-r", "-l", "-z", "--full-tree", "HEAD", "--", `${dir}/`], root)
    ).stdout;
  } catch {
    return out;
  }
  const byName = new Map<string, { mode: string; sha: string; size: number; path: string }[]>();
  for (const line of listing.split("\0")) {
    const m = /^(\d+) (\w+) ([0-9a-f]+) +(-|\d+)\t(.+)$/.exec(line);
    if (m === null) continue;
    const rest = (m[5] ?? "").slice(dir.length + 1);
    const slash = rest.indexOf("/");
    if (slash < 0) continue;
    const name = rest.slice(0, slash);
    const list = byName.get(name) ?? [];
    list.push({
      mode: m[1] ?? "",
      sha: m[3] ?? "",
      size: Number(m[4]) || 0,
      path: rest.slice(slash + 1),
    });
    byName.set(name, list);
  }
  for (const [name, list] of byName) {
    const problems: string[] = [];
    const files: SkillFile[] = [];
    if (list.length > SKILL_MAX_FILES) {
      out.set(name, { problems: [`a skill has at most ${SKILL_MAX_FILES} files`] });
      continue;
    }
    // The sizes first: a huge file is never read to be refused.
    const total = list.reduce((n, item) => n + item.size, 0);
    if (total > SKILL_MAX_BYTES) {
      out.set(name, { problems: [`a skill has at most ${SKILL_MAX_BYTES} bytes`] });
      continue;
    }
    let bytes = 0;
    for (const item of list) {
      if (item.mode === "120000") {
        problems.push(`"${item.path}" is a link; a skill keeps files only`);
        continue;
      }
      if (item.mode === "160000") continue;
      const blob = await git(["cat-file", "blob", item.sha], root);
      bytes += Buffer.byteLength(blob.stdout);
      if (blob.stdout.includes("�") || blob.stdout.includes("\u0000")) {
        problems.push(`"${item.path}" is not text; a skill keeps text files only`);
        continue;
      }
      files.push({ path: item.path, text: blob.stdout });
    }
    if (bytes > SKILL_MAX_BYTES) problems.push(`a skill has at most ${SKILL_MAX_BYTES} bytes`);
    out.set(name, problems.length > 0 ? { problems } : { files });
  }
  return out;
}

/** A skill's files as an entry of a source, or its problems. The folder's name is the skill's name. */
export function skillEntryOf(
  source: SkillSourceKind,
  folder: string,
  files: readonly SkillFile[],
  options: { plugin?: string; roles?: SkillRole[]; explicit?: boolean } = {},
): { entry: SkillEntry } | { problems: string[] } {
  const problems = skillFilesProblems(files, (text) => redactText(text));
  const head = files.find((f) => f.path === SKILL_FILE);
  if (head === undefined) return { problems };
  const parsed = parseSkillHead(head.text, (yaml) => parse(yaml));
  if ("problems" in parsed) return { problems: [...problems, ...parsed.problems] };
  if (parsed.head.name !== folder) {
    problems.push(`the frontmatter names "${parsed.head.name}" and the folder is "${folder}"`);
  }
  if (problems.length > 0) return { problems };
  const tools = files.flatMap((f) => skillToolNames(f.text));
  return {
    entry: {
      source,
      ...(options.plugin === undefined ? {} : { plugin: options.plugin }),
      name: parsed.head.name,
      description: parsed.head.description,
      roles: options.roles ?? parsed.head.roles,
      ...((options.explicit ?? parsed.explicit) ? { explicit: true } : {}),
      hash: skillHash(files),
      ...(tools.length === 0 ? {} : { tools: [...new Set(tools)] }),
    },
  };
}

// ── the store ───────────────────────────────────────────────────────────────

const storedSchemaCheck = (raw: unknown): SkillFile[] | undefined => {
  if (typeof raw !== "object" || raw === null) return undefined;
  const { v, files } = raw as { v?: unknown; files?: unknown };
  if (v !== 1 || !Array.isArray(files)) return undefined;
  const out: SkillFile[] = [];
  for (const f of files) {
    if (typeof f !== "object" || f === null) return undefined;
    const { path, text } = f as { path?: unknown; text?: unknown };
    if (typeof path !== "string" || typeof text !== "string") return undefined;
    out.push({ path, text });
  }
  return out;
};

/** Every version of a skill a run pinned, by its hash; a version that does not hash to its name is not given. */
export class FileSkillStore implements SkillStore {
  constructor(readonly dir: string) {}

  async put(files: readonly SkillFile[]): Promise<string> {
    const hash = skillHash(files);
    const file = join(this.dir, `${hash}.json`);
    try {
      await lstat(file);
      return hash;
    } catch {
      // not kept yet
    }
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const tmp = join(this.dir, `.${hash}.${randomUUID()}.tmp`);
    await writeFile(tmp, JSON.stringify({ v: 1, files }), { mode: 0o600 });
    await rename(tmp, file);
    return hash;
  }

  async get(hash: string): Promise<SkillFile[] | undefined> {
    if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
    let text: string;
    try {
      text = await readFile(join(this.dir, `${hash}.json`), "utf8");
    } catch {
      return undefined;
    }
    let files: SkillFile[] | undefined;
    try {
      files = storedSchemaCheck(JSON.parse(text));
    } catch {
      return undefined;
    }
    return files !== undefined && skillHash(files) === hash ? files : undefined;
  }
}

// ── the sources ─────────────────────────────────────────────────────────────

/** A skill of kodel's own, as the build carries it. */
export interface BuiltinSkill {
  name: string;
  files: SkillFile[];
  roles?: SkillRole[];
}

/** A plugin's skills as the plugins list them: entries and their files. */
export interface PluginSkills {
  entries: SkillEntry[];
  files(entry: SkillEntry): Promise<SkillFile[] | undefined>;
}

export interface LocalSkillsOptions {
  /** Opened for the session of an automation (`LiveCatalog.automation`). */
  automation?: true;
  /** The project's root; without it only the node's and kodel's skills are listed. */
  root?: string;
  env?: Record<string, string | undefined>;
  /** The project's place under the state base, when the caller has it (a project of the node). */
  home?: ProjectHome;
  /** Kodel's own skills. */
  builtin?: readonly BuiltinSkill[];
  /** The skills of the project's trusted plugins. */
  plugins?: () => Promise<PluginSkills>;
}

/** Where the project's own skills are, as the settings say or as found. */
export interface ProjectSkillsPlace {
  store: "home" | "project";
  chosen: boolean;
  /** `<project folder>/skills`. */
  homeDir: string;
  /** The repository's root, whose committed `.kodel/skills` is read. */
  root: string;
}

interface Listed {
  entry: SkillEntry;
  files: () => Promise<SkillFile[] | undefined>;
}

export interface SkillProblem {
  ref: string;
  problems: string[];
  /** A version committed in the repository that waits for a person to accept it. */
  pending?: string;
}

/** Why a committed version of a project's skill is not given. */
export const PENDING_VERSION =
  "this version is committed in the repository and waits for a person to accept it (kodel skill accept, or Accept in the Skills section of the project's settings)";

/** `<project folder>/skills/.accepted.json`: the versions of the repository's skills a person accepted. */
const acceptedFile = (homeDir: string) => join(homeDir, ".accepted.json");

async function readAcceptedVersions(homeDir: string): Promise<Record<string, string[]>> {
  try {
    const raw = JSON.parse(await readFile(acceptedFile(homeDir), "utf8")) as {
      v?: unknown;
      versions?: unknown;
    };
    if (raw.v !== 1 || typeof raw.versions !== "object" || raw.versions === null) return {};
    const out: Record<string, string[]> = {};
    for (const [name, list] of Object.entries(raw.versions as Record<string, unknown>)) {
      if (Array.isArray(list))
        out[name] = list.filter((h): h is string => /^[0-9a-f]{64}$/.test(String(h)));
    }
    return out;
  } catch {
    return {};
  }
}

/** A person accepts a version of a project's skill kept in the repository. */
export async function acceptSkillVersion(
  homeDir: string,
  name: string,
  hash: string,
): Promise<void> {
  if (!/^[0-9a-f]{64}$/.test(hash))
    throw new KodelError("INVALID_ARGUMENTS", "not a version of a skill");
  await serial(`accepted:${homeDir}`, async () => {
    const versions = await readAcceptedVersions(homeDir);
    const list = [...(versions[name] ?? []).filter((h) => h !== hash), hash].slice(-50);
    versions[name] = list;
    const dir = await safeFolder(join(homeDir, ".."), ["skills"]);
    const tmp = join(dir, `.accepted.${randomUUID()}.tmp`);
    await writeFile(tmp, `${JSON.stringify({ v: 1, versions }, null, 1)}\n`, { mode: 0o600 });
    await rename(tmp, acceptedFile(homeDir));
  });
}

/** The node's folder of skills and the store under the state base. */
export const nodeSkillsDir = (base: string): string => join(base, "skills", "node");
export const skillStoreDir = (base: string): string => join(base, "skills", "store");

/** Everything a project's agents may be given, from every source, and the store of the versions. */
export class LocalSkills {
  readonly store: FileSkillStore;
  private readonly base: string;

  constructor(private readonly options: LocalSkillsOptions) {
    this.base = resolveBase((options.env ?? process.env) as Record<string, string | undefined>);
    this.store = new FileSkillStore(skillStoreDir(this.base));
  }

  private async home(): Promise<ProjectHome | undefined> {
    if (this.options.home !== undefined) return this.options.home;
    if (this.options.root === undefined) return undefined;
    try {
      return await projectHome(
        this.options.root,
        (this.options.env ?? process.env) as Record<string, string | undefined>,
      );
    } catch {
      return undefined;
    }
  }

  /** The person's settings of the project's skills; the defaults without a project. */
  async settings(): Promise<SkillSettings> {
    const home = await this.home();
    if (home === undefined) return { engine_builtin: true, personal: true };
    return (await readProjectSettings(home)).skills;
  }

  async place(): Promise<ProjectSkillsPlace | undefined> {
    const home = await this.home();
    if (home === undefined) return undefined;
    const homeDir = join(home.folder, "skills");
    // Never found from the repository: a commit of an agent must not move where the project's skills come from.
    const chosen = (await this.settings()).store;
    return { store: chosen ?? "home", chosen: chosen !== undefined, homeDir, root: home.root };
  }

  /** The files of a project's skill as committed in the repository (a version that waits for the person). */
  async committedFiles(name: string): Promise<SkillFile[] | undefined> {
    const place = await this.place();
    if (place?.store !== "project") return undefined;
    const read = (await readCommittedSkills(place.root, PROJECT_SKILLS_DIR)).get(name);
    return read !== undefined && "files" in read ? read.files : undefined;
  }

  /**
   * A person accepts the committed version of a project's skill kept in the repository (`kodel skill accept`): from
   * now on it is given. `hash` is the version the person was shown; another one now refuses.
   */
  async acceptCommitted(name: string, hash?: string): Promise<{ ref: string; hash: string }> {
    const place = await this.place();
    if (place?.store !== "project") {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        "the project keeps its skills under the state base: nothing to accept",
      );
    }
    const read = (await readCommittedSkills(place.root, PROJECT_SKILLS_DIR)).get(name);
    if (read === undefined || !("files" in read)) {
      throw new KodelError("INVALID_ARGUMENTS", `the repository has no skill "${name}" committed`);
    }
    const made = skillEntryOf("project", name, read.files);
    if ("problems" in made) throw new KodelError("INVALID_ARGUMENTS", made.problems.join("; "));
    if (hash !== undefined && hash !== made.entry.hash) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        "the skill changed since it was shown: look at it again",
      );
    }
    await acceptSkillVersion(place.homeDir, name, made.entry.hash);
    return { ref: `project.${name}`, hash: made.entry.hash };
  }

  /** The folder a person's save or an accepted proposal writes a project's skill to (the state base's place). */
  async projectHomeDir(): Promise<string | undefined> {
    return (await this.place())?.homeDir;
  }

  /** The state base the node's skills and the proposals live under. */
  stateBase(): string {
    return this.base;
  }

  nodeDir(): string {
    return nodeSkillsDir(this.base);
  }

  private async fromDir(
    source: "project" | "node",
    dir: string,
    out: Listed[],
    bad: SkillProblem[],
  ) {
    let names: string[];
    try {
      names = (await readdir(dir, { withFileTypes: true }))
        .filter((d) => d.isDirectory() && !d.name.startsWith("."))
        .map((d) => d.name)
        .sort();
    } catch {
      return;
    }
    for (const name of names) {
      const read = await readSkillDir(join(dir, name));
      const made = "files" in read ? skillEntryOf(source, name, read.files) : read;
      if ("problems" in made) {
        bad.push({ ref: `${source}.${name}`, problems: made.problems });
        continue;
      }
      const files = "files" in read ? read.files : [];
      out.push({ entry: made.entry, files: async () => files });
    }
  }

  /** Every skill of every source as it is now, and the folders that break a rule. */
  async list(): Promise<{ listed: Listed[]; problems: SkillProblem[] }> {
    const listed: Listed[] = [];
    const problems: SkillProblem[] = [];
    const place = await this.place();
    if (place?.store === "home") {
      await this.fromDir("project", place.homeDir, listed, problems);
    } else if (place?.store === "project") {
      // A version committed in the repository is given only once a person accepted it: an agent of a run can commit.
      const accepted = await readAcceptedVersions(place.homeDir);
      for (const [name, read] of await readCommittedSkills(place.root, PROJECT_SKILLS_DIR)) {
        const made = "files" in read ? skillEntryOf("project", name, read.files) : read;
        if ("problems" in made) {
          problems.push({ ref: `project.${name}`, problems: made.problems });
          continue;
        }
        if (!(accepted[name] ?? []).includes(made.entry.hash)) {
          problems.push({
            ref: `project.${name}`,
            problems: [PENDING_VERSION],
            pending: made.entry.hash,
          });
          continue;
        }
        const files = "files" in read ? read.files : [];
        listed.push({ entry: made.entry, files: async () => files });
      }
    }
    await this.fromDir("node", this.nodeDir(), listed, problems);
    for (const skill of this.options.builtin ?? []) {
      // Kodel's skills are for sessions and buttons: a run's step gets one only where its pipeline names it.
      const made = skillEntryOf("kodel", skill.name, skill.files, {
        ...(skill.roles === undefined ? {} : { roles: skill.roles }),
        explicit: true,
      });
      if ("problems" in made) {
        problems.push({ ref: `kodel.${skill.name}`, problems: made.problems });
        continue;
      }
      listed.push({ entry: made.entry, files: async () => skill.files });
    }
    if (this.options.plugins !== undefined) {
      try {
        const plugins = await this.options.plugins();
        for (const entry of plugins.entries) {
          listed.push({ entry, files: () => plugins.files(entry) });
        }
      } catch {
        // A plugin that cannot list its skills gives none; its own screen says why.
      }
    }
    return { listed, problems };
  }

  /** The catalog of a role (every role without one), as the person's settings resolve it. */
  async catalog(
    role?: SkillRole,
  ): Promise<SkillCatalog & { problems: SkillProblem[]; settings: SkillSettings }> {
    const settings = await this.settings();
    const { listed, problems } = await this.list();
    const catalog = resolveSkillCatalog(
      listed.map((l) => l.entry),
      {
        ...(role === undefined ? {} : { role }),
        ...(settings.precedence === undefined ? {} : { precedence: settings.precedence }),
        ...(settings.disabled === undefined ? {} : { disabled: settings.disabled }),
      },
    );
    return { ...catalog, problems, settings };
  }

  /** The files of a skill of the catalog as it is now. */
  async filesOf(ref: string): Promise<SkillFile[] | undefined> {
    const { listed } = await this.list();
    const found = listed.find((l) => skillEntryRef(l.entry) === ref);
    return found === undefined ? undefined : found.files();
  }

  /**
   * Pin the skills a run's steps may be given: every version is put in the store first, so the run never names one
   * the store lacks. `missing` are the references no skill of the worker's catalog meets.
   */
  async pin(
    lists: Iterable<SkillList | undefined>,
  ): Promise<{ pinned: PinnedSkill[]; missing: string[] }> {
    const settings = await this.settings();
    const { listed } = await this.list();
    const catalog = resolveSkillCatalog(
      listed.map((l) => l.entry),
      {
        role: "worker",
        ...(settings.precedence === undefined ? {} : { precedence: settings.precedence }),
        ...(settings.disabled === undefined ? {} : { disabled: settings.disabled }),
      },
    );
    const { pinned, missing } = skillsToPin(lists, catalog.skills);
    const kept: PinnedSkill[] = [];
    for (const p of pinned) {
      const from = listed.find((l) => skillEntryRef(l.entry) === p.ref);
      const files = from === undefined ? undefined : await from.files();
      if (files === undefined) {
        missing.push(p.ref);
        continue;
      }
      const hash = await this.store.put(files);
      kept.push({ ...p, hash });
    }
    return { pinned: kept, missing };
  }

  /**
   * Fill the folder of a session's skills (`docs/skills.md`, "Sessions"): every skill of the role's catalog, as
   * `<dir>/.claude/skills/<agent name>/`, its frontmatter naming it as the agent calls it. What was there is replaced.
   * Returns the names an agent calls the skills by.
   */
  async writeSessionCatalog(
    home: string,
    session: string,
    role: SkillRole,
    toolName?: (plugin: string, tool: string) => string,
    /** Several conversations share the home (the node's manager): the others' folders stay until a week old. */
    shared = false,
    /** The engine whose names a plugin's tools take (`toolName`), kept so a later refill names them the same. */
    engine?: string,
  ): Promise<{ dir: string; names: string[]; record?: string }> {
    // The home is the session's: its agent can write there. The folder is made new at every start, every part of
    // its way checked to be a folder and no link, so a link an agent left cannot send a write or a removal elsewhere.
    const parent = await safeFolder(home, [SESSION_SKILLS_DIR]);
    for (const old of await readdir(parent).catch(() => [] as string[])) {
      if (old !== session && !old.startsWith(`${session}.`)) continue;
      if (shared) {
        const info = await lstat(join(parent, old)).catch(() => undefined);
        if (info !== undefined && Date.now() - info.mtimeMs < SHARED_CATALOG_KEEP_MS) continue;
      }
      // `rm` removes a link itself and never what it names; the folder above was checked.
      await rm(join(parent, old), { recursive: true, force: true });
    }
    const folder = `${session}.${randomUUID().slice(0, 8)}`;
    const dir = await safeFolder(parent, [folder, ".claude", "skills"]);
    const { names, given } = await this.fillCatalog(dir, role, toolName);
    // Kept while the session lives: a skill a person accepts later is written into it (`refreshLiveCatalogs`).
    const record: LiveCatalog = {
      v: LIVE_CATALOG_VERSION,
      home,
      folder,
      role,
      made: Date.now(),
      skills: given,
      ...(this.options.root === undefined ? {} : { root: this.options.root }),
      ...(engine === undefined ? {} : { engine }),
      ...(this.options.automation === undefined ? {} : { automation: true as const }),
    };
    // No record kept, none given: an adapter with no record reads the folder once, as kodel wrote it now.
    const kept = await writeLiveCatalog(this.base, record).then(
      () => true,
      () => false,
    );
    return {
      dir: join(dir, "..", ".."),
      names,
      ...(kept ? { record: liveFile(this.base, record) } : {}),
    };
  }

  /**
   * The catalog of a role written into a session's folder of skills, in place of what kodel wrote there before. Returns
   * the names and, for each, the hash and description of what was written: an engine adapter that reads the folder
   * takes a skill only when its files have that hash (`LiveCatalog.skills`).
   */
  async fillCatalog(
    dir: string,
    role: SkillRole,
    toolName?: (plugin: string, tool: string) => string,
  ): Promise<{ names: string[]; given: Record<string, GivenSkill> }> {
    const catalog = await this.catalog(role);
    const { listed } = await this.list();
    const names: string[] = [];
    const given: Record<string, GivenSkill> = {};
    const wanted = new Map<string, SkillFile[]>();
    for (const skill of catalog.skills.slice(0, MAX_CATALOG_SKILLS)) {
      const files = await listed.find((l) => skillEntryRef(l.entry) === skill.ref)?.files();
      if (files === undefined) continue;
      given[skill.agent_name] = { hash: "", description: skill.description };
      wanted.set(
        skill.agent_name,
        files.map((f) =>
          f.path === SKILL_FILE
            ? {
                ...f,
                text: renderSkillText(f.text, skill.agent_name, (tool) =>
                  skill.plugin === undefined || toolName === undefined
                    ? undefined
                    : toolName(skill.plugin, tool),
                ),
              }
            : f,
        ),
      );
    }
    // A skill that is no longer given leaves; `rm` removes a link itself and never what it names.
    for (const old of await readdir(dir).catch(() => [] as string[])) {
      // `.<name>.<id>.tmp` and `.old` are a write of `writeSkillDir` going on, never a skill.
      if (!wanted.has(old) && !old.startsWith("."))
        await rm(join(dir, old), { recursive: true, force: true });
    }
    for (const [name, files] of wanted) {
      const hash = skillHash(files);
      const entry = given[name];
      if (entry !== undefined) entry.hash = hash;
      const now = await readSkillDir(join(dir, name)).catch(() => undefined);
      // Rewritten only when it differs: an engine that watches the folder sees a change only where there is one.
      if (now !== undefined && "files" in now && skillHash(now.files) === hash) {
        names.push(name);
        continue;
      }
      await rm(join(dir, name), { recursive: true, force: true });
      await writeSkillDir(join(dir, name), files);
      names.push(name);
    }
    for (const name of Object.keys(given)) if (!names.includes(name)) delete given[name];
    return { names, given };
  }

  /** A pinned version's files from the store. */
  async pinnedFiles(skill: Pick<PinnedSkill, "hash">): Promise<SkillFile[] | undefined> {
    return this.store.get(skill.hash);
  }
}

/** The text of a skill's `SKILL.md` among its files. */
export const skillMainText = (files: readonly SkillFile[]): string | undefined =>
  files.find((f) => f.path === SKILL_FILE)?.text;

/** Refuse a start whose pipeline names skills no source has. */
export function skillsUnavailableError(missing: readonly string[]): KodelError {
  return new KodelError(
    "SKILL_UNAVAILABLE",
    `the pipeline names skills there are none of: ${missing.join(", ")}. Add them (a project's or the node's skill), turn them back on in the project's settings, or mark the entries optional`,
  );
}

/** How long the folder of a conversation that shares its home with others is kept. */
const SHARED_CATALOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** The most skills a session's folder holds. */
export const MAX_CATALOG_SKILLS = 200;

/**
 * `<base>/<parts...>`, each part made where it is missing and checked: a folder of its own, no link, and the path is
 * where it says (its real path is the real base's, part by part). A link in the way is refused, never followed.
 */
// ── the catalogs of live sessions ───────────────────────────────────────────

export const LIVE_CATALOG_VERSION = 1;
/** A record past this age is dropped: no session keeps its folder longer. */
const LIVE_CATALOG_KEEP_MS = 7 * 24 * 60 * 60 * 1000;

/** A skill kodel wrote into a session's folder: the hash of its files there, and its description. */
export interface GivenSkill {
  hash: string;
  description: string;
}

/**
 * A session's folder of skills, kept by kodel under the state base so a skill accepted later reaches it. The state base
 * is closed to the session's agent: what `skills` says is what kodel wrote, whatever the agent did to its folder since.
 */
export interface LiveCatalog {
  v: typeof LIVE_CATALOG_VERSION;
  /** The session's home, and the folder kodel made in its `kodel-skills`. */
  home: string;
  folder: string;
  role: SkillRole;
  /** When the session's folder was made (ms): the record's age, which a refill does not renew. */
  made?: number;
  /** What kodel wrote there last, by the name the agent calls each skill. */
  skills?: Record<string, GivenSkill>;
  /** The project, for a worker's catalog. */
  root?: string;
  engine?: string;
  /** The session of an automation: some of kodel's own skills are not for it. */
  automation?: true;
}

const liveDir = (base: string) => join(base, "skills", "live");
const liveFile = (base: string, c: Pick<LiveCatalog, "home" | "folder">) =>
  join(
    liveDir(base),
    `${createHash("sha256").update(`${c.home}\u0000${c.folder}`).digest("hex").slice(0, 32)}.json`,
  );

async function writeLiveCatalog(base: string, record: LiveCatalog): Promise<void> {
  await mkdir(liveDir(base), { recursive: true, mode: 0o700 });
  // Whole or not at all: an engine's adapter reads it while a refill writes it.
  const file = liveFile(base, record);
  const temp = `${file}.${randomUUID().slice(0, 8)}.tmp`;
  await writeFile(temp, `${JSON.stringify(record)}\n`, { mode: 0o600 });
  await rename(temp, file);
}

function liveCatalogOf(raw: unknown): LiveCatalog | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const r = raw as Record<string, unknown>;
  const str = (k: string) =>
    typeof r[k] === "string" && r[k] !== "" ? (r[k] as string) : undefined;
  const home = str("home");
  const folder = str("folder");
  const role = str("role");
  if (r.v !== LIVE_CATALOG_VERSION || home === undefined || folder === undefined) return undefined;
  if (!(SKILL_ROLES as readonly string[]).includes(role ?? "")) return undefined;
  if (folder.includes("/") || folder.includes("\\") || folder.startsWith(".")) return undefined;
  const root = str("root");
  const engine = str("engine");
  const made = typeof r.made === "number" && Number.isFinite(r.made) ? r.made : undefined;
  const skills = givenSkillsOf(r.skills);
  return {
    v: LIVE_CATALOG_VERSION,
    home,
    folder,
    role: role as SkillRole,
    ...(made === undefined ? {} : { made }),
    ...(skills === undefined ? {} : { skills }),
    ...(root === undefined ? {} : { root }),
    ...(engine === undefined ? {} : { engine }),
    ...(r.automation === true ? { automation: true as const } : {}),
  };
}

function givenSkillsOf(raw: unknown): Record<string, GivenSkill> | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const out: Record<string, GivenSkill> = {};
  for (const [name, value] of Object.entries(raw as Record<string, unknown>)) {
    // The names an agent calls a skill by: a plugin's carry its plugin's name too.
    if (!/^[a-z][a-z0-9-]{0,127}$/.test(name) || typeof value !== "object" || value === null)
      continue;
    const v = value as Record<string, unknown>;
    if (typeof v.hash !== "string" || !/^[0-9a-f]{64}$/.test(v.hash)) continue;
    out[name] = {
      hash: v.hash,
      description: typeof v.description === "string" ? v.description : "",
    };
  }
  return out;
}

/** The record of a session's folder of skills, as kodel last wrote it; undefined when there is none or it is not one. */
export async function readLiveCatalog(file: string): Promise<LiveCatalog | undefined> {
  return liveCatalogOf(
    await readFile(file, "utf8").then(
      (t) => JSON.parse(t) as unknown,
      () => undefined,
    ),
  );
}

/**
 * Write the catalog again into the folder of every session that still has one, after a person changed a skill: an
 * engine that watches its folder (claude) is given the change in the running session. A record whose folder is gone,
 * or that is a week old, is dropped. `open` gives the skills of a catalog's project (none: the node's manager).
 */
export async function refreshLiveCatalogs(
  base: string,
  open: (
    catalog: LiveCatalog,
  ) => { skills: LocalSkills; toolName?: (plugin: string, tool: string) => string } | undefined,
  now = Date.now(),
): Promise<number> {
  // One refill at a time: two at once would remove each other's writes and keep a record of the older catalog.
  return serial(`live:${base}`, () => refreshAll(base, open, now));
}

async function refreshAll(
  base: string,
  open: Parameters<typeof refreshLiveCatalogs>[1],
  now: number,
): Promise<number> {
  let refreshed = 0;
  for (const name of await readdir(liveDir(base)).catch(() => [] as string[])) {
    if (!name.endsWith(".json")) continue;
    const file = join(liveDir(base), name);
    const info = await lstat(file).catch(() => undefined);
    const record = liveCatalogOf(
      await readFile(file, "utf8").then(
        (t) => JSON.parse(t) as unknown,
        () => undefined,
      ),
    );
    const session =
      record === undefined ? undefined : join(record.home, SESSION_SKILLS_DIR, record.folder);
    const there = session === undefined ? undefined : await lstat(session).catch(() => undefined);
    if (
      record === undefined ||
      info === undefined ||
      now - (record.made ?? info.mtimeMs) > LIVE_CATALOG_KEEP_MS ||
      there === undefined ||
      there.isSymbolicLink() ||
      !there.isDirectory()
    ) {
      await rm(file, { force: true });
      continue;
    }
    try {
      const opened = open(record);
      if (opened === undefined) continue;
      // Every part of the way checked again: the home is the agent's, it may have planted a link since.
      const parent = await safeFolder(record.home, [SESSION_SKILLS_DIR]);
      const dir = await safeFolder(parent, [record.folder, ".claude", "skills"]);
      const { given } = await opened.skills.fillCatalog(dir, record.role, opened.toolName);
      // Written after the folder: an adapter that reads it first finds files the record does not name yet, and waits.
      await writeLiveCatalog(base, { ...record, made: record.made ?? info.mtimeMs, skills: given });
      refreshed += 1;
    } catch {
      // One session's folder that cannot be written keeps what it had; the others are written.
    }
  }
  return refreshed;
}

export async function safeFolder(base: string, parts: readonly string[]): Promise<string> {
  await mkdir(base, { recursive: true, mode: 0o700 });
  let real = await realPath(base);
  let at = base;
  for (const part of parts) {
    if (part === "" || part === "." || part === ".." || part.includes("/") || part.includes("\\")) {
      throw new KodelError("INVALID_ARGUMENTS", `"${part}" is not a name of a folder`);
    }
    at = join(at, part);
    real = join(real, part);
    try {
      await mkdir(at, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = await lstat(at);
    if (info.isSymbolicLink() || !info.isDirectory() || (await realPath(at)) !== real) {
      throw new KodelError(
        "INVALID_ARGUMENTS",
        `${at} is not a folder of its own (a link?): nothing is written there`,
      );
    }
  }
  return at;
}

/** Write a skill's files into a folder, replacing what was there (a person's save, an accepted proposal). */
export async function writeSkillDir(dir: string, files: readonly SkillFile[]): Promise<void> {
  // Beside the folder and hidden (a leading dot): no listing of a source takes a write that goes on for a skill.
  const aside = (end: string) => join(dirname(dir), `.${basename(dir)}.${randomUUID()}.${end}`);
  const tmp = aside("tmp");
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  for (const file of files) {
    const path = join(tmp, ...file.path.split("/"));
    await mkdir(join(path, ".."), { recursive: true, mode: 0o700 });
    await writeFile(path, file.text, { mode: 0o600 });
  }
  const old = aside("old");
  let had = false;
  try {
    await rename(dir, old);
    had = true;
  } catch {
    // nothing there yet
  }
  await mkdir(join(dir, ".."), { recursive: true, mode: 0o700 });
  await rename(tmp, dir);
  if (had) await rm(old, { recursive: true, force: true });
}

export type { CatalogSkill };
