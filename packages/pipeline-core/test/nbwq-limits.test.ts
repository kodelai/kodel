/**
 * TASK-NBWQ: the limit of the runs that wait for the person (`agents.max_waiting`) replaces `agents.max_runs`, and
 * `agents.max` has a default of one agent of a run.
 */
import { describe, expect, test } from "bun:test";
import { parse } from "yaml";
import {
  DEFAULT_AGENT_LIMITS,
  DEFAULT_RUN_AGENTS,
  parseProjectSettings,
  projectSettingsText,
} from "../src/node";

describe("nbwq the project's limits", () => {
  test("nbwq_settings_max_waiting_bounds_and_default", () => {
    expect(DEFAULT_AGENT_LIMITS.max_waiting).toBe(1);
    expect(DEFAULT_RUN_AGENTS).toBe(1);
    expect(parseProjectSettings({ version: 3 }).agents).toEqual({
      max_waiting: 1,
      max_parallel: 8,
    });
    const read = parseProjectSettings({ version: 3, agents: { max_waiting: 3 } });
    expect(read.agents.max_waiting).toBe(3);
    expect(parseProjectSettings(parse(projectSettingsText(read))).agents).toEqual(read.agents);
    for (const max_waiting of [0, 65, 1.5]) {
      expect(() => parseProjectSettings({ version: 3, agents: { max_waiting } })).toThrow(/agents/);
    }
  });

  test("nbwq_settings_max_runs_is_passed_over", () => {
    // A settings file from before the change still reads; its `max_runs` is not written back.
    const read = parseProjectSettings({ version: 3, agents: { max_runs: 4, max: 2 } });
    expect(read.agents).toEqual({ max: 2, max_waiting: 1, max_parallel: 8 });
    expect(projectSettingsText(read)).not.toContain("max_runs");
  });
});
