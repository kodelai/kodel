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

/** The word on a card of the Backlog, and its tone; none for a task with no analysis. */
export function markWord(
  mark: AnalysisMark | undefined,
): { word: string; tone: "ok" | "warn" | "bad" } | undefined {
  switch (mark?.status) {
    case "done":
      return { word: "Analyzed", tone: "ok" };
    case "changed":
      return { word: "May have changed", tone: "warn" };
    case "stale":
      return { word: "Stale", tone: "warn" };
    case "failed":
      return { word: "Analysis failed", tone: "bad" };
    default:
      return undefined;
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

/** The cost hint of the settings: what keeping `ahead` tasks ready costs. */
export function costHint(ahead: number, usdPerCall: number | undefined): string {
  const per = usdPerCall ?? 0.07;
  const fill = (ahead * per).toFixed(2);
  const source = usdPerCall === undefined ? "an estimate" : "the mean of its last calls";
  return `≈ $${fill} to fill ${ahead}, then ≈ $${per.toFixed(2)} for each task that leaves the Backlog or is edited (${source})`;
}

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
