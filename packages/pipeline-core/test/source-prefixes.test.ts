/** TASK-DRME: a source of a tracker that holds several spaces or projects, each a key prefix. */
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import {
  parseProjectSettings,
  projectSettingsText,
  sourcePrefixes,
} from "../src/node/project-settings";
import { TaskService } from "../src/task-service";
import type { CallOptions, TaskAdapter, TaskSummary } from "../src/tasks";

const settings = (sources: unknown[]) => ({ version: 3, tasks: { sources } });
const refusal = (sources: unknown[]): string => {
  try {
    parseProjectSettings(settings(sources));
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("accepted");
};

describe("TASK-DRME: prefixes in the settings", () => {
  test("drme_source_prefixes_are_read_and_written_back", () => {
    const read = parseProjectSettings(
      settings([{ kind: "plugin:orion", prefix: "MDA", prefixes: ["OSA", "VTB"], from: "/p" }]),
    );
    const orion = read.tasks.sources.find((s) => s.kind === "plugin:orion");
    expect(orion?.prefixes).toEqual(["OSA", "VTB"]);
    expect(sourcePrefixes(orion as NonNullable<typeof orion>)).toEqual(["MDA", "OSA", "VTB"]);
    expect(projectSettingsText(read)).toContain("prefixes:");
    const again = parseProjectSettings(parse(projectSettingsText(read)));
    expect(again.tasks.sources.find((s) => s.kind === "plugin:orion")?.prefixes).toEqual([
      "OSA",
      "VTB",
    ]);
  });

  test("drme_prefix_taken_by_another_source_is_refused", () => {
    expect(
      refusal([
        { kind: "plugin:orion", prefix: "MDA", prefixes: ["OSA"], from: "/p" },
        { kind: "plugin:jira", prefix: "OSA", from: "/q" },
      ]),
    ).toContain("both have the prefix OSA");
  });

  test("drme_local_default_prefix_counts_as_taken", () => {
    expect(
      refusal([{ kind: "plugin:orion", prefix: "MDA", prefixes: ["TASK"], from: "/p" }]),
    ).toContain('the sources "local" and "orion" both have the prefix TASK');
  });

  test("drme_one_source_cannot_name_a_prefix_twice_and_the_local_one_has_one", () => {
    expect(
      refusal([{ kind: "plugin:orion", prefix: "MDA", prefixes: ["MDA"], from: "/p" }]),
    ).toContain("names the prefix MDA twice");
    expect(refusal([{ kind: "local", prefixes: ["X"] }])).toContain(
      "the local source has one prefix",
    );
    expect(
      refusal([{ kind: "plugin:orion", prefix: "MDA", prefixes: ["bad"], from: "/p" }]),
    ).toContain("capital letters");
  });
});

/** A tracker whose keys are what it is given, in any prefix: enough to see where a key goes. */
function tracker(kind: string, keys: string[]): TaskAdapter {
  const summary = (key: string): TaskSummary => ({
    key,
    title: key,
    status: "Open",
    state: "todo",
  });
  return {
    contract: 1,
    kind,
    capabilities: {
      subtasks: false,
      runs: "none",
      comment: "none",
      fields: false,
      priority: false,
      types: false,
    },
    resolveKey: async (input: string) =>
      keys.includes(input.toUpperCase()) ? input.toUpperCase() : undefined,
    schema: async () => ({ statuses: [{ name: "Open", state: "todo" }], fields: [] }),
    create: async () => {
      throw new Error("no");
    },
    get: async (key: string, _o: CallOptions) =>
      keys.includes(key)
        ? {
            task: {
              ...summary(key),
              runs: [],
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
            },
            subtasks: [],
          }
        : undefined,
    list: async () => ({ tasks: keys.map(summary), truncated: false, problems: [] }),
    update: async () => undefined,
  } as unknown as TaskAdapter;
}

describe("TASK-DRME: keys of several prefixes", () => {
  const service = () =>
    new TaskService([
      { name: "local", adapter: tracker("local", ["TASK-1"]), prefix: "TASK" },
      // ORION answers for KDL-9 and TASK-1 too: keys of other sources it must never be taken for.
      {
        name: "orion",
        adapter: tracker("plugin:orion", ["MDA-1", "OSA-5", "TASK-1", "KDL-9"]),
        prefix: "MDA",
        prefixes: ["OSA"],
      },
      { name: "kdl", adapter: tracker("plugin:kdl", ["KDL-9"]), prefix: "KDL" },
    ]);

  test("drme_source_prefixes_route_keys", async () => {
    const s = service();
    const osa = (await s.get({ key: "OSA-5" })) as unknown as {
      ok: boolean;
      task: { source: string };
    };
    expect(osa.ok).toBe(true);
    expect(osa.task.source).toBe("orion");
    const mda = (await s.get({ key: "MDA-1" })) as unknown as { task: { source: string } };
    expect(mda.task.source).toBe("orion");
  });

  test("drme_a_key_of_another_source_is_never_taken_from_this_one", async () => {
    const s = service();
    // TASK-1 is the local tracker's though ORION knows it too.
    const local = (await s.get({ key: "TASK-1" })) as unknown as { task: { source: string } };
    expect(local.task.source).toBe("local");
    const listed = (await s.list({ state: ["todo"] })) as unknown as {
      tasks: { key: string; source: string }[];
      problems: { source?: string; message: string }[];
    };
    const fromOrion = listed.tasks.filter((t) => t.source === "orion").map((t) => t.key);
    expect(fromOrion.sort()).toEqual(["MDA-1", "OSA-5"]);
    expect(
      listed.problems.some(
        (p) => p.source === "orion" && p.message.includes("keys of another source"),
      ),
    ).toBe(true);
  });

  test("drme_task_schema_lists_every_prefix", () => {
    const info = service()
      .sourceInfo()
      .find((x) => x.name === "orion");
    expect(info?.prefix).toBe("MDA");
    expect(info?.prefixes).toEqual(["OSA"]);
  });
});
