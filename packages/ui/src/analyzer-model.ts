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
  const rest =
    view.not_analyzed - (view.settings.enabled ? Math.max(0, top - view.ready - failed) : 0);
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

/** What a card of the Backlog shows of its analysis: done (green), being read or waiting to be (a spinner), or not
 * ready (grey), with words for its hint. */
export function markState(
  mark: AnalysisMark | undefined,
  key: string,
  view: AnalysisView | undefined,
): { state: "done" | "working" | "idle"; tip: string } {
  const working =
    view !== undefined &&
    (view.running === key || view.queued.includes(key) || (view.due ?? []).includes(key));
  if (working) {
    return {
      state: "working",
      tip: view?.running === key ? "Being analyzed now" : "Waits to be analyzed",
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
  return stop.kind === "cap"
    ? `The analyzer stopped: ${stop.why}. Change its settings or ask for an analysis to go on.`
    : `The analyzer stopped: ${stop.why}. Check the engine, then change its settings or ask for an analysis.`;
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
