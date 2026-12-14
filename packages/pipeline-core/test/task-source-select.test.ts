/** TASK-NXKZ: the contract of a source's selection, its place in settings.yaml and in the trust hash. */
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import { checkConditions, checkOrder, KodelError, TASK_LIMITS } from "../src";
import { parseProjectSettings, projectSettingsText } from "../src/node";
import { canonicalConfig, parseManifest } from "../src/plugins";

const codeOf = (work: () => unknown): string | undefined => {
  try {
    work();
  } catch (error) {
    return error instanceof KodelError ? error.code : "other";
  }
  return undefined;
};
const messageOf = (work: () => unknown): string => {
  try {
    work();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "";
};

const manifest = (capabilities: Record<string, unknown>) => ({
  id: "acme-tracker",
  version: "0.1.0",
  api: 1,
  entry: "plugin.ts",
  tasks: {
    capabilities: {
      subtasks: false,
      runs: "none",
      comment: "none",
      fields: false,
      priority: false,
      types: false,
      ...capabilities,
    },
  },
});

describe("the contract of a selection", () => {
  test("nxkz_manifest_accepts_query_capability", () => {
    const parsed = parseManifest(JSON.stringify(manifest({ query: true })));
    expect(parsed.tasks?.capabilities.query).toBe(true);
  });

  test("nxkz_manifest_refuses_unknown_capability_still", () => {
    expect(codeOf(() => parseManifest(JSON.stringify(manifest({ sorting: true }))))).toBe(
      "PLUGIN_INVALID",
    );
  });

  test("nxkz_conditions_refused_over_limits", () => {
    const one = { field: "label", op: "is", values: ["bug"] };
    expect(
      codeOf(() => checkConditions("where", Array(TASK_LIMITS.conditions + 1).fill(one))),
    ).toBe("INVALID_TASK");
    const values = Array.from({ length: TASK_LIMITS.conditionValues + 1 }, (_, n) => `v${n}`);
    expect(codeOf(() => checkConditions("where", [{ ...one, values }]))).toBe("INVALID_TASK");
    expect(codeOf(() => checkConditions("where", [{ ...one, values: ["a\u0007b"] }]))).toBe(
      "INVALID_TASK",
    );
    expect(codeOf(() => checkConditions("where", [{ ...one, values: ["bug", "bug"] }]))).toBe(
      "INVALID_TASK",
    );
    const keys = Array.from({ length: TASK_LIMITS.orderKeys + 1 }, (_, n) => ({
      field: `f${n}`,
      dir: "asc",
    }));
    expect(codeOf(() => checkOrder("order", keys))).toBe("INVALID_TASK");
  });

  test("nxkz_condition_with_unknown_op_is_invalid_task", () => {
    expect(
      codeOf(() => checkConditions("where", [{ field: "label", op: "like", values: ["x"] }])),
    ).toBe("INVALID_TASK");
    expect(codeOf(() => checkConditions("where", [{ field: "label", op: "is", values: [] }]))).toBe(
      "INVALID_TASK",
    );
  });
});

describe("the selection in settings.yaml", () => {
  const github = (select: unknown) => ({
    version: 3,
    tasks: {
      sources: [{ kind: "plugin:github", from: "builtin:github", prefix: "GH", select }],
    },
  });

  test("nxkz_settings_select_parsed_in_version_3", () => {
    const settings = parseProjectSettings(
      github({
        where: [
          { field: "assignee", op: "is", values: ["@me"] },
          {
            field: "type",
            op: "any_of",
            values: ["IT_1", "IT_2"],
            labels: { IT_1: "Bug", IT_2: "Feature" },
          },
        ],
        order: [{ field: "updated", dir: "desc", name: "Updated" }],
      }),
    );
    const source = settings.tasks.sources.find((s) => s.name === "github");
    expect(source?.select?.where?.[1]?.labels).toEqual({ IT_1: "Bug", IT_2: "Feature" });
    expect(source?.select?.order).toEqual([{ field: "updated", dir: "desc", name: "Updated" }]);
  });

  test("nxkz_settings_select_refused_over_limits_names_the_key", () => {
    const where = Array(TASK_LIMITS.conditions + 1).fill({
      field: "label",
      op: "is",
      values: ["x"],
    });
    const message = messageOf(() => parseProjectSettings(github({ where })));
    expect(message).toContain("tasks.sources[0].select.where");
    expect(messageOf(() => parseProjectSettings(github({ where: [{ field: "x" }] })))).toContain(
      "tasks.sources[0].select.where",
    );
    expect(messageOf(() => parseProjectSettings(github({ limit: 3 })))).toContain(
      "tasks.sources[0].select.limit",
    );
    expect(
      messageOf(() =>
        parseProjectSettings(
          github({ where: [{ field: "label", op: "is", values: ["a"], labels: { b: "B" } }] }),
        ),
      ),
    ).toContain('"b" is not one of its values');
  });

  test("nxkz_settings_select_names_refuse_control_characters", () => {
    // The names come from the tracker and are printed in a terminal by `kodel plugin policy`.
    const named = (name: string) =>
      messageOf(() =>
        parseProjectSettings(
          github({
            where: [{ field: "milestone", op: "is", values: ["m1"], labels: { m1: name } }],
          }),
        ),
      );
    expect(named("\u001b[2Jgone")).toContain("control characters");
    expect(named("\u009b31m")).toContain("control characters");
    expect(named("Sprint 4")).toBe("");
    expect(
      messageOf(() =>
        parseProjectSettings(
          github({ order: [{ field: "updated", dir: "desc", name: "a\u0007" }] }),
        ),
      ),
    ).toContain("control characters");
  });

  test("nxkz_settings_writes_keep_select", () => {
    const select = {
      where: [{ field: "label", op: "none_of", values: ["wontfix"] }],
      order: [{ field: "priority", dir: "desc" }],
    };
    const settings = parseProjectSettings(github(select));
    // A write of another part (the limits) keeps the selection.
    const text = projectSettingsText({
      ...settings,
      agents: { ...settings.agents, max_waiting: 3 },
    });
    const again = parseProjectSettings(parse(text));
    expect(again.tasks.sources.find((s) => s.name === "github")?.select).toEqual(select as never);
    expect(again.agents.max_waiting).toBe(3);
  });

  test("nxkz_trust_hash_ignores_select", () => {
    const entry = { kind: "plugin:github", from: "builtin:github", prefix: "GH", options: {} };
    const narrowed = {
      ...entry,
      select: { where: [{ field: "label", op: "is", values: ["bug"] }] },
    };
    expect(canonicalConfig(narrowed)).toBe(canonicalConfig(entry));
    expect(canonicalConfig({ ...entry, options: { repo: "a/b" } })).not.toBe(
      canonicalConfig(entry),
    );
  });
});
