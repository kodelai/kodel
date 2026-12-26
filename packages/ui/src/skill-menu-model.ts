/**
 * The `/` menu of a field (`docs/skills.md`): which skills it shows for what was typed, in which groups and order.
 */
import type { SkillView } from "@kodel-ai/node-client";

/** The rows a group of the `/` menu shows before its "more" row, while nothing is typed after `/`. */
export const MENU_GROUP_ROWS = 8;

/** One group of the `/` menu: the skills of one source, in the order of precedence. */
export interface SkillMenuGroup {
  /** `project`, `node`, `kodel` or `plugin:<id>`. */
  key: string;
  label: string;
  skills: readonly SkillView[];
  /** How many more the group holds than it shows. */
  more: number;
}

const groupKey = (s: SkillView) => (s.source === "plugin" ? `plugin:${s.plugin ?? ""}` : s.source);
const groupRank = (key: string) =>
  key === "project" ? 0 : key === "node" ? 1 : key.startsWith("plugin:") ? 2 : 3;
const groupLabel = (key: string) =>
  key === "project"
    ? "Project"
    : key === "node"
      ? "Node"
      : key === "kodel"
        ? "Kodel"
        : key.slice(7);

/** How well a skill fits what was typed: 0 the start of its name, 1 inside its name, 2 its text; undefined, none. */
function fit(skill: SkillView, typed: string): number | undefined {
  if (typed === "" || skill.agent_name.startsWith(typed)) return 0;
  if (skill.agent_name.includes(typed)) return 1;
  const text = `${skill.title ?? ""} ${skill.description}`.toLowerCase();
  return text.includes(typed) ? 2 : undefined;
}

/**
 * The `/` menu a field's text asks for: open while the text is `/` and a word, nothing after it yet. Skills are found
 * by any part of the name or by a word of their text; they come in groups by source (project, node, plugins, kodel),
 * the best fit first in each. With nothing typed a group shows `MENU_GROUP_ROWS` unless it is in `opened`.
 */
export function skillMenu(
  text: string,
  skills: readonly SkillView[],
  opened: ReadonlySet<string> = new Set(),
): SkillMenuGroup[] {
  const m = /^\/([a-z0-9-]*)$/i.exec(text);
  if (m === null) return [];
  const typed = (m[1] ?? "").toLowerCase();
  const groups = new Map<string, { skill: SkillView; fit: number }[]>();
  for (const skill of skills) {
    const f = fit(skill, typed);
    if (f === undefined) continue;
    const key = groupKey(skill);
    const list = groups.get(key) ?? [];
    list.push({ skill, fit: f });
    groups.set(key, list);
  }
  return [...groups.entries()]
    .sort(([a], [b]) => groupRank(a) - groupRank(b) || a.localeCompare(b))
    .map(([key, list]) => {
      const all = list
        .sort((a, b) => a.fit - b.fit || a.skill.agent_name.localeCompare(b.skill.agent_name))
        .map((e) => e.skill);
      const cap = typed === "" && !opened.has(key) ? MENU_GROUP_ROWS : all.length;
      return {
        key,
        label: groupLabel(key),
        skills: all.slice(0, cap),
        more: all.length - Math.min(cap, all.length),
      };
    });
}

/** A row of the `/` menu the arrows move over: a skill, or the "more" row of a group. */
export type SkillMenuRow =
  | { kind: "skill"; skill: SkillView }
  | { kind: "more"; group: string; count: number };

/** The rows of a menu, top to bottom. */
export function skillMenuRows(groups: readonly SkillMenuGroup[]): SkillMenuRow[] {
  return groups.flatMap((g): SkillMenuRow[] => [
    ...g.skills.map((skill): SkillMenuRow => ({ kind: "skill", skill })),
    ...(g.more > 0 ? [{ kind: "more", group: g.key, count: g.more } as const] : []),
  ]);
}
