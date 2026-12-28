/** What the summary says of a run beyond its outcome: what it left, and how an agent's session ended. Words only. */
import type { AgentEnd, RunResult } from "@kodel-ai/node-client/telemetry";
import type { SessionEvent, SessionStatus } from "@kodel-ai/pipeline-core";
import { journaledPullRequests } from "@kodel-ai/pipeline-core/plugins";
import { limitInFeed } from "@kodel-ai/pipeline-core/serve";
import type { JournalLine } from "./summary";

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const some = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

/** What a completed run left, by the furthest its journal says it got, records after its end included. */
export function runResult(
  journal: readonly JournalLine[],
  kinds: ReadonlyMap<string, string>,
): RunResult {
  const plugins = new Set(
    journal.flatMap((r) =>
      r.event === "plugin_call" && typeof r.plugin === "string" ? [r.plugin] : [],
    ),
  );
  const cards = [...plugins].flatMap((plugin) => journaledPullRequests(journal, plugin));
  const merged =
    cards.some((c) => c.state === "merged") ||
    journal.some(
      (r) =>
        (r.event === "node_finished" &&
          kinds.get(String(r.node)) === "merge" &&
          r.outcome === "passed") ||
        // The node watches the pull requests of a task's run after its end and names the ones that merged.
        (r.event === "task_link" && r.what === "closed" && some(r.prs)),
    );
  if (merged) return "merged";
  const opened = journal.some(
    (r) =>
      r.event === "command_finished" &&
      isObject(r.result) &&
      (typeof r.result.number === "number" || some(r.result.prs)),
  );
  if (opened || cards.length > 0) return "pull_request";
  const end = journal.findLast((r) => r.event === "run_finished");
  const repos = isObject(end?.repos) ? Object.values(end.repos) : [];
  if (some(end?.commits) || repos.some((repo) => isObject(repo) && some(repo.commits)))
    return "committed";
  const changes = journal.findLast((r) => r.event === "changes_recorded")?.changes;
  if (!isObject(changes) || typeof changes.bytes !== "number") return "unknown";
  return changes.bytes > 0 ? "uncommitted" : "no_changes";
}

/** What the engines say when they refuse the sign-in an agent was started with. */
const SIGNED_OUT =
  /please run \/login|not logged in|invalid api key|authentication_error|oauth token has expired|failed to authenticate|401 unauthorized/i;

/**
 * Whether the last turn of an agent ended on its sign-in, read by the kind of each event as a limit is: an `error`, or
 * the whole short message of a turn the engine closed as an error. What an agent printed is never read.
 */
function signedOut(events: readonly SessionEvent[]): boolean {
  const turn = events.slice(
    Math.max(
      0,
      events.findLastIndex((e) => e.type === "turn.started"),
    ),
  );
  if (turn.some((e) => e.type === "error" && SIGNED_OUT.test(e.message))) return true;
  const closed = turn.findLast((e) => e.type === "turn.completed");
  const said = turn.findLast((e) => e.type === "message.completed");
  return (
    closed?.type === "turn.completed" &&
    closed.status === "error" &&
    said?.type === "message.completed" &&
    said.text.length <= 300 &&
    SIGNED_OUT.test(said.text)
  );
}

/** How a session that is over ended; `events` is its feed, empty for one that keeps none. */
export function agentEnd(status: SessionStatus, events: readonly SessionEvent[]): AgentEnd {
  if (status.stoppedBy === "person") return "stopped";
  if (status.stoppedBy === "finish") return "done";
  if (limitInFeed(events, status.since ?? 0) !== undefined) return "limit";
  if (signedOut(events)) return "signed_out";
  if (status.state === "lost") return "lost";
  return status.state === "exited" && (status.exitCode ?? 0) === 0 ? "done" : "failed";
}
