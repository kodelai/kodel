/**
 * What the analyzer keeps of one task (TASK-JVAR): the text its agent wrote about the task, and what the node needs
 * to know whether that text is still about the task as it is now. Kept by the node in
 * `<state base>/analysis/<project>/tasks/<source>/<key>.json`, never in the tracker.
 *
 * Every call of the analyzer's agent, automatic or by hand, adds one line to the project's ledger (`ledger.jsonl`
 * beside the records): what it cost and whether it worked. The ledger is only appended to; it is what the rolling cap
 * of automatic calls, the pause after broken calls and the cost estimate are counted from.
 *
 * Machine-local state with one codec per kind: `decode` drops unknown fields of a known `v` and refuses a newer `v`
 * with "upgrade kodel"; `encode` writes every field or refuses.
 */
import { z } from "zod/v3";
import { EFFORTS } from "../sessions/events";
import { ANALYZER_ENGINES, decodeLenient } from "./settings";

export const ANALYSIS_RECORD_VERSION = 1;

const usageSchema = z
  .object({
    input: z.number().nonnegative().optional(),
    output: z.number().nonnegative().optional(),
    total: z.number().nonnegative().optional(),
    usd: z.number().nonnegative().optional(),
    /** `usd` comes from the price table, not from the engine. */
    estimated: z.boolean().optional(),
  })
  .strict();

export type AnalysisUsage = z.infer<typeof usageSchema>;

const failureSchema = z
  .object({
    at: z.string(),
    /** What went wrong, redacted and short. */
    problem: z.string().max(1000),
    /** `engine`: the engine itself failed (no sign-in, an API error, it did not start); `task`: this task did. */
    kind: z.enum(["engine", "task"]),
  })
  .strict();

export const analysisRecordSchema = z
  .object({
    v: z.number().int().positive(),
    source: z.string().min(1).max(200),
    key: z.string().min(1).max(300),
    /**
     * `done`: there is a text. `pending`: the task waits for its first call. `failed`: no call gave a text yet. A
     * failed call on a task that has a text keeps `done` and only sets `last_failure`.
     */
    status: z.enum(["done", "pending", "failed"]),
    /** The text of the last call that worked, redacted. */
    text: z.string().optional(),
    analyzed_at: z.string().optional(),
    /** The commit of the tree the agent read. */
    commit: z.string().max(100).optional(),
    trigger: z.enum(["auto", "manual"]).optional(),
    /** The hash of the task's title and body that `text` was written about. */
    task_hash: z.string().optional(),
    /** The hash of the task as last read: unequal to `task_hash`, the text is stale. */
    seen_task_hash: z.string(),
    /** The tracker's `updated_at` when the task was last read: an unequal one means "may have changed". */
    seen_updated_at: z.string().optional(),
    /** The hash of the person's prompt (kodel's frame left out) that `text` was written with. */
    prompt_hash: z.string().optional(),
    engine: z.enum(ANALYZER_ENGINES).optional(),
    model: z.string().max(200).optional(),
    effort: z.enum(EFFORTS).optional(),
    usage: usageSchema.optional(),
    last_failure: failureSchema.optional(),
  })
  .strict();

export type AnalysisRecord = z.infer<typeof analysisRecordSchema>;

export type AnalysisRecordDecode =
  | { ok: true; record: AnalysisRecord }
  | { ok: false; code: "CANNOT_READ" | "NEWER_FORMAT"; why: string };

export function decodeAnalysisRecord(raw: unknown): AnalysisRecordDecode {
  return decodeLenient(raw, analysisRecordSchema, ANALYSIS_RECORD_VERSION, (record) => {
    const problem = analysisRecordProblem(record);
    return problem === undefined
      ? { ok: true as const, record }
      : { ok: false as const, code: "CANNOT_READ" as const, why: problem };
  });
}

export function encodeAnalysisRecord(record: AnalysisRecord): string {
  const parsed = analysisRecordSchema.parse(record);
  const problem = analysisRecordProblem(parsed);
  if (problem !== undefined) throw new Error(problem);
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

/** What makes a record that fits the schema still not one the node writes. */
function analysisRecordProblem(record: AnalysisRecord): string | undefined {
  if (record.status === "done" && (record.text === undefined || record.task_hash === undefined)) {
    return "status: done without text and task_hash";
  }
  if (record.status !== "done" && record.text !== undefined)
    return `status: ${record.status} with a text`;
  if (record.status === "failed" && record.last_failure === undefined)
    return "status: failed without last_failure";
  return undefined;
}

/** Whether the text is about the task as last read. */
export const analysisIsFresh = (record: AnalysisRecord): boolean =>
  record.status === "done" && record.task_hash === record.seen_task_hash;

/** One call of the analyzer's agent. */
export const ledgerLineSchema = z
  .object({
    v: z.number().int().positive(),
    at: z.string(),
    source: z.string().min(1).max(200),
    key: z.string().min(1).max(300),
    trigger: z.enum(["auto", "manual"]),
    /** `stopped`: a person stopped the call halfway; it was paid for and counts like the others. */
    outcome: z.enum(["done", "failed", "stopped"]),
    /** With `failed`: whether the engine or the task failed (only engine failures count toward the pause). */
    failure: z.enum(["engine", "task"]).optional(),
    engine: z.enum(ANALYZER_ENGINES),
    model: z.string().max(200).optional(),
    effort: z.enum(EFFORTS).optional(),
    ms: z.number().int().nonnegative(),
    usage: usageSchema.optional(),
  })
  .strict();

export type LedgerLine = z.infer<typeof ledgerLineSchema>;

/** A line of the ledger that this engine cannot read is skipped, not fatal: the ledger is only a count. */
export function decodeLedgerLine(raw: unknown): LedgerLine | undefined {
  const read = decodeLenient(raw, ledgerLineSchema, ANALYSIS_RECORD_VERSION, (line) => ({
    ok: true as const,
    line,
  }));
  return read.ok ? read.line : undefined;
}

export function encodeLedgerLine(line: LedgerLine): string {
  const parsed = ledgerLineSchema.parse(line);
  if (parsed.outcome === "failed" && parsed.failure === undefined)
    throw new Error("failed without failure");
  return `${JSON.stringify(parsed)}\n`;
}
