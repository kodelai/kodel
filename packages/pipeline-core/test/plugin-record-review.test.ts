/**
 * The fixes of the review of the one plugin record (TASK-Y5R7, task 6): the codec's limits and markers.
 */
import { describe, expect, test } from "bun:test";
import {
  clipMigratedFrom,
  clipReason,
  decodePluginRecord,
  encodePluginRecord,
  MAX_MIGRATED_FROM,
  MAX_PART_REASON,
  type PluginRecord,
  PROJECT_FOLDER,
} from "../src/plugins";

const RECORD: PluginRecord = {
  v: 1,
  plugin: "jira",
  source: { from: "/plugins/jira" },
  projects: { "projects/p1": { parts: { tasks: { on: true } } } },
};

describe("y5r7 the record's codec after review", () => {
  test("y5r7_project_folder_refuses_dot_segments", () => {
    expect(PROJECT_FOLDER.test("projects/p1")).toBe(true);
    expect(PROJECT_FOLDER.test("checkouts/a.b")).toBe(true);
    for (const bad of ["projects/..", "projects/.", "checkouts/..", "checkouts/."]) {
      expect(PROJECT_FOLDER.test(bad)).toBe(false);
    }
    const read = decodePluginRecord({
      ...RECORD,
      projects: { "projects/..": { parts: { tasks: { on: true } } } },
    });
    expect(read.ok).toBe(false);
  });

  test("y5r7_record_keeps_secrets_merged_marker", () => {
    const record: PluginRecord = {
      ...RECORD,
      migrated: {
        at: "2026-12-18T00:00:00.000Z",
        from: ["tasks:projects/p1"],
        secrets_merged: "2026-12-18T00:00:01.000Z",
      },
    };
    expect(decodePluginRecord(JSON.parse(encodePluginRecord(record)))).toEqual({
      ok: true,
      record,
    });
  });

  test("y5r7_clip_reason_fits_the_codec", () => {
    const long = `the plugin came from git:https://example.com/${"x".repeat(3000)} here`;
    const reason = clipReason(long);
    expect(reason.length).toBe(MAX_PART_REASON);
    const record: PluginRecord = {
      ...RECORD,
      projects: { "projects/p1": { parts: { tasks: { on: false, reason } } } },
      migrated: {
        at: "2026-12-18T00:00:00.000Z",
        from: clipMigratedFrom(
          Array.from({ length: MAX_MIGRATED_FROM + 50 }, (_, n) => `tasks:projects/p${n}`),
        ),
      },
    };
    expect(() => encodePluginRecord(record)).not.toThrow();
    expect(record.migrated?.from.length).toBe(MAX_MIGRATED_FROM);
    expect(clipReason("")).toBe("off");
  });
});
