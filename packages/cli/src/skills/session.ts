/**
 * The skills of a session the engines are given (`docs/skills.md`, "Sessions"): kodel fills a folder for the session,
 * `<dir>/.claude/skills/<name>/SKILL.md`, and each adapter gives it to its engine (claude: `--add-dir`, codex: an extra
 * root of skills; opencode takes no folder from kodel, so a call of a skill there is its text in the message). A turn
 * that begins with `/<name>` of a skill of that folder calls it, the same words in every engine.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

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
  const root = sessionSkillsRoot(skills.dir);
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return out;
  }
  for (const name of names) {
    const path = join(root, name, "SKILL.md");
    try {
      out.set(name, { path, text: readFileSync(path, "utf8") });
    } catch {
      // not a skill's folder
    }
  }
  return out;
}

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
