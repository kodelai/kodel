/**
 * A person writes a skill in the window (`docs/skills.md`, "Writing a skill"): a new skill of the project or the node,
 * or a change of one. The words are the person's, so nothing waits for an acceptance: the skill is written where its
 * source keeps it (in the repository it is given once committed, like an accepted proposal). The form edits the
 * frontmatter's fields and the text of `SKILL.md`; other keys of the frontmatter and the other files are kept.
 */
import { lstat } from "node:fs/promises";
import {
  KodelError,
  parseSkillHead,
  SKILL_FILE,
  SKILL_ROLES,
  type SkillFile,
  type SkillRole,
  skillNameProblem,
} from "@kodel-ai/pipeline-core";
import { Document, isMap, parse, parseDocument } from "yaml";
import { type AcceptedSkill, skillTarget, skillTargetDir } from "./skill-proposals";
import {
  acceptSkillVersion,
  type LocalSkills,
  readSkillDir,
  skillEntryOf,
  skillHash,
  writeSkillDir,
} from "./skills";

/** A skill as the form shows it. */
export interface EditableSkill {
  ref: string;
  scope: "project" | "node";
  name: string;
  /** The version the form changes: a save refuses once it is not the one there. */
  version: string;
  description: string;
  roles: SkillRole[];
  explicit: boolean;
  /** The text of `SKILL.md` after its frontmatter. */
  body: string;
  /** The other files of its folder, kept as they are. */
  files: SkillFile[];
}

/** What a person saves. */
export interface SkillEdit {
  scope: "project" | "node";
  name: string;
  description: string;
  roles: SkillRole[];
  explicit?: boolean;
  body: string;
  /** The version the person changed; absent, a new skill (refused where one of the name exists). */
  version?: string;
}

function checkName(name: string): void {
  const problem = skillNameProblem(name);
  if (problem !== undefined) throw new KodelError("INVALID_ARGUMENTS", problem);
}

/** The skill of this name as the form edits it; undefined when there is none or it cannot be read as a skill. */
export async function readEditableSkill(
  base: string,
  scope: "project" | "node",
  name: string,
  skills?: LocalSkills,
): Promise<EditableSkill | undefined> {
  checkName(name);
  const target = await skillTarget(base, scope, name, skills);
  const dir = await skillTargetDir(target);
  const read = await readSkillDir(dir).catch(() => undefined);
  if (read === undefined || !("files" in read)) return undefined;
  const head = read.files.find((f) => f.path === SKILL_FILE);
  if (head === undefined) return undefined;
  const parsed = parseSkillHead(head.text, (yaml) => parse(yaml));
  if ("problems" in parsed) return undefined;
  return {
    ref: target.ref,
    scope,
    name,
    version: skillHash(read.files),
    description: parsed.head.description,
    roles: parsed.head.roles,
    explicit: parsed.explicit,
    body: parsed.head.body.replace(/^\r?\n/, ""),
    files: read.files.filter((f) => f.path !== SKILL_FILE),
  };
}

/** `SKILL.md` with the form's fields, the other keys of the old frontmatter kept. */
export function editedSkillMd(edit: SkillEdit, old?: string): string {
  const match = old === undefined ? null : /^---\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(old);
  const kept = parseDocument(match?.[1] ?? "");
  const doc: Document = isMap(kept.contents) ? kept : new Document({});
  doc.set("name", edit.name);
  doc.set("description", edit.description.replace(/\s+/g, " ").trim());
  const roles = [...new Set(edit.roles)];
  if (roles.length === 1 && roles[0] === "worker" && !doc.has("roles")) {
    // `worker` is the default: a skill that never named its roles keeps not naming them.
  } else {
    doc.set("roles", doc.createNode(roles, { flow: true }));
  }
  if (edit.explicit === true) doc.set("explicit", true);
  else doc.delete("explicit");
  return `---\n${doc.toString({ lineWidth: 0 }).trimEnd()}\n---\n\n${edit.body.trim()}\n`;
}

/** Write what a person saved; the answer says where it went. */
export async function saveSkill(
  base: string,
  edit: SkillEdit,
  skills?: LocalSkills,
): Promise<AcceptedSkill> {
  checkName(edit.name);
  if (edit.roles.length === 0) throw new KodelError("INVALID_ARGUMENTS", "give the skill a role");
  for (const role of edit.roles) {
    if (!(SKILL_ROLES as readonly string[]).includes(role)) {
      throw new KodelError("INVALID_ARGUMENTS", `"${role}" is not a role: worker or manager`);
    }
  }
  if (edit.description.trim() === "") {
    throw new KodelError("INVALID_ARGUMENTS", "say when an agent should use it (description)");
  }
  if (edit.body.trim() === "") throw new KodelError("INVALID_ARGUMENTS", "write the instructions");
  const target = await skillTarget(base, edit.scope, edit.name, skills);
  const dir = await skillTargetDir(target);
  const now = await readSkillDir(dir).catch(() => undefined);
  const nowFiles = now !== undefined && "files" in now ? now.files : undefined;
  const exists = await lstat(dir).then(
    () => true,
    () => false,
  );
  if (edit.version === undefined && exists) {
    throw new KodelError("INVALID_ARGUMENTS", `${target.ref} exists already: open it to change it`);
  }
  if (
    edit.version !== undefined &&
    (nowFiles === undefined || skillHash(nowFiles) !== edit.version)
  ) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${target.ref} changed since you opened it (or is gone): open it again`,
    );
  }
  const old = nowFiles?.find((f) => f.path === SKILL_FILE)?.text;
  const files: SkillFile[] = [
    { path: SKILL_FILE, text: editedSkillMd(edit, old) },
    ...(nowFiles ?? []).filter((f) => f.path !== SKILL_FILE),
  ];
  const made = skillEntryOf(edit.scope, edit.name, files);
  if ("problems" in made) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the skill cannot be saved: ${made.problems.join("; ")}`,
    );
  }
  await writeSkillDir(dir, files);
  // The person wrote these words: kept in the repository, this version is given once committed.
  if (target.homeDir !== undefined)
    await acceptSkillVersion(target.homeDir, edit.name, made.entry.hash);
  return {
    ref: target.ref,
    dir,
    ...(target.commit === undefined ? {} : { commit: target.commit }),
  };
}
