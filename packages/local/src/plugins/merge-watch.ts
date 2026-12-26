/**
 * The task of a run that completed with its pull request still open waits for the merge (F13 of the GitHub e2e): the
 * end of the run leaves it in progress with a `task_note` `awaits_merge` that names the pull requests. The node asks
 * the code host about them now and then, and settles the task once none is open: closed when one merged, back to
 * `todo` when they were all closed without a merge. What came of it is a `task_note` of the run, so it is asked no more.
 */
import type { JournalRecord, OpenPullRequest, RunState } from "@kodel-ai/pipeline-core";
import { endNoted, endTied, openPullRequestsOf } from "../host";

/** What the code host says of a pull request now; `undefined` when it could not be asked. */
export type PullRequestNow = "open" | "merged" | "closed" | undefined;

/** What came of settling a run's pull requests, as the task's tracker answered. */
export interface SettledPullRequests {
  /** `reopened`: every pull request was closed without a merge, and the task is back in `todo`. */
  what: "closed" | "reopened" | "commented" | "hinted";
  note?: string;
}

export interface MergeWatchRun {
  journal(): Promise<JournalRecord[]>;
  /** `undefined` when the tracker did not answer: the next look asks again. */
  settlePullRequests(prs: {
    merged: OpenPullRequest[];
    closed: OpenPullRequest[];
  }): Promise<SettledPullRequests | undefined>;
  /**
   * Whether the task would have waited for the merge had the note of the run's end been written (`on_run.mode: auto`,
   * a status the engine moves): asked before the pull requests are taken from the journal of a run that lost it.
   * Absent: never taken.
   */
  lostEndAwaitsMerge?(): Promise<boolean>;
  /** The run is not watched any more (it ended `MERGE_WATCH_DAYS` ago): its journal says so. */
  stopWatchingPullRequests(prs: OpenPullRequest[], why: string): Promise<void>;
}

/** Reads pull requests for one look: the project's repositories once, one code host per remote, closed at the end. */
export interface PullRequestReader {
  read(pr: OpenPullRequest): Promise<PullRequestNow>;
  close(): Promise<void>;
}

/** What the node keeps between looks, so that a look reads only what may have changed. */
export interface MergeWatchMemory {
  /** Runs that wait for no merge (settled, or none awaited): their journals are not read again. */
  quiet: Set<string>;
  /** When a run's pull requests are asked about next (the back-off of older runs). */
  nextAt: Map<string, number>;
}

export const newMergeWatchMemory = (): MergeWatchMemory => ({
  quiet: new Set(),
  nextAt: new Map(),
});

export interface MergeWatchInput {
  runSummaries(): Promise<{ meta: { runId: string }; state: RunState | undefined }[]>;
  open(runId: string): Promise<MergeWatchRun | undefined>;
  /** Opened at most once a look, and only when a pull request is asked about. */
  reader(): Promise<PullRequestReader>;
  now: () => number;
  /** Kept by the caller between looks; a fresh one reads every completed run. */
  memory?: MergeWatchMemory;
  /**
   * Every pull request of the run was closed without a merge: the node holds its task before it gives it back to the
   * Backlog (F25 of the GitHub e2e), so Autostart never finds it open and free. A failure leaves the run unsettled,
   * and the next look tries both again.
   */
  hold?: (key: string, runId: string) => Promise<void>;
}

/** How often the node looks at the pull requests of a project's completed runs. */
export const MERGE_WATCH_MS = 60_000;

/** A run that completed longer ago is not asked about any more: its task is left as it is, and its journal says so. */
export const MERGE_WATCH_DAYS = 30;

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** How long after a look a run's pull requests are asked about again: every minute at first, then less often. */
export function mergeWatchBackOff(endedAgoMs: number): number {
  if (endedAgoMs < HOUR) return MINUTE;
  if (endedAgoMs < 24 * HOUR) return 5 * MINUTE;
  return 30 * MINUTE;
}

/**
 * A completed run with no `awaits_merge` this long after its end will not get one (the end of a run writes it right
 * after the run's status): its journal is not read again.
 */
const QUIET_AFTER_MS = 10 * MINUTE;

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

/**
 * How long after its end a run tied to a task may go without the note of that end before the watch takes its pull
 * requests from the journal itself (F29): the note is written seconds after the end, unless the process was gone first.
 */
export const END_NOTE_GRACE_MS = 2 * MINUTE;

/** The pull requests a completed run's task waits for: those of its last `task_link`, when that is `awaits_merge`. */
export function awaitedPullRequests(journal: readonly JournalRecord[]): OpenPullRequest[] {
  const last = [...journal].reverse().find((r) => r.event === "task_link");
  return last?.what === "awaits_merge" ? prsOf(last.prs) : [];
}

/**
 * A run tied to its task (a `task_link` before its end) whose end has no `task_link` after it lost that note (F29: the
 * process that ended it left while the tracker was told): the pull requests the journal says were open when it ended,
 * the ones the note would have named. They were journaled before the run's end, so they are not lost with the note.
 */
export function lostEndPullRequests(journal: readonly JournalRecord[]): OpenPullRequest[] {
  if (!endTied(journal) || endNoted(journal)) return [];
  const end = journal.findLastIndex((r) => r.event === "run_finished");
  return journal[end]?.status === "completed" ? openPullRequestsOf(journal.slice(0, end)) : [];
}

const lineOf = (key: string, runId: string, merged: boolean, out: SettledPullRequests): string => {
  if (out.what === "reopened") {
    return `task ${key}: the pull requests of run ${runId} were closed without merging; the task is open again`;
  }
  if (out.what === "closed")
    return `task ${key}: the pull request of run ${runId} merged; the task is closed`;
  return merged
    ? `task ${key}: the pull request of run ${runId} merged; the task is left to the person`
    : `task ${key}: the pull requests of run ${runId} were closed without merging; the task is left to the person`;
};

/**
 * One look: every completed run whose task waits for a merge is asked about, when its back-off allows. A run is
 * settled only when none of its pull requests is open or unknown, so a second one that merges later, or a closed one
 * reopened, is still watched. Returns a line for each task settled or no longer watched.
 */
export async function settleMergedRuns(input: MergeWatchInput): Promise<string[]> {
  const memory = input.memory ?? newMergeWatchMemory();
  const lines: string[] = [];
  const now = input.now();
  const since = now - MERGE_WATCH_DAYS * 86_400_000;
  let reader: PullRequestReader | undefined;
  try {
    for (const summary of await input.runSummaries()) {
      const runId = summary.meta.runId;
      const state = summary.state;
      if (state?.status !== "completed" || state.taskKey === undefined) continue;
      if (memory.quiet.has(runId)) continue;
      if ((memory.nextAt.get(runId) ?? 0) > now) continue;
      const ended = state.finishedAt ?? state.startedAt;
      const run = await input.open(runId);
      if (run === undefined) continue;
      const journal = await run.journal();
      let awaited = awaitedPullRequests(journal);
      if (awaited.length === 0 && now - ended >= END_NOTE_GRACE_MS) {
        const lost = lostEndPullRequests(journal);
        if (lost.length > 0 && (await run.lostEndAwaitsMerge?.().catch(() => false)) === true) {
          awaited = lost;
        }
      }
      if (awaited.length === 0) {
        if (now - ended >= QUIET_AFTER_MS) memory.quiet.add(runId);
        continue;
      }
      if (ended < since) {
        await run.stopWatchingPullRequests(
          awaited,
          `the run completed more than ${MERGE_WATCH_DAYS} days ago`,
        );
        memory.quiet.add(runId);
        lines.push(
          `task ${state.taskKey}: stopped watching the pull requests of run ${runId} after ${MERGE_WATCH_DAYS} days; the task is left as it is`,
        );
        continue;
      }
      memory.nextAt.set(runId, now + mergeWatchBackOff(now - ended));
      reader ??= await input.reader();
      const merged: OpenPullRequest[] = [];
      const closed: OpenPullRequest[] = [];
      let pending = false;
      for (const pr of awaited) {
        const got = await reader.read(pr).catch(() => undefined);
        if (got === "merged") merged.push(pr);
        else if (got === "closed") closed.push(pr);
        else pending = true;
      }
      if (pending) continue;
      if (merged.length === 0 && input.hold !== undefined) {
        const key = state.taskKey;
        const failed = await input.hold(key, runId).then(
          () => undefined,
          (error: unknown) => (error instanceof Error ? error.message : String(error)),
        );
        if (failed !== undefined) {
          lines.push(
            `task ${key}: the pull requests of run ${runId} were closed without merging, but the task could not be held (${failed}); tried again later`,
          );
          continue;
        }
      }
      const out = await run.settlePullRequests({ merged, closed });
      if (out === undefined) continue;
      memory.quiet.add(runId);
      memory.nextAt.delete(runId);
      lines.push(lineOf(state.taskKey, runId, merged.length > 0, out));
    }
  } finally {
    await reader?.close().catch(() => undefined);
  }
  return lines;
}
