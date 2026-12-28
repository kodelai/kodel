/**
 * The log of a step as the run feed shows it (TASK-PSJR): its lines in the order they were said, the calls of tools
 * folded into series, a call opened to its request and response, a subagent as a card of its own; and the hue of a
 * step's span. Pure, so a test reads it without a browser.
 */
import type { FeedEntry } from "@kodel-ai/run-feed";

/** A group of the log: one line, or a run of calls folded into one row. */
export type LogGroup =
  | { kind: "line"; entry: FeedEntry }
  | { kind: "calls"; id: string; entries: FeedEntry[] };

const isCall = (e: FeedEntry): boolean => e.kind === "tool_call" || e.kind === "reasoning";

/**
 * The log in groups: consecutive calls (and the model's thinking between them) are one series; a single call stays a
 * line of its own, so a series row never hides one call behind a count.
 */
export function logGroups(log: readonly FeedEntry[]): LogGroup[] {
  const out: LogGroup[] = [];
  let run: FeedEntry[] = [];
  const flush = () => {
    if (run.length === 0) return;
    const calls = run.filter((e) => e.kind === "tool_call");
    if (calls.length <= 1) for (const e of run) out.push({ kind: "line", entry: e });
    else out.push({ kind: "calls", id: `calls-${run[0]?.id ?? ""}`, entries: run });
    run = [];
  };
  for (const e of log) {
    if (isCall(e)) run.push(e);
    else {
      flush();
      out.push({ kind: "line", entry: e });
    }
  }
  flush();
  return out;
}

/** What a series row says: how many calls, and the tools they were, first three by first use. */
export function seriesText(entries: readonly FeedEntry[], label: (tool: string) => string): string {
  const calls = entries.filter((e) => e.kind === "tool_call");
  const names: string[] = [];
  for (const c of calls) {
    const name = label(c.tool_name);
    if (!names.includes(name)) names.push(name);
  }
  const shown = names.slice(0, 3).join(", ");
  const more = names.length > 3 ? ` +${names.length - 3}` : "";
  const failed = calls.filter(
    (c) => c.status === "error" || c.permission?.status === "denied",
  ).length;
  return `${calls.length} tool calls · ${shown}${more}${failed > 0 ? ` · ${failed} failed` : ""}`;
}

/** The keys a request of kodel's carries that are nobody's to read (`claim_token` and its kind). */
const SECRET_KEY =
  /"([A-Za-z0-9_]*(?:token|secret|password|api_key|apikey)[A-Za-z0-9_]*)"\s*:\s*"[^"]*"/gi;

/** A request or a response as a person reads it: JSON laid out, a token never shown. */
export function callText(raw: string): string {
  const masked = raw.replace(SECRET_KEY, (_m, key: string) => `"${key}":"•••"`);
  const trimmed = masked.trim();
  if (!/^[{[]/.test(trimmed)) return masked;
  try {
    return JSON.stringify(JSON.parse(trimmed), null, 2);
  } catch {
    return masked;
  }
}

/** The hues a step's span may take: none is a hue of a state (done, failed, waiting), so a span never reads as one. */
export const STEP_HUES = 6;

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/**
 * The hue of each step of a pipeline: the hash of its slug, so a step has one hue in every run of the pipeline; where
 * two steps of the pipeline would share one, the later (in the order given) takes the next free hue. Past six steps
 * hues repeat, never for neighbours in the order.
 */
export function stepHues(slugs: readonly string[]): Map<string, number> {
  const out = new Map<string, number>();
  const taken = new Set<number>();
  let previous: number | undefined;
  for (const slug of slugs) {
    if (out.has(slug)) continue;
    let hue = hash(slug) % STEP_HUES;
    if (taken.size >= STEP_HUES) taken.clear();
    for (let i = 0; i < STEP_HUES && (taken.has(hue) || hue === previous); i++) {
      hue = (hue + 1) % STEP_HUES;
    }
    taken.add(hue);
    out.set(slug, hue);
    previous = hue;
  }
  return out;
}
