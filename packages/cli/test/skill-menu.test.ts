import { describe, expect, test } from "bun:test";
import type { SkillView } from "@kodel-ai/node-client";
import { MENU_GROUP_ROWS, skillMenu, skillMenuRows } from "@kodel-ai/ui/skill-menu-model";

const skill = (
  name: string,
  source: SkillView["source"],
  description = `${name} things`,
  plugin?: string,
): SkillView => ({
  ref: `${source === "plugin" ? plugin : source}.${name}`,
  agent_name:
    source === "kodel" ? `kodel-${name}` : source === "plugin" ? `${plugin}-${name}` : name,
  source,
  ...(plugin === undefined ? {} : { plugin }),
  description,
  roles: ["worker"],
  version: "000000000000",
});

const names = (text: string, skills: readonly SkillView[], opened?: ReadonlySet<string>) =>
  skillMenu(text, skills, opened).map((g) => [g.label, g.skills.map((s) => s.agent_name), g.more]);

describe("skl the / menu", () => {
  const list = [
    skill("design", "kodel"),
    skill("review", "plugin", "Review a change", "lint"),
    skill("triage", "node", "Sort the backlog"),
    skill("code-review", "project", "Look over a diff"),
    skill("migrations", "project", "Write a migration and review it"),
  ];

  test("skl_menu_groups_by_source_in_precedence_order", () => {
    expect(names("/", list)).toEqual([
      ["Project", ["code-review", "migrations"], 0],
      ["Node", ["triage"], 0],
      ["lint", ["lint-review"], 0],
      ["Kodel", ["kodel-design"], 0],
    ]);
  });

  test("skl_menu_finds_by_any_part_of_the_name_and_by_description_best_fit_first", () => {
    expect(names("/review", list)).toEqual([
      ["Project", ["code-review", "migrations"], 0],
      ["lint", ["lint-review"], 0],
    ]);
    expect(names("/backlog", list)).toEqual([["Node", ["triage"], 0]]);
    expect(names("/Tri", list)).toEqual([["Node", ["triage"], 0]]);
    const ranked = [
      skill("rename-tri", "project"),
      skill("tri", "project"),
      skill("x", "project", "a tri step"),
    ];
    expect(names("/tri", ranked)).toEqual([["Project", ["tri", "rename-tri", "x"], 0]]);
  });

  test("skl_menu_stays_closed_once_something_follows_the_name", () => {
    expect(skillMenu("/triage now", list)).toEqual([]);
    expect(skillMenu("hello /triage", list)).toEqual([]);
    expect(skillMenu("/zzz", list)).toEqual([]);
  });

  test("skl_menu_caps_a_long_group_until_opened_or_typed", () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      skill(`s${String(i).padStart(2, "0")}`, "project"),
    );
    const [g] = skillMenu("/", many);
    expect(g?.skills.length).toBe(MENU_GROUP_ROWS);
    expect(g?.more).toBe(50 - MENU_GROUP_ROWS);
    const rows = skillMenuRows(skillMenu("/", many));
    expect(rows.at(-1)).toEqual({ kind: "more", group: "project", count: 50 - MENU_GROUP_ROWS });
    expect(skillMenu("/", many, new Set(["project"]))[0]?.skills.length).toBe(50);
    expect(skillMenu("/s", many)[0]?.skills.length).toBe(50);
  });
});
