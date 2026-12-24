/**
 * Skills (`docs/skills.md`): a folder with a `SKILL.md` (the open Agent Skills format) that tells an agent how to do a
 * piece of work. Pure: the names, the folder's rules, the `skills` field of a pipeline and of its agent steps, the
 * catalog a role sees, the skills a run pins and what an agent is told of them. Files, hashes and the store of texts
 * are the host's (`SkillStore`, `SkillSource`): nothing here reads a disk or hashes.
 *
 * Three forms of a name: the skill (`migrations`, in its folder and frontmatter), the reference (`project.migrations`,
 * `kodel.design`, `analyzer.fix-findings`, in a pipeline and in the window) and the name an agent sees (`migrations`,
 * `kodel-design`, `analyzer-fix-findings`: one form in every engine).
 *
 * On a run a skill reaches the agent through the answer of its step, whatever drives the run: an invoked skill as its
 * whole text, an issued one as a line the agent reads with `pipeline_skill_read`. A run pins the version (the hash of
 * the folder) of every skill it may give at its start, and gives only those.
 */
import { z } from "zod/v3";
import { CONNECTOR_ID, matchesMask } from "./connectors";

// ── names ───────────────────────────────────────────────────────────────────

/** A skill's own name: lowercase letters, digits and single dashes, starting with a letter. */
export const SKILL_NAME = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){1,40}$/;
/** The longest name an agent sees (the Agent Skills limit every engine keeps). */
export const SKILL_AGENT_NAME_MAX = 64;

export const SKILL_ROLES = ["worker", "manager"] as const;
export type SkillRole = (typeof SKILL_ROLES)[number];

/** Where a skill comes from: the project, the node, kodel itself, or a plugin (its id in `plugin`). */
export type SkillSourceKind = "project" | "node" | "kodel" | "plugin";

/** The sources a reference names by a word; any other word is a plugin's id. */
export const SKILL_SOURCE_WORDS = ["project", "node", "kodel"] as const;

/** The order of the sources when two give the same name to an agent: the first wins. */
export const DEFAULT_SKILL_PRECEDENCE: readonly SkillSourceKind[] = [
  "project",
  "node",
  "plugin",
  "kodel",
];

/** Why a skill's own name is not one, or undefined. `kodel-` is kodel's own prefix. */
export function skillNameProblem(name: string): string | undefined {
  if (!SKILL_NAME.test(name)) {
    return `"${name}" is not a skill name: lowercase letters, digits and single dashes, 2 to 41 long, starting with a letter`;
  }
  if (name.startsWith("kodel-")) return `"${name}": a name starting with "kodel-" is kodel's own`;
  return undefined;
}

/** The id a reference names the source by: the word, or the plugin's id. */
export const skillSourceId = (source: SkillSourceKind, plugin?: string): string =>
  source === "plugin" ? (plugin ?? "") : source;

/** The reference a pipeline writes: `project.migrations`, `kodel.design`, `analyzer.fix-findings`. */
export const skillReference = (source: SkillSourceKind, name: string, plugin?: string): string =>
  `${skillSourceId(source, plugin)}.${name}`;

/** The name an agent sees, the same in every engine: `migrations`, `kodel-design`, `analyzer-fix-findings`. */
export function skillAgentName(source: SkillSourceKind, name: string, plugin?: string): string {
  if (source === "kodel") return `kodel-${name}`;
  if (source === "plugin") return `${plugin ?? ""}-${name}`;
  return name;
}

// ── the folder ──────────────────────────────────────────────────────────────

export const SKILL_FILE = "SKILL.md";
/** The id of a skill an agent proposed (`skill_propose_change`). */
export const SKILL_PROPOSAL_ID = /^skp_[0-9a-f]{12}$/;
export const SKILL_MAX_FILES = 200;
export const SKILL_MAX_BYTES = 1_000_000;

/** One file of a skill's folder, as text, at a path relative to the folder with `/`. */
export interface SkillFile {
  path: string;
  text: string;
}

/** What a `SKILL.md` says of itself. */
export interface SkillHead {
  name: string;
  description: string;
  /** Who it is offered to; `worker` when the frontmatter names none. */
  roles: SkillRole[];
  /** The text after the frontmatter. */
  body: string;
}

const frontmatterSchema = z
  .object({
    name: z.string(),
    description: z.string().min(1).max(1024),
    roles: z.array(z.enum(SKILL_ROLES)).min(1).optional(),
    explicit: z.boolean().optional(),
  })
  .passthrough();

/**
 * The frontmatter of a `SKILL.md` and its body, or the problems. The YAML is read by the caller's parser (`parseYaml`),
 * so the core keeps one dependency per job.
 */
export function parseSkillHead(
  text: string,
  parseYaml: (yaml: string) => unknown,
): { head: SkillHead; explicit: boolean } | { problems: string[] } {
  const match = /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(text);
  if (match === null) {
    return { problems: [`${SKILL_FILE} starts with a frontmatter: --- name, description ---`] };
  }
  let raw: unknown;
  try {
    raw = parseYaml(match[1] ?? "");
  } catch (error) {
    return {
      problems: [
        `the frontmatter of ${SKILL_FILE} is not YAML: ${error instanceof Error ? error.message : String(error)}`,
      ],
    };
  }
  const parsed = frontmatterSchema.safeParse(raw);
  if (!parsed.success) {
    return {
      problems: parsed.error.issues.map(
        (i) => `${SKILL_FILE} frontmatter ${i.path.join(".") || "(root)"}: ${i.message}`,
      ),
    };
  }
  const problem = skillNameProblem(parsed.data.name);
  if (problem !== undefined) return { problems: [problem] };
  return {
    head: {
      name: parsed.data.name,
      description: parsed.data.description.trim(),
      roles: [...new Set<SkillRole>(parsed.data.roles ?? ["worker"])],
      body: text.slice(match[0].length),
    },
    explicit: parsed.data.explicit === true,
  };
}

/** Why a path inside a skill's folder is not one: relative, with `/`, no `..`, no hidden parts but the file itself. */
export function skillPathProblem(path: string): string | undefined {
  if (path === "" || path.startsWith("/") || path.includes("\\") || /^[A-Za-z]:/.test(path)) {
    return `"${path}" is not a path inside the skill's folder`;
  }
  if (path.split("/").some((part) => part === "" || part === "." || part === "..")) {
    return `"${path}" is not a path inside the skill's folder`;
  }
  if (path.length > 300) return `"${path}" is too long`;
  return undefined;
}

/**
 * The problems of a skill's files as a whole: a `SKILL.md`, the limits, safe paths, text only. A binary file is
 * refused (it cannot be checked for secrets), and so is a text `redact` would change: the agent must get the text the
 * person read, under the hash it has (`redact` is given by the caller).
 */
export function skillFilesProblems(
  files: readonly SkillFile[],
  redact: (text: string) => string,
): string[] {
  const problems: string[] = [];
  if (!files.some((f) => f.path === SKILL_FILE)) problems.push(`there is no ${SKILL_FILE}`);
  if (files.length > SKILL_MAX_FILES) {
    problems.push(`${files.length} files; a skill has at most ${SKILL_MAX_FILES}`);
  }
  let bytes = 0;
  const seen = new Set<string>();
  for (const file of files) {
    const bad = skillPathProblem(file.path);
    if (bad !== undefined) problems.push(bad);
    if (seen.has(file.path)) problems.push(`"${file.path}" is there twice`);
    seen.add(file.path);
    bytes += new TextEncoder().encode(file.text).length;
    if (file.text.includes("\u0000") || file.text.includes("�")) {
      problems.push(`"${file.path}" is not text; a skill keeps text files only`);
    } else if (redact(file.text) !== file.text) {
      problems.push(
        `"${file.path}" holds what looks like a secret; take it out (a skill is given to agents as it is)`,
      );
    }
  }
  if (bytes > SKILL_MAX_BYTES) {
    problems.push(`${bytes} bytes; a skill has at most ${SKILL_MAX_BYTES}`);
  }
  return problems;
}

/** The text a host hashes for a skill's version: every file, in order of path. */
export function skillContentKey(files: readonly SkillFile[]): string {
  return [...files]
    .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
    .map((f) => `${f.path}\u0000${f.text}\u0000`)
    .join("");
}

// ── the catalog ─────────────────────────────────────────────────────────────

/** One skill a source offers, at the version it has now. */
export interface SkillEntry {
  source: SkillSourceKind;
  /** The plugin's id, for a plugin's skill. */
  plugin?: string;
  name: string;
  description: string;
  roles: SkillRole[];
  /** Not given implicitly: only where a list names it (by name or a mask of its source). */
  explicit?: boolean;
  /** The version: the hash of the folder (`skillContentKey`). */
  hash: string;
  /** A plugin's skill that needs a tool of its plugin: the tools it names in `{{tool:…}}`. */
  tools?: string[];
}

export const skillEntryRef = (e: Pick<SkillEntry, "source" | "name" | "plugin">): string =>
  skillReference(e.source, e.name, e.plugin);

export const skillEntryAgentName = (e: Pick<SkillEntry, "source" | "name" | "plugin">): string =>
  skillAgentName(e.source, e.name, e.plugin);

/** A skill as the catalog of a role has it: what won when two sources gave one name, and what lost to it. */
export interface CatalogSkill extends SkillEntry {
  ref: string;
  agent_name: string;
}

export interface SkillCatalog {
  skills: CatalogSkill[];
  /** Skills no agent is given because another source has the same name and comes first. */
  shadowed: { ref: string; by: string }[];
}

/**
 * The catalog of a role: every skill offered to it, one per name an agent sees, the source earlier in `precedence`
 * winning. `disabled` are references the person turned off. Sorted by reference.
 */
export function resolveSkillCatalog(
  entries: readonly SkillEntry[],
  options: {
    role?: SkillRole;
    precedence?: readonly SkillSourceKind[];
    disabled?: readonly string[];
  } = {},
): SkillCatalog {
  const order = options.precedence ?? DEFAULT_SKILL_PRECEDENCE;
  const rank = (s: SkillSourceKind) => {
    const at = order.indexOf(s);
    return at < 0 ? order.length : at;
  };
  const off = new Set(options.disabled ?? []);
  const byName = new Map<string, CatalogSkill>();
  const shadowed: { ref: string; by: string }[] = [];
  const sorted = [...entries].sort(
    (a, b) =>
      rank(a.source) - rank(b.source) || skillEntryRef(a).localeCompare(skillEntryRef(b), "en"),
  );
  for (const entry of sorted) {
    if (options.role !== undefined && !entry.roles.includes(options.role)) continue;
    const ref = skillEntryRef(entry);
    if (off.has(ref)) continue;
    const agent_name = skillEntryAgentName(entry);
    const won = byName.get(agent_name);
    if (won !== undefined) {
      shadowed.push({ ref, by: won.ref });
      continue;
    }
    byName.set(agent_name, { ...entry, ref, agent_name });
  }
  return {
    skills: [...byName.values()].sort((a, b) => a.ref.localeCompare(b.ref, "en")),
    shadowed,
  };
}

// ── the `skills` field ──────────────────────────────────────────────────────

export const MAX_SKILL_ENTRIES = 64;

/** One entry of `skills`: a reference or a mask, or `{ use, invoke, optional }`. */
export const skillEntrySchema = z.union([
  z.string().min(1).max(120),
  z
    .object({
      use: z.string().min(1).max(120).describe("A reference or a mask, as in the short form."),
      invoke: z
        .boolean()
        .optional()
        .describe("Give the agent the skill's whole text at the start of every attempt."),
      optional: z.boolean().optional().describe("Go on without this skill when there is none."),
    })
    .strict(),
]);
export type SkillListEntry = z.infer<typeof skillEntrySchema>;

export const skillListSchema = z.array(skillEntrySchema).max(MAX_SKILL_ENTRIES);
export type SkillList = SkillListEntry[];

export type SkillPattern =
  | { negate: boolean; optional: boolean; invoke: boolean; all: true }
  | {
      negate: boolean;
      optional: boolean;
      invoke: boolean;
      all?: undefined;
      /** `project`, `node`, `kodel` or a plugin's id. */
      source: string;
      /** A skill's name, or a mask with `*`. */
      mask: string;
    };

const skillEntryText = (entry: SkillListEntry) => (typeof entry === "string" ? entry : entry.use);

/** Read one entry; a string is the reason it is refused. */
export function parseSkillEntry(entry: SkillListEntry): SkillPattern | string {
  const text = skillEntryText(entry);
  const optional = typeof entry !== "string" && entry.optional === true;
  const invoke = typeof entry !== "string" && entry.invoke === true;
  const negate = text.startsWith("!");
  const body = negate ? text.slice(1) : text;
  if (body === "*") {
    if (optional || invoke)
      return `"${text}" names no skill: optional and invoke do not apply to it`;
    return { negate, optional, invoke, all: true };
  }
  if (negate && (optional || invoke)) {
    return `"${text}" takes skills out: optional and invoke do not apply to it`;
  }
  const dot = body.indexOf(".");
  const source = dot < 0 ? "" : body.slice(0, dot);
  const mask = dot < 0 ? "" : body.slice(dot + 1);
  if (source === "" || mask === "") {
    return `"${text}" is not a skill: write <source>.<skill>, where the source is project, node, kodel or a plugin's id (a mask with * in place of the skill, as "project.*")`;
  }
  if (!CONNECTOR_ID.test(source)) return `"${text}": "${source}" is not a source of skills`;
  if (!/^[a-z0-9*-]{1,41}$/.test(mask)) {
    return `"${text}": a skill mask is lowercase letters, digits, - and *`;
  }
  if (invoke && mask.includes("*")) {
    return `"${text}": invoke names one skill, not a mask`;
  }
  return { negate, optional, invoke, source, mask };
}

/** The problems of a `skills` list a schema cannot see, as `toolListProblems` has them for `tools`. */
export function skillListProblems(
  pipeline: SkillList | undefined,
  node: SkillList | undefined,
): { path: (string | number)[]; message: string }[] {
  const problems: { path: (string | number)[]; message: string }[] = [];
  const own = node ?? pipeline ?? [];
  const onStep = node !== undefined;
  const seen = new Set<string>();
  let added = onStep && skillEntryText(own[0] ?? "") !== "!*" && (pipeline ?? []).length > 0;
  own.forEach((entry, i) => {
    const text = skillEntryText(entry);
    if (seen.has(text)) {
      problems.push({ path: [i], message: `"${text}" is listed twice` });
      return;
    }
    seen.add(text);
    const pattern = parseSkillEntry(entry);
    if (typeof pattern === "string") {
      problems.push({ path: [i], message: pattern });
      return;
    }
    if (pattern.all === true && pattern.negate) {
      if (!onStep) {
        problems.push({
          path: [i],
          message: '"!*" is for a step that starts from nothing; the pipeline\'s list starts empty',
        });
      } else if (i !== 0) {
        problems.push({ path: [i], message: '"!*" comes first: the step starts from nothing' });
      }
      return;
    }
    if (pattern.negate && !added) {
      problems.push({
        path: [i],
        message: `"${text}" takes out nothing: no skill is added before it`,
      });
      return;
    }
    if (!pattern.negate) added = true;
  });
  return problems;
}

/** The list one agent step works from, as `stepToolList`. Undefined: the step is given skills implicitly. */
export function stepSkillList(
  pipeline: SkillList | undefined,
  node: SkillList | undefined,
): SkillList | undefined {
  if (pipeline === undefined && node === undefined) return undefined;
  if (node !== undefined && skillEntryText(node[0] ?? "") === "!*") return node.slice(1);
  return [...(pipeline ?? []), ...(node ?? [])];
}

/** What a list gives from a catalog: the skills, each invoked or not, and the references that found nothing. */
export interface SkillGrant {
  skills: { ref: string; invoked: boolean }[];
  /** References that are not optional and match no skill of the catalog. */
  missing: string[];
}

const sourceOf = (skill: Pick<CatalogSkill, "source" | "plugin">): string =>
  skillSourceId(skill.source, skill.plugin);

/**
 * The skills a list gives from a role's catalog. `list` undefined is the implicit grant: every skill that is not
 * `explicit`. Entries apply in order; the bare `*` adds every skill but the `explicit` ones; a `!` takes out what it
 * matches of what was added before. A skill invoked by any entry is invoked.
 */
export function evaluateSkillList(
  list: SkillList | undefined,
  catalog: readonly Pick<CatalogSkill, "ref" | "source" | "plugin" | "name" | "explicit">[],
): SkillGrant {
  const chosen = new Map<string, boolean>();
  const missing: string[] = [];
  if (list === undefined) {
    for (const s of catalog) if (s.explicit !== true) chosen.set(s.ref, false);
  }
  for (const entry of list ?? []) {
    const p = parseSkillEntry(entry);
    if (typeof p === "string") continue;
    if (p.all === true) {
      if (p.negate) chosen.clear();
      else
        for (const s of catalog)
          if (s.explicit !== true && !chosen.has(s.ref)) chosen.set(s.ref, false);
      continue;
    }
    const matched = catalog.filter((s) => sourceOf(s) === p.source && matchesMask(p.mask, s.name));
    if (p.negate) {
      for (const s of matched) chosen.delete(s.ref);
      continue;
    }
    if (matched.length === 0 && !p.optional) missing.push(skillEntryText(entry));
    for (const s of matched) chosen.set(s.ref, (chosen.get(s.ref) ?? false) || p.invoke);
  }
  return {
    skills: [...chosen].map(([ref, invoked]) => ({ ref, invoked })),
    missing,
  };
}

// ── a run ───────────────────────────────────────────────────────────────────

/** A skill a run pinned at its start: the version every attempt of the run is given (`RunState.skills`). */
export interface PinnedSkill {
  ref: string;
  name: string;
  agent_name: string;
  source: SkillSourceKind;
  plugin?: string;
  description: string;
  explicit?: boolean;
  hash: string;
}

export const pinSkill = (skill: CatalogSkill): PinnedSkill => ({
  ref: skill.ref,
  name: skill.name,
  agent_name: skill.agent_name,
  source: skill.source,
  ...(skill.plugin === undefined ? {} : { plugin: skill.plugin }),
  description: skill.description,
  ...(skill.explicit === true ? { explicit: true } : {}),
  hash: skill.hash,
});

/**
 * The skills a run pins: what every agent step's list gives from the catalog of the worker role, once each, and the
 * references no step can have (the start is refused with them).
 */
export function skillsToPin(
  lists: Iterable<SkillList | undefined>,
  catalog: readonly CatalogSkill[],
): { pinned: PinnedSkill[]; missing: string[] } {
  const refs = new Set<string>();
  const missing = new Set<string>();
  for (const list of lists) {
    const grant = evaluateSkillList(list, catalog);
    for (const s of grant.skills) refs.add(s.ref);
    for (const m of grant.missing) missing.add(m);
  }
  return {
    pinned: catalog.filter((s) => refs.has(s.ref)).map(pinSkill),
    missing: [...missing],
  };
}

/**
 * The skills of one step from what its run pinned, without their texts (the host adds those of the invoked ones).
 * A reference the pinned set cannot meet (a pipeline changed during the run that names a new skill) is in `unpinned`.
 */
export function stepSkillsFromPinned(
  list: SkillList | undefined,
  pinned: readonly PinnedSkill[],
): { skills: StepSkill[]; unpinned: string[] } {
  const grant = evaluateSkillList(list, pinned);
  const byRef = new Map(pinned.map((p) => [p.ref, p]));
  const skills: StepSkill[] = [];
  for (const g of grant.skills) {
    const p = byRef.get(g.ref);
    if (p === undefined) continue;
    skills.push({
      name: p.ref,
      agent_name: p.agent_name,
      description: p.description,
      invoked: g.invoked,
      hash: p.hash,
    });
  }
  return { skills, unpinned: grant.missing };
}

/** A skill in the answer of a step: an issued one names itself, an invoked one carries its whole text. */
export interface StepSkill {
  name: string;
  agent_name: string;
  description: string;
  invoked: boolean;
  /** The version the run pinned. */
  hash: string;
  /** The text of `SKILL.md`, for an invoked skill. */
  text?: string;
}

/** What the agent of a step is told about its skills. */
export const STEP_SKILLS_INSTRUCTION =
  "Skills of this step: follow every invoked skill (`text`) as part of the step. An issued skill is there for you " +
  "to read when it helps: pipeline_skill_read with its `name` gives its text and the files it refers to.";

/**
 * The text of a skill as an agent gets it: its frontmatter name made the name the agent sees, and every
 * `{{tool:<name>}}` made the name of the tool for this agent (`toolName`; a tool it cannot have leaves the template).
 */
export function renderSkillText(
  text: string,
  agentName: string,
  toolName?: (tool: string) => string | undefined,
): string {
  const named = text.replace(
    /^(---\r?\n[\s\S]*?^name:[ \t]*)([^\r\n]*)/m,
    (_all, before: string) => `${before}${agentName}`,
  );
  if (toolName === undefined) return named;
  return named.replace(
    /\{\{tool:([A-Za-z0-9_.-]+)\}\}/g,
    (all, tool: string) => toolName(tool) ?? all,
  );
}

/** The tools a skill's text names in `{{tool:…}}`. */
export function skillToolNames(text: string): string[] {
  return [...new Set([...text.matchAll(/\{\{tool:([A-Za-z0-9_.-]+)\}\}/g)].map((m) => m[1] ?? ""))];
}

// ── adapters ────────────────────────────────────────────────────────────────

/** The texts of skills by version, kept as long as any run names them. */
export interface SkillStore {
  /** Keep a folder; returns its version. Writing what is there already changes nothing. */
  put(files: readonly SkillFile[]): Promise<string>;
  /** A folder by version, or undefined when the store has none. */
  get(hash: string): Promise<SkillFile[] | undefined>;
}

/** Where skills come from: the project, the node, kodel, the plugins. Each lists what it has now. */
export interface SkillSource {
  /** The skills it has now; a skill whose folder breaks a rule is left out and named in `problems`. */
  entries(): Promise<{ entries: SkillEntry[]; problems: { ref: string; problems: string[] }[] }>;
  /** The files of one of its skills as listed. */
  files(entry: SkillEntry): Promise<SkillFile[] | undefined>;
}
