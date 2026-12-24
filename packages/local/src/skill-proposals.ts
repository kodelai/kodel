/**
 * The skills an agent proposes (`docs/skills.md`, "Proposals"): the node's manager (`skill_propose_change`) writes a new
 * skill or a change of one, for a project or for the node; the proposal waits for the person in
 * `<base>/skills/proposals/<id>.json`. No agent is given it until the person accepts it, which writes the skill where
 * its source keeps it (a project's under the state base, or in the repository to be committed; the node's under the
 * state base). An agent never writes a skill itself.
 */
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  KodelError,
  redactText,
  SKILL_FILE,
  SKILL_PROPOSAL_ID,
  SKILL_ROLES,
  type SkillFile,
  skillFilesProblems,
} from "@kodel-ai/pipeline-core";
import { Document, isMap, parseDocument } from "yaml";
import { z } from "zod/v3";
import { writeAtomic } from "./pipeline-store";
import {
  acceptSkillVersion,
  type LocalSkills,
  PROJECT_SKILLS_DIR,
  readSkillDir,
  safeFolder,
  skillEntryOf,
  skillHash,
  writeSkillDir,
} from "./skills";

export const SKILL_PROPOSAL_VERSION = 1;
/** Proposals that wait at once: past it the agent is told to wait for the person. */
export const MAX_SKILL_PROPOSALS = 20;
/** The longest reason an agent may give, in characters. */
export const SKILL_PROPOSAL_WHY = 4000;

const recordSchema = z
  .object({
    v: z.literal(SKILL_PROPOSAL_VERSION),
    id: z.string().regex(SKILL_PROPOSAL_ID),
    /** Whose skill: a project's, or the node's. */
    scope: z.enum(["project", "node"]),
    /** The project, for a project's skill. */
    project: z.string().min(1).max(64).optional(),
    name: z.string().min(2).max(41),
    /** The files of the skill, `SKILL.md` first, as the person will accept them. */
    files: z
      .array(z.object({ path: z.string(), text: z.string() }).strict())
      .min(1)
      .max(200),
    /** The version it changes (the hash the agent saw), or absent for a new skill. */
    changes: z
      .string()
      .regex(/^[0-9a-f]{64}$/)
      .optional(),
    why: z.string().min(1).max(SKILL_PROPOSAL_WHY),
    by: z
      .object({
        role: z.enum(["manager", "worker"]),
        session: z.string().min(1).max(128).optional(),
        run: z.string().min(1).max(128).optional(),
      })
      .strict(),
    proposed_at: z.string().min(1),
  })
  .strict();

export type SkillProposal = z.infer<typeof recordSchema>;

/** What an agent proposes: the skill's words, or every file of it. */
export interface SkillProposalInput {
  scope: "project" | "node";
  project?: string;
  name: string;
  description: string;
  roles?: ("worker" | "manager")[];
  /** The text after the frontmatter of `SKILL.md`. */
  body: string;
  /** Files beside `SKILL.md`, relative to the skill's folder. */
  files?: SkillFile[];
  changes?: string;
  /** For a change: the files of the skill as it is now, which keep what the proposal does not name. */
  current?: SkillFile[];
  why: string;
  by: SkillProposal["by"];
}

const folderOf = (base: string): string => join(base, "skills", "proposals");
const fileOf = (base: string, id: string): string => join(folderOf(base), `${id}.json`);

/** The `SKILL.md` of a proposal, its frontmatter written by kodel from the agent's fields. */
export function proposedSkillMd(
  input: Pick<SkillProposalInput, "name" | "description" | "roles" | "body">,
): string {
  const roles = input.roles === undefined || input.roles.length === 0 ? undefined : input.roles;
  const description = input.description.replace(/\s+/g, " ").trim();
  return `---\nname: ${input.name}\ndescription: ${JSON.stringify(description)}\n${
    roles === undefined ? "" : `roles: [${roles.join(", ")}]\n`
  }---\n${input.body.trim()}\n`;
}

/**
 * `SKILL.md` with these fields and the rest of the old frontmatter kept as it was: its other keys, and the roles and
 * `explicit` where they are not given (`explicit: false` takes it away).
 */
export function skillMdWith(
  fields: {
    name: string;
    description: string;
    roles?: readonly ("worker" | "manager")[];
    explicit?: boolean;
    body: string;
  },
  old?: string,
): string {
  const match = old === undefined ? null : /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(old);
  const kept = parseDocument(match?.[1] ?? "");
  const doc: Document = isMap(kept.contents) ? kept : new Document({});
  doc.set("name", fields.name);
  doc.set("description", fields.description.replace(/\s+/g, " ").trim());
  if (fields.roles !== undefined && fields.roles.length > 0) {
    const roles = [...new Set(fields.roles)];
    if (roles.length === 1 && roles[0] === "worker" && !doc.has("roles")) {
      // `worker` is the default: a skill that never named its roles keeps not naming them.
    } else {
      doc.set("roles", doc.createNode(roles, { flow: true }));
    }
  }
  if (fields.explicit === true) doc.set("explicit", true);
  else if (fields.explicit === false) doc.delete("explicit");
  return `---\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n---\n\n${fields.body.trim()}\n`;
}

/**
 * Keep a proposal. The skill is checked as a source would read it (its name, its frontmatter, its files' rules); a
 * text that looks like a secret is refused, not redacted: the person accepts the words an agent will be given.
 */
export async function proposeSkill(
  base: string,
  input: SkillProposalInput,
  options: { now?: () => Date } = {},
): Promise<SkillProposal> {
  const why = redactText(input.why.trim());
  if (why === "") throw new KodelError("INVALID_ARGUMENTS", "say why the skill helps (why)");
  if (input.scope === "project" && input.project === undefined) {
    throw new KodelError("INVALID_ARGUMENTS", "a project's skill names its project");
  }
  for (const role of input.roles ?? []) {
    if (!(SKILL_ROLES as readonly string[]).includes(role)) {
      throw new KodelError("INVALID_ARGUMENTS", `"${role}" is not a role: worker or manager`);
    }
  }
  // A change keeps what the agent did not name: the other keys of the frontmatter, and the files beside it.
  const old = input.current?.find((f) => f.path === SKILL_FILE)?.text;
  const named = (input.files ?? []).filter((f) => f.path !== SKILL_FILE);
  const files: SkillFile[] = [
    {
      path: SKILL_FILE,
      text: old === undefined ? proposedSkillMd(input) : skillMdWith(input, old),
    },
    ...(input.current ?? []).filter(
      (f) => f.path !== SKILL_FILE && !named.some((n) => n.path === f.path),
    ),
    ...named,
  ];
  const made = skillEntryOf(input.scope, input.name, files);
  if ("problems" in made) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the skill cannot be kept: ${made.problems.join("; ")}`,
    );
  }
  if ((await listSkillProposals(base)).length >= MAX_SKILL_PROPOSALS) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${MAX_SKILL_PROPOSALS} proposals of skills already wait for the person; propose more after they decided`,
    );
  }
  const parsed = recordSchema.safeParse({
    v: SKILL_PROPOSAL_VERSION,
    id: `skp_${randomBytes(6).toString("hex")}`,
    scope: input.scope,
    ...(input.project === undefined ? {} : { project: input.project }),
    name: input.name,
    files,
    ...(input.changes === undefined ? {} : { changes: input.changes }),
    why: why.slice(0, SKILL_PROPOSAL_WHY),
    by: input.by,
    proposed_at: (options.now?.() ?? new Date()).toISOString(),
  });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the proposal cannot be kept: ${[...(first?.path ?? [])].join(".") || "it"}: ${first?.message ?? "invalid"}`,
    );
  }
  await mkdir(folderOf(base), { recursive: true, mode: 0o700 });
  await writeAtomic(fileOf(base, parsed.data.id), `${JSON.stringify(parsed.data, null, 1)}\n`);
  return parsed.data;
}

export async function readSkillProposal(
  base: string,
  id: string,
): Promise<SkillProposal | undefined> {
  if (!SKILL_PROPOSAL_ID.test(id)) return undefined;
  try {
    const parsed = recordSchema.safeParse(JSON.parse(await readFile(fileOf(base, id), "utf8")));
    return parsed.success && parsed.data.id === id ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** The proposals that wait, the oldest first. */
export async function listSkillProposals(base: string): Promise<SkillProposal[]> {
  const names = await readdir(folderOf(base)).catch(() => [] as string[]);
  const out: SkillProposal[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const record = await readSkillProposal(base, name.slice(0, -".json".length));
    if (record !== undefined) out.push(record);
  }
  return out.sort((a, b) => a.proposed_at.localeCompare(b.proposed_at) || a.id.localeCompare(b.id));
}

/** The person dismissed a proposal. Whether there was one. */
export async function discardSkillProposal(base: string, id: string): Promise<boolean> {
  if ((await readSkillProposal(base, id)) === undefined) return false;
  await rm(fileOf(base, id), { force: true });
  return true;
}

/** Where an accepted proposal was written, and whether a commit is still needed for agents to be given it. */
/** Where a skill of a source is written: a folder under a base, and what the window says of it. */
export interface SkillTarget {
  base: string;
  parts: string[];
  ref: string;
  /** In the repository: the path to commit. */
  commit?: string;
  /** The project's folder of accepted versions, for a skill kept in the repository. */
  homeDir?: string;
}

/** The place of a project's or the node's skill of this name. */
export async function skillTarget(
  base: string,
  scope: "project" | "node",
  name: string,
  skills?: LocalSkills,
  project?: string,
): Promise<SkillTarget> {
  if (scope === "node") return { base, parts: ["skills", "node", name], ref: `node.${name}` };
  const place = await skills?.place();
  if (place === undefined) {
    throw new KodelError("INVALID_ARGUMENTS", `the project ${project ?? ""} cannot be found here`);
  }
  return place.store === "project"
    ? {
        base: place.root,
        parts: [...PROJECT_SKILLS_DIR.split("/"), name],
        ref: `project.${name}`,
        commit: `${PROJECT_SKILLS_DIR}/${name}`,
        homeDir: place.homeDir,
      }
    : { base: join(place.homeDir, ".."), parts: ["skills", name], ref: `project.${name}` };
}

/** The folder of a target, every folder on the way made and checked to be no link (an agent may have planted one). */
export async function skillTargetDir(target: SkillTarget): Promise<string> {
  const parent = await safeFolder(target.base, target.parts.slice(0, -1));
  return join(parent, target.parts.at(-1) ?? "");
}

export interface AcceptedSkill {
  ref: string;
  dir: string;
  /** In the repository: agents are given it once it is committed. */
  commit?: string;
}

/**
 * The person accepts a proposal: the skill is written where its source keeps it, and the proposal is gone. A project's
 * skill needs the project's skills (`skills`, the project the proposal names); kept in the repository it is written
 * into the main checkout, and agents are given it once it is committed.
 */
export async function acceptSkillProposal(
  base: string,
  id: string,
  skills?: LocalSkills,
): Promise<AcceptedSkill> {
  const proposal = await readSkillProposal(base, id);
  if (proposal === undefined)
    throw new KodelError("INVALID_ARGUMENTS", `there is no proposal ${id}`);
  const made = skillEntryOf(proposal.scope, proposal.name, proposal.files);
  if ("problems" in made) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the skill cannot be written: ${made.problems.join("; ")}`,
    );
  }
  const target = await skillTarget(base, proposal.scope, proposal.name, skills, proposal.project);
  const dir = await skillTargetDir(target);
  // The version the agent saw must be the one there now; a new skill must not replace one.
  const now = await readSkillDir(dir).catch(() => undefined);
  const nowHash = now !== undefined && "files" in now ? skillHash(now.files) : undefined;
  const exists = await lstat(dir).then(
    () => true,
    () => false,
  );
  if (exists && proposal.changes === undefined) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${target.ref} exists already: the proposal is of a new skill and would replace it; ask for a change of it`,
    );
  }
  if (proposal.changes !== undefined && proposal.changes !== nowHash) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${target.ref} changed since the proposal was made (or is gone): ask for the change again`,
    );
  }
  await writeSkillDir(dir, proposal.files);
  if (target.homeDir !== undefined) {
    // The person accepted these words: once committed, this version is given.
    await acceptSkillVersion(target.homeDir, proposal.name, skillHash(proposal.files));
  }
  const accepted: AcceptedSkill = {
    ref: target.ref,
    dir,
    ...(target.commit === undefined ? {} : { commit: target.commit }),
  };
  await rm(fileOf(base, id), { force: true });
  return accepted;
}

/**
 * The folder a source keeps its skills in: the node's, or the project's as its `skills.store` says, as a folder kodel
 * trusts (`top`) and the parts under it. A repository's working copy may hold links (an agent's commit, a clone): no
 * part of the way is followed when it is one, so a read never leaves the source.
 */
async function sourceDir(
  base: string,
  scope: "project" | "node",
  skills?: LocalSkills,
): Promise<{ top: string; parts: string[] } | undefined> {
  if (scope === "node") return { top: base, parts: ["skills", "node"] };
  const place = await skills?.place();
  if (place === undefined) return undefined;
  return place.store === "project"
    ? { top: place.root, parts: PROJECT_SKILLS_DIR.split("/") }
    : { top: place.homeDir, parts: [] };
}

/** `<top>/<parts...>` when every part is a folder of its own and no link; undefined otherwise. */
async function folderNoLinks(top: string, parts: readonly string[]): Promise<string | undefined> {
  let at = top;
  for (const part of parts) {
    at = join(at, part);
    const info = await lstat(at).catch(() => undefined);
    if (info === undefined || info.isSymbolicLink() || !info.isDirectory()) return undefined;
  }
  return at;
}

/** The files of a project's or the node's skill as it is now, or nothing when there is none. */
export async function currentSkillFiles(
  base: string,
  scope: "project" | "node",
  name: string,
  skills?: LocalSkills,
): Promise<SkillFile[] | undefined> {
  const source = await sourceDir(base, scope, skills);
  if (source === undefined) return undefined;
  const dir = await folderNoLinks(source.top, [...source.parts, name]);
  if (dir === undefined) return undefined;
  const read = await readSkillDir(dir).catch(() => undefined);
  return read !== undefined && "files" in read ? read.files : undefined;
}

/** One skill of a source as its folder is now: what a change of it starts from. */
export interface SourceSkill {
  name: string;
  /** The hash of its files: the version a change names. */
  version: string;
  description?: string;
  roles?: ("worker" | "manager")[];
  files: SkillFile[];
  /** Why it is no skill agents are given as it is. */
  problems?: string[];
}

/** The skills of the node or of a project, as their folders are now (a repository's working copy included). */
export async function sourceSkills(
  base: string,
  scope: "project" | "node",
  skills?: LocalSkills,
): Promise<SourceSkill[]> {
  const source = await sourceDir(base, scope, skills);
  const dir = source === undefined ? undefined : await folderNoLinks(source.top, source.parts);
  if (dir === undefined) return [];
  const names = await readdir(dir, { withFileTypes: true }).then(
    (all) => all.filter((d) => d.isDirectory() && !d.name.startsWith(".")).map((d) => d.name),
    () => [] as string[],
  );
  const out: SourceSkill[] = [];
  for (const name of names.sort()) {
    const read = await readSkillDir(join(dir, name)).catch(() => undefined);
    if (read === undefined || !("files" in read)) continue;
    const made = skillEntryOf(scope, name, read.files);
    out.push({
      name,
      version: skillHash(read.files),
      files: read.files,
      ...("problems" in made
        ? { problems: made.problems }
        : { description: made.entry.description, roles: made.entry.roles }),
    });
  }
  return out;
}

/**
 * The version a proposal of this name changes, as the skill is now (the node's folder, or the project's skill as its
 * source keeps it): kodel puts it in the proposal, so its acceptance can tell a change from a replacement.
 */
export async function currentSkillVersion(
  base: string,
  scope: "project" | "node",
  name: string,
  skills?: LocalSkills,
): Promise<string | undefined> {
  const files = await currentSkillFiles(base, scope, name, skills);
  return files === undefined ? undefined : skillHash(files);
}

/** What the card of a proposal shows (`show_skill_proposal`): the words of its `SKILL.md`, not its text. */
export interface SkillProposalCard {
  id: string;
  name: string;
  scope: "project" | "node";
  project?: string;
  change: boolean;
  description: string;
  roles: ("worker" | "manager")[];
  why: string;
  by: "manager" | "worker";
  files: number;
  proposed_at: string;
}

export function skillProposalCard(proposal: SkillProposal): SkillProposalCard | undefined {
  const made = skillEntryOf(proposal.scope, proposal.name, proposal.files);
  if ("problems" in made) return undefined;
  return {
    id: proposal.id,
    name: proposal.name,
    scope: proposal.scope,
    ...(proposal.project === undefined ? {} : { project: proposal.project }),
    change: proposal.changes !== undefined,
    description: made.entry.description,
    roles: made.entry.roles,
    why: proposal.why,
    by: proposal.by.role,
    files: proposal.files.length,
    proposed_at: proposal.proposed_at,
  };
}
