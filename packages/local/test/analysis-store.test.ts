/**
 * Where the analyzer keeps what it knows (TASK-JVAR): outside the history base an agent's sandbox opens, decoded
 * again on every read.
 */
import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { AnalysisRecord } from "@kodel-ai/pipeline-core/analysis";
import {
  analysisLedgerFile,
  analysisPromptHash,
  analysisRecordFile,
  analysisTaskHash,
  analyzerSettingsFile,
  appendLedgerLine,
  listAnalysisRecords,
  readAnalysisRecord,
  readAnalyzerSettings,
  readLedger,
  setAnalyzerSettings,
  writeAnalysisRecord,
} from "../src/analysis";

const PROJECT = "projects/p_one";
const NOW = new Date("2026-12-13T10:00:00.000Z");

const record = (key: string): AnalysisRecord => ({
  v: 1,
  source: "local",
  key,
  status: "done",
  text: "text",
  task_hash: "h",
  seen_task_hash: "h",
});

describe("jvar the analyzer's store", () => {
  test("jvar_store_lives_outside_the_history_base", () => {
    const base = mkdtempSync(join(tmpdir(), "jvar-"));
    const history = join(base, "projects", "p_one");
    for (const file of [
      analyzerSettingsFile(base, PROJECT),
      analysisRecordFile(base, PROJECT, "local", "TASK-1"),
      analysisLedgerFile(base, PROJECT),
    ]) {
      expect(relative(history, file).startsWith("..")).toBe(true);
    }
    // Not at the top of the trust folder: the daemon's trustStamp reads only the .json files there.
    expect(analyzerSettingsFile(base, PROJECT)).toBe(
      join(base, "trust", "projects", "p_one", "analyzer", "settings.json"),
    );
  });

  test("jvar_settings_are_written_by_a_person_and_refused_when_unusable", async () => {
    const base = mkdtempSync(join(tmpdir(), "jvar-"));
    expect((await readAnalyzerSettings(base, PROJECT)).enabled).toBe(false);
    const set = await setAnalyzerSettings(
      base,
      PROJECT,
      { enabled: true, ahead: 25 },
      "device:a",
      NOW,
    );
    expect(set.enabled).toBe(true);
    expect(await readAnalyzerSettings(base, PROJECT)).toEqual(set);
    await expect(
      setAnalyzerSettings(base, PROJECT, { effort: "minimal" }, "device:a", NOW),
    ).rejects.toThrow("minimal");
    expect(await readAnalyzerSettings(base, PROJECT)).toEqual(set);
    writeFileSync(analyzerSettingsFile(base, PROJECT), "{not json");
    await expect(readAnalyzerSettings(base, PROJECT)).rejects.toThrow("not JSON");
  });

  test("jvar_records_round_trip_and_a_forged_one_is_ignored", async () => {
    const base = mkdtempSync(join(tmpdir(), "jvar-"));
    await writeAnalysisRecord(base, PROJECT, record("TASK-1"));
    await writeAnalysisRecord(base, PROJECT, record("../../escape"));
    expect(await readAnalysisRecord(base, PROJECT, "local", "TASK-1")).toEqual(record("TASK-1"));
    expect(analysisRecordFile(base, PROJECT, "local", "../../escape")).toContain(
      join("tasks", "local", "%2E%2E%2F..%2Fescape.json"),
    );
    expect((await listAnalysisRecords(base, PROJECT)).map((r) => r.key).sort()).toEqual([
      "../../escape",
      "TASK-1",
    ]);

    // A file under one task's name that holds another task's record is not that task's analysis.
    const file = analysisRecordFile(base, PROJECT, "local", "TASK-2");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify(record("TASK-1")));
    expect(await readAnalysisRecord(base, PROJECT, "local", "TASK-2")).toBe(undefined);
    // One that does not decode is absent.
    writeFileSync(
      analysisRecordFile(base, PROJECT, "local", "TASK-1"),
      JSON.stringify({ ...record("TASK-1"), text: undefined }),
    );
    expect(await readAnalysisRecord(base, PROJECT, "local", "TASK-1")).toBe(undefined);
    expect((await listAnalysisRecords(base, PROJECT)).map((r) => r.key)).toEqual(["../../escape"]);
  });

  test("jvar_ledger_is_appended_and_read_since", async () => {
    const base = mkdtempSync(join(tmpdir(), "jvar-"));
    const line = (at: string) => ({
      v: 1,
      at,
      source: "local",
      key: "TASK-1",
      trigger: "auto" as const,
      outcome: "done" as const,
      engine: "claude" as const,
      ms: 10,
    });
    await appendLedgerLine(base, PROJECT, line("2026-12-12T00:00:00.000Z"));
    await appendLedgerLine(base, PROJECT, line("2026-12-13T00:00:00.000Z"));
    writeFileSync(analysisLedgerFile(base, PROJECT), 'garbage\n{"v":7}\n', { flag: "a" });
    expect(await readLedger(base, PROJECT)).toHaveLength(2);
    expect(await readLedger(base, PROJECT, "2026-12-12T12:00:00.000Z")).toEqual([
      line("2026-12-13T00:00:00.000Z"),
    ]);
  });

  test("jvar_hashes", () => {
    const task = { key: "K", title: "t", body: "b" };
    expect(analysisTaskHash(task)).toMatch(/^[0-9a-f]{64}$/);
    expect(analysisTaskHash({ ...task, priority: "high" })).toBe(analysisTaskHash(task));
    expect(analysisPromptHash(undefined)).toBe(analysisPromptHash(""));
  });

  test("jvar_ledger_keeps_two_days_past_its_size", async () => {
    const base = mkdtempSync(join(tmpdir(), "jvar-"));
    const line = (at: string) => ({
      v: 1,
      at,
      source: "local",
      key: "TASK-1".padEnd(250, "x"),
      trigger: "auto" as const,
      outcome: "done" as const,
      engine: "claude" as const,
      ms: 10,
    });
    const old = new Date("2026-12-01T00:00:00.000Z").getTime();
    // Old lines past the size, then one now: the old ones go.
    const body = Array.from({ length: 4000 }, (_, i) =>
      JSON.stringify(line(new Date(old + i).toISOString())),
    ).join("\n");
    mkdirSync(join(analysisLedgerFile(base, PROJECT), ".."), { recursive: true });
    writeFileSync(analysisLedgerFile(base, PROJECT), `${body}\n`);
    await appendLedgerLine(base, PROJECT, line("2026-12-13T00:00:00.000Z"));
    expect(await readLedger(base, PROJECT)).toHaveLength(1);
  });
});
