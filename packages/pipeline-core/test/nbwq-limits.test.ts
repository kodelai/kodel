/**
 * TASK-NBWQ: the limit of the runs that wait for the person (`agents.max_open`) replaces `agents.max_runs`, and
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
  test("nbwq_settings_max_open_bounds_and_default", () => {
    // One run at work and one that waits for the person (TASK-NBWQ).
    expect(DEFAULT_AGENT_LIMITS.max_open).toBe(2);
    expect(DEFAULT_RUN_AGENTS).toBe(1);
    expect(parseProjectSettings({ version: 3 }).agents).toEqual({
      max_open: 2,
      max_parallel: 8,
    });
    const read = parseProjectSettings({ version: 3, agents: { max_open: 3 } });
    expect(read.agents.max_open).toBe(3);
    expect(parseProjectSettings(parse(projectSettingsText(read))).agents).toEqual(read.agents);
    for (const max_open of [0, 65, 1.5]) {
      expect(() => parseProjectSettings({ version: 3, agents: { max_open } })).toThrow(/agents/);
    }
  });

  test("nbwq_settings_max_runs_is_passed_over", () => {
    // A settings file from before the change still reads; its `max_runs` is not written back.
    const read = parseProjectSettings({
      version: 3,
      agents: { max_runs: 4, max_waiting: 3, max: 2 },
    });
    expect(read.agents).toEqual({ max: 2, max_open: 2, max_parallel: 8 });
    expect(projectSettingsText(read)).not.toContain("max_runs");
    expect(projectSettingsText(read)).not.toContain("max_waiting");
  });
});
