/**
 * The task of a run that completed with its pull request still open waits for the merge (F13 of the GitHub e2e): the
 * end of the run leaves it in progress with a `task_note` `awaits_merge` that names the pull requests. The node asks
 * the code host about them now and then, and closes the task once they all merged; one closed without a merge leaves
 * the task to the person, with a comment. What came of it is a `task_note` of the run, so it is asked no more.
 */
import type { JournalRecord, OpenPullRequest, RunState } from "@kodel-ai/pipeline-core";

/** What the code host says of a pull request now; `undefined` when it could not be asked. */
export type PullRequestNow = "open" | "merged" | "closed" | undefined;

export interface MergeWatchRun {
  journal(): Promise<JournalRecord[]>;
  settlePullRequests(prs: { merged: OpenPullRequest[]; closed: OpenPullRequest[] }): Promise<void>;
}

export interface MergeWatchInput {
  runSummaries(): Promise<{ meta: { runId: string }; state: RunState | undefined }[]>;
  open(runId: string): Promise<MergeWatchRun | undefined>;
  /** Asks the code host; a pull request of a repository that is not the project's is never asked about. */
  readPr(pr: OpenPullRequest): Promise<PullRequestNow>;
  now: () => number;
}

/** How often the node asks about the pull requests of a project's completed runs. */
export const MERGE_WATCH_MS = 60_000;

/** A run that completed longer ago is not asked about any more: its task is left as it is. */
export const MERGE_WATCH_DAYS = 30;

const prsOf = (value: unknown): OpenPullRequest[] =>
  Array.isArray(value)
    ? value.filter(
        (p): p is OpenPullRequest =>
          typeof p === "object" &&
          p !== null &&
          typeof (p as OpenPullRequest).host === "string" &&
          typeof (p as OpenPullRequest).repo === "string" &&
          typeof (p as OpenPullRequest).number === "number" &&
          typeof (p as OpenPullRequest).url === "string",
      )
    : [];

/** The pull requests a completed run's task waits for: those of its last `task_link`, when that is `awaits_merge`. */
export function awaitedPullRequests(journal: readonly JournalRecord[]): OpenPullRequest[] {
  const last = [...journal].reverse().find((r) => r.event === "task_link");
  return last?.what === "awaits_merge" ? prsOf(last.prs) : [];
}

/**
 * One look: every completed run whose task waits for a merge is asked about. Returns a line for each task that was
 * closed or left to the person. A pull request the host cannot answer about now is asked again at the next look.
 */
export async function settleMergedRuns(input: MergeWatchInput): Promise<string[]> {
  const lines: string[] = [];
  const since = input.now() - MERGE_WATCH_DAYS * 86_400_000;
  for (const summary of await input.runSummaries()) {
    const state = summary.state;
    if (state?.status !== "completed" || state.taskKey === undefined) continue;
    if ((state.finishedAt ?? state.startedAt) < since) continue;
    const run = await input.open(summary.meta.runId);
    if (run === undefined) continue;
    const awaited = awaitedPullRequests(await run.journal());
    if (awaited.length === 0) continue;
    const merged: OpenPullRequest[] = [];
    const closed: OpenPullRequest[] = [];
    let unknown = false;
    for (const pr of awaited) {
      const now = await input.readPr(pr).catch(() => undefined);
      if (now === "merged") merged.push(pr);
      else if (now === "closed") closed.push(pr);
      else if (now === undefined) unknown = true;
    }
    if (closed.length === 0 && (unknown || merged.length < awaited.length)) continue;
    await run.settlePullRequests({ merged, closed });
    lines.push(
      closed.length > 0
        ? `task ${state.taskKey}: the pull request of run ${summary.meta.runId} was closed without merging; the task stays open`
        : `task ${state.taskKey}: the pull request of run ${summary.meta.runId} merged; the task is closed`,
    );
  }
  return lines;
}
