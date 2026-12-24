/**
 * The skills of a session the engines are given (`docs/skills.md`, "Sessions"): kodel fills a folder for the session,
 * `<dir>/.claude/skills/<name>/SKILL.md`, and each adapter gives it to its engine (claude: `--add-dir`, codex: an extra
 * root of skills; opencode takes no folder from kodel, so a call of a skill there is its text in the message). A turn
 * that begins with `/<name>` of a skill of that folder calls it, the same words in every engine.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SKILL_NAME } from "@kodel-ai/pipeline-core";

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

/** The call a turn's text makes, when it begins with `/<name>` of a skill the session has; undefined otherwise. */
export function sessionSkillCall(
  said: string,
  skills: { dir: string } | undefined,
): SessionSkillCall | undefined {
  if (skills === undefined) return undefined;
  const match = /^\/([a-z][a-z0-9-]{0,63})(?:[ \t]+([\s\S]*))?$/.exec(said.trimStart());
  if (match === null) return undefined;
  const name = match[1] ?? "";
  // Agent names are one or two skill names with a dash: the same characters.
  if (!SKILL_NAME.test(name) && !/^[a-z][a-z0-9-]{1,63}$/.test(name)) return undefined;
  const path = join(sessionSkillsRoot(skills.dir), name, "SKILL.md");
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  return { name, rest: (match[2] ?? "").trim(), path, text };
}

/** A call written out for an engine that takes no skill of kodel's folder: the skill's text, then the person's words. */
export const skillCallAsText = (call: SessionSkillCall): string =>
  `Follow the skill "${call.name}" below for this request.\n\n<skill name="${call.name}">\n${call.text.trim()}\n</skill>${call.rest === "" ? "" : `\n\n${call.rest}`}`;
