/**
 * What the window says about a project's analyzer (TASK-JVAR, `docs/analyzer.md`): pure, so a test reads it without
 * a browser.
 */
import type { AnalysisMark, AnalysisView } from "@kodel-ai/node-client";

/** The line under the title of the Backlog. */
export function analyzerHeadLine(view: AnalysisView): string {
  if (view.tasks_unreadable === true) return "The tasks cannot be read now";
  const parts: string[] = [];
  const top = Math.min(view.settings.ahead, view.backlog);
  if (view.settings.enabled) {
    parts.push(
      top === 0 ? "Nothing to analyze" : `${view.ready} of ${top} ready for the prioritizer`,
    );
  }
  const failed = view.marks.filter((m) => m.window && m.status === "failed").length;
  if (view.settings.enabled && failed > 0) parts.push(`${failed} failed`);
  // On: the tasks below the top it keeps; off: every task. Either way, those with no fresh text.
  const rest = view.marks.filter(
    (m) => m.status !== "done" && (!view.settings.enabled || !m.window),
  ).length;
  if (rest > 0) parts.push(`${rest} ${view.settings.enabled ? "more " : ""}not analyzed`);
  if (parts.length === 0)
    parts.push(view.backlog === 0 ? "Nothing to analyze" : "Every task is analyzed");
  return parts.join(" · ");
}

/** What the ⓘ of the Backlog's analyzer says. */
export function analyzerTip(view: AnalysisView): string {
  const n = view.settings.ahead;
  return view.settings.enabled
    ? `Keeps the top ${n} tasks of the Backlog analyzed, so the prioritizer always has them. It only writes a text about each task: it changes nothing and starts nothing. Analyze all reads the rest too.`
    : "Off: nothing is analyzed by itself. Turn it on to keep the top of the Backlog analyzed for the prioritizer; Analyze all reads every task now.";
}

/** What a card of the Backlog shows of its analysis: done (green), being read now (a spinner), waiting its turn in
 * this run of the analyzer (a ring), or not ready (grey), with words for its hint. */
export function markState(
  mark: AnalysisMark | undefined,
  key: string,
  view: AnalysisView | undefined,
): { state: "done" | "working" | "waiting" | "idle"; tip: string } {
  if (view !== undefined && view.running === key)
    return { state: "working", tip: "Being analyzed now" };
  // One task is read at a time: what a person asked for first, then what it reads by itself.
  const line = view === undefined ? [] : [...view.queued, ...(view.due ?? [])];
  const place = line.indexOf(key);
  if (place >= 0) {
    const before = place + (view?.running === undefined ? 0 : 1);
    return {
      state: "waiting",
      tip:
        before === 0 ? "Waits to be analyzed: next" : `Waits to be analyzed: ${before} before it`,
    };
  }
  switch (mark?.status) {
    case "done":
      return {
        state: "done",
        tip: mark.peek === undefined ? "Analyzed" : `Analyzed:\n${mark.peek}`,
      };
    case "stale":
      return { state: "idle", tip: "The task changed since it was analyzed" };
    case "changed":
      return { state: "idle", tip: "The task may have changed since it was analyzed" };
    case "failed":
      return {
        state: "idle",
        tip: `The analysis failed${mark.last_failure === undefined ? "" : `: ${mark.last_failure.problem}`}`,
      };
    default:
      return { state: "idle", tip: "Not analyzed" };
  }
}

/** Why the analyzer does not read by itself, in a sentence with what lifts it. */
export function stoppedLine(view: AnalysisView): string | undefined {
  const stop = view.stopped;
  if (stop === undefined) return undefined;
  switch (stop.kind) {
    case "cap":
      return `The analyzer waits: ${stop.why}. Raise Keep ready to give it more.`;
    case "held":
      return "You stopped the analyzer. Analyze all, or a change of its settings, starts it again.";
    default:
      return `The analyzer stopped: ${stop.why}. Check the engine, then change its settings or ask for an analysis.`;
  }
}

/** A Markdown link shows its address beside its words: the agent chose the words. */
export const linksWithAddress = (text: string): string =>
  text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, "$1 ($2)");

/**
 * The Backlog lane's line: with the analyzer on, how many of the top `ahead` tasks are ready; off, how many of the
 * Backlog are analyzed. `rest`: the tasks with no fresh text, which Analyze all reads.
 */
export function analyzerValue(view: AnalysisView): {
  done: number;
  of: number;
  word: string;
  rest: number;
} {
  const rest = view.marks.filter((m) => m.status !== "done").length;
  if (view.settings.enabled) {
    return {
      done: view.ready,
      of: Math.min(view.settings.ahead, view.backlog),
      word: "ready",
      rest,
    };
  }
  return { done: view.backlog - rest, of: view.backlog, word: "analyzed", rest };
}
