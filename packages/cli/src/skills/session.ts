/**
 * The skills of a session the engines are given (`docs/skills.md`, "Sessions"): kodel fills a folder for the session,
 * `<dir>/.claude/skills/<name>/SKILL.md`, and each adapter gives it to its engine (claude: `--add-dir`, codex: an extra
 * root of skills; opencode takes no folder from kodel, so a call of a skill there is its text in the message). A turn
 * that begins with `/<name>` of a skill of that folder calls it, the same words in every engine.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type GivenSkill, readLiveCatalog, readSkillDir, skillHash } from "@kodel-ai/local";

/** The folder of the session's skills, inside the folder kodel filled. */
export const sessionSkillsRoot = (dir: string): string => join(dir, ".claude", "skills");

/** A call of one of the session's skills: its name, the words after it, and where its `SKILL.md` is. */
export interface SessionSkillCall {
  name: string;
  rest: string;
  path: string;
  /** The text of its `SKILL.md`. */
  text: string;
}

/** The session's skills as kodel wrote them at its start: read once, so what the agent writes there later is not used. */
export type SessionSkills = ReadonlyMap<string, { path: string; text: string }>;

/** Read the folder kodel filled for a session, at the start of its engine. */
export function loadSessionSkills(skills: { dir: string } | undefined): SessionSkills | undefined {
  if (skills === undefined) return undefined;
  const out = new Map<string, { path: string; text: string }>();
  fillFromFolder(skills.dir, out);
  return out;
}

function fillFromFolder(dir: string, out: Map<string, { path: string; text: string }>): void {
  const root = sessionSkillsRoot(dir);
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    // A hidden folder is a write of kodel's going on (`writeSkillDir`), never a skill.
    if (name.startsWith(".")) continue;
    const path = join(root, name, "SKILL.md");
    try {
      out.set(name, { path, text: readFileSync(path, "utf8") });
    } catch {
      // not a skill's folder
    }
  }
}

/** What changed in a session's skills since the adapter last looked: what its next turn is told. */
export interface SessionSkillsChange {
  added: { name: string; description: string; path: string }[];
  changed: { name: string; path: string }[];
  removed: string[];
}

/**
 * The skills of a session whose engine is given them once (codex, opencode): read at the start, and again before a turn
 * when kodel wrote the folder anew after a person accepted a skill (`docs/skills.md`, "Sessions"). A skill is taken from
 * the folder only when its files have the hash kodel's record names: the record is under the state base, which the
 * agent cannot write, and the folder is in the agent's home, which it can.
 */
export interface LiveSessionSkills {
  skills: SessionSkills;
  /** Look at kodel's record again; what changed, or undefined when nothing did. */
  refresh(): Promise<SessionSkillsChange | undefined>;
}

export async function liveSessionSkills(
  given: { dir: string; record?: string } | undefined,
): Promise<LiveSessionSkills | undefined> {
  if (given === undefined) return undefined;
  const skills = new Map<string, { path: string; text: string }>();
  fillFromFolder(given.dir, skills);
  const record = given.record;
  if (record === undefined) return { skills, refresh: async () => undefined };
  const root = sessionSkillsRoot(given.dir);
  // What kodel wrote, as the adapter last took it: the folder at the start is what the record says then.
  let seen: Record<string, GivenSkill> = (await readLiveCatalog(record))?.skills ?? {};
  return {
    skills,
    refresh: async () => {
      const now = (await readLiveCatalog(record))?.skills;
      if (now === undefined) return undefined;
      const change: SessionSkillsChange = { added: [], changed: [], removed: [] };
      const next: Record<string, GivenSkill> = {};
      for (const [name, skill] of Object.entries(now)) {
        const before = seen[name];
        if (before !== undefined && before.hash === skill.hash) {
          next[name] = before;
          continue;
        }
        const read = await readSkillDir(join(root, name)).catch(() => undefined);
        const text = read !== undefined && "files" in read ? read.files : undefined;
        const main = text?.find((f) => f.path === "SKILL.md")?.text;
        // Not what kodel wrote (yet, or any more): the session keeps what it had of it.
        if (text === undefined || main === undefined || skillHash(text) !== skill.hash) {
          if (before !== undefined) next[name] = before;
          continue;
        }
        const path = join(root, name, "SKILL.md");
        skills.set(name, { path, text: main });
        next[name] = skill;
        if (before === undefined) change.added.push({ name, description: skill.description, path });
        else change.changed.push({ name, path });
      }
      for (const name of Object.keys(seen)) {
        if (name in now) continue;
        skills.delete(name);
        change.removed.push(name);
      }
      seen = next;
      return change.added.length + change.changed.length + change.removed.length === 0
        ? undefined
        : change;
    },
  };
}

/** A note to the agent of what a person changed in its skills while the session runs, put before its next turn. */
export function skillsChangeNote(change: SessionSkillsChange): string {
  const lines = ["[kodel] The person changed the skills of this session while it runs:"];
  for (const a of change.added)
    lines.push(
      `- new: /${a.name}: ${a.description.replace(/\s+/g, " ").trim()} Its instructions are in ${a.path}; read them when you use it.`,
    );
  for (const c of change.changed)
    lines.push(`- changed: /${c.name}: read ${c.path} again before you use it.`);
  for (const name of change.removed) lines.push(`- removed: /${name}: do not use it any more.`);
  return lines.join("\n");
}

/** A turn's text with the note of a change of the session's skills before it. */
export const withSkillsNote = (note: string | undefined, said: string): string =>
  note === undefined ? said : `${note}\n\n${said}`;

/** The call a turn's text makes, when it begins with `/<name>` of a skill the session has; undefined otherwise. */
export function sessionSkillCall(
  said: string,
  skills: SessionSkills | undefined,
): SessionSkillCall | undefined {
  if (skills === undefined) return undefined;
  const match = /^\/([a-z][a-z0-9-]{0,63})(?:[ \t]+([\s\S]*))?$/.exec(said.trimStart());
  if (match === null) return undefined;
  const name = match[1] ?? "";
  const found = skills.get(name);
  if (found === undefined) return undefined;
  return { name, rest: (match[2] ?? "").trim(), path: found.path, text: found.text };
}

/** Whether the file of a call is still what kodel wrote (an engine that reads it from the disk itself). */
export function skillFileUnchanged(call: SessionSkillCall): boolean {
  try {
    return readFileSync(call.path, "utf8") === call.text;
  } catch {
    return false;
  }
}

/** A call written out for an engine that takes no skill of kodel's folder: the skill's text, then the person's words. */
export const skillCallAsText = (call: SessionSkillCall): string =>
  `Follow the skill "${call.name}" below for this request.\n\n<skill name="${call.name}">\n${call.text.trim()}\n</skill>${call.rest === "" ? "" : `\n\n${call.rest}`}`;
