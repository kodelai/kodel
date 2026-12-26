/**
 * The checks of a step as text: the same list the window's check card draws (`CheckItem`), one line a check, and
 * under a failed or a running one what the card shows open (why, the exit code, the rounds, the tail of its output).
 */
import type { CheckItem, CheckStatus } from "@kodel-ai/run-feed";
import { cyan, dim, green, red, wrapText, yellow } from "./ansi";

/** A check's state in one word, as the window says it. */
export const CHECK_WORD: Record<CheckStatus, string> = {
  next: "Queued",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  not_run: "Skipped",
  paused: "Paused",
  overridden: "Overridden",
  outdated: "Outdated",
};

const MARK: Record<CheckStatus, string> = {
  next: dim("○"),
  running: cyan("●"),
  passed: green("✓"),
  failed: red("✗"),
  not_run: dim("–"),
  paused: yellow("‖"),
  overridden: yellow("!"),
  outdated: yellow("!"),
};

/** How many lines of a failed check's output the text shows. */
const TAIL_LINES = 8;

function seconds(ms: number): string {
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;
}

/** The lines of a step's checks; a failed and a running check are told open. */
export function checkItemLines(items: readonly CheckItem[], width: number): string[] {
  const out: string[] = [];
  for (const c of items) {
    const bits = [
      c.what,
      c.rounds ? `round ${c.rounds.current}/${c.rounds.max}` : undefined,
      c.durationMs === undefined ? undefined : seconds(c.durationMs),
    ].filter((b): b is string => b !== undefined && b !== "");
    out.push(
      `  ${MARK[c.status]} ${c.label}${bits.length ? dim(` · ${bits.join(" · ")}`) : ""} ${dim(CHECK_WORD[c.status])}`,
    );
    const open = c.status === "failed" || c.status === "running";
    const indent = "      ";
    if (
      c.reason &&
      (open || c.status === "not_run" || c.status === "paused" || c.status === "overridden")
    ) {
      // With the output shown below, the engine's reason (which repeats it) is told by its first line.
      const reason = c.outputTail ? (c.reason.split("\n")[0] ?? c.reason) : c.reason;
      const lines = wrapText(reason, Math.max(20, width - indent.length));
      out.push(...lines.slice(0, open ? 6 : 1).map((l) => `${indent}${open ? red(l) : dim(l)}`));
    }
    if (!open) continue;
    if (c.exitCode !== undefined) out.push(`${indent}${dim(`exit ${c.exitCode}`)}`);
    if (c.rounds && c.rounds.history.length > 0) {
      const done = c.rounds.history.map(
        (r) =>
          `round ${r.round} ${r.passed ? "passed" : `${r.findings} issue${r.findings === 1 ? "" : "s"}`}`,
      );
      out.push(`${indent}${dim(done.join(" · "))}`);
    }
    if (c.outputTail) {
      const tail = c.outputTail.replace(/\s+$/, "").split("\n").slice(-TAIL_LINES);
      out.push(...tail.map((l) => `${indent}${dim(l)}`));
    }
  }
  return out;
}
