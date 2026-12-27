/**
 * Kodel's own skills (`docs/skills.md`, "Kodel's skills"): what the build carries, who each is offered to, and which
 * button of the window starts it. A button keeps no prompt of its own: it starts a session that is given the skill
 * from here. The texts live in `skills/<folder>/SKILL.md` at the root of the repository (or in code, for the plugin
 * rules) and are embedded in the build as text.
 */

import type { BuiltinSkill } from "@kodel-ai/local";
import {
  renderSkillText,
  type SkillFile,
  type SkillRole,
  skillAgentName,
} from "@kodel-ai/pipeline-core";
import analyze from "../../../../skills/analyze/SKILL.md" with { type: "text" };
import automation from "../../../../skills/automation/SKILL.md" with { type: "text" };
import design from "../../../../skills/design/SKILL.md" with { type: "text" };
import kodelRun from "../../../../skills/kodel-run/SKILL.md" with { type: "text" };
import { PLUGIN_DEV_RULES } from "../plugin-dev-rules";

/** A place in the window where a button starts a skill. */
export type SkillButton = "pipelines.design" | "plugins.develop" | "automations.ask";

export interface BuiltinSkillDef {
  /** The skill's name; the agent sees `kodel-<name>`, a pipeline names `kodel.<name>`. */
  name: string;
  roles: SkillRole[];
  /** The label of its buttons and of its line in the `/` menu. */
  title: string;
  /** What it takes after its name, for the `/` menu. */
  args?: string;
  buttons: SkillButton[];
  /** It talks with a person and needs their tools: a session an automation started is not given it. */
  with_person?: true;
  /** The whole SKILL.md, frontmatter included. */
  text: string;
}

const PLUGIN_SKILL = `---
name: kodel-plugin
description: Develop a plugin of this kodel node with the person, in the plugin's working folder.
---

${PLUGIN_DEV_RULES}
`;

export const BUILTIN_SKILLS: readonly BuiltinSkillDef[] = [
  {
    name: "design",
    roles: ["manager", "worker"],
    title: "Design a pipeline",
    args: "[what the pipeline is for]",
    buttons: ["pipelines.design"],
    text: design,
  },
  {
    name: "run",
    roles: ["worker"],
    title: "Run a task through a pipeline",
    args: "[pipeline] <task>",
    buttons: [],
    text: kodelRun,
  },
  {
    name: "plugin",
    roles: ["worker"],
    title: "Develop a plugin",
    buttons: ["plugins.develop"],
    text: PLUGIN_SKILL,
  },
  {
    name: "analyze",
    roles: ["manager"],
    title: "Audit the runs",
    args: "[project] [period]",
    buttons: [],
    text: analyze,
  },
  {
    name: "automation",
    roles: ["manager"],
    title: "Set up an automation",
    args: "[what should happen, and when]",
    buttons: ["automations.ask"],
    with_person: true,
    text: automation,
  },
];

/** A built-in skill's files as a source gives them: its frontmatter names it by its own name. */
export const builtinSkillFiles = (def: BuiltinSkillDef): SkillFile[] => [
  { path: "SKILL.md", text: renderSkillText(def.text, def.name) },
];

/** Kodel's skills as `LocalSkills` lists them; `automation`: for a session an automation started. */
export const builtinSkills = (automation = false): BuiltinSkill[] =>
  BUILTIN_SKILLS.filter((def) => !automation || def.with_person !== true).map((def) => ({
    name: def.name,
    roles: def.roles,
    files: builtinSkillFiles(def),
  }));

/** The built-in skill a button starts. */
export const skillOfButton = (button: SkillButton): BuiltinSkillDef | undefined =>
  BUILTIN_SKILLS.find((def) => def.buttons.includes(button));

/** The name an agent calls a built-in skill by: `kodel-design`. */
export const builtinAgentName = (def: BuiltinSkillDef): string => skillAgentName("kodel", def.name);
