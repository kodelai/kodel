/**
 * The tie between a run and a task: a run started for a task is attached to it and moves it to
 * `progress`; when the run ends the task moves on. Pure rules and the glue to the `TaskService`; the
 * host (which knows when a run starts and ends) calls it. Moving a task is not a trust decision, so
 * the engine may do it by itself; a person picks how much it does with `tasks.on_run.mode`, and the `transition` of
 * the task's source says whether the engine moves its status at all (only with `agent`; otherwise it only notes the
 * run on the task and the task stays open for the person).
 */
import { KodelError } from "./errors";
import { redactText } from "./redact";
import type { RunStatus } from "./run";
import { DEFAULT_TASK_ON_RUN, TASK_ON_RUN_MODES, type TaskOnRunMode } from "./run-task-modes";
import { policyAllows, type TaskService } from "./task-service";
import type { Task, TaskSourcePolicy } from "./tasks";

export { DEFAULT_TASK_ON_RUN, TASK_ON_RUN_MODES, type TaskOnRunMode };

export type RunEnd = Extract<RunStatus, "completed" | "failed" | "canceled">;
export const isRunEnd = (status: RunStatus): status is RunEnd =>
  status === "completed" || status === "failed" || status === "canceled";

/**
 * A pull request a run left open (its code-host step closed with the pull request not merged yet): the task of a run
 * that completed waits for it to merge instead of closing (F13 of the GitHub e2e).
 */
export interface OpenPullRequest {
  host: string;
  /** `owner/name`. */
  repo: string;
  number: number;
  url: string;
}

/**
 * What the engine does to the task when its run ends. `reopen`: a canceled run gives the task back to the Backlog (a
 * `todo` status), so the board shows it ready to start again, not "in progress" with nothing at work (F10 of the GitHub
 * e2e).
 */
export type EndAction = "close" | "hint" | "comment" | "reopen" | "none";

export function endAction(mode: TaskOnRunMode, status: RunEnd): EndAction {
  if (mode === "disabled") return "none";
  if (status === "canceled") return "reopen";
  if (status !== "completed") return "comment";
  return mode === "auto" ? "close" : "hint";
}

export interface PreparedTask {
  /** The key as the tracker resolved it; absent when the tracker could not be asked. */
  key?: string;
  /** The task was `done` and the person allowed starting again. */
  restarting: boolean;
  warning?: string;
  /** The task's labels and type, which choose the template of a new workspace (TASK-WS). */
  labels?: string[];
  type?: string;
  /** The task's title as the tracker has it: the words the run is shown with (F22). */
  title?: string;
}

/** What the host needs from the tie; `createRunTaskLink` builds it on a `TaskService`. */
export interface RunTaskLink {
  readonly mode: TaskOnRunMode;
  /**
   * Before anything is made for the run: look at the task. Throws `TASK_NOT_FOUND`, and
   * `TASK_ALREADY_DONE` for a task in state `done` unless `restart` is set. A tracker that does not
   * answer is a warning, not an error: the run starts without the tie.
   */
  prepare(typed: string, restart: boolean): Promise<PreparedTask>;
  /** The run exists: attach it and move the task to `progress`. Never throws. */
  begin(key: string, runId: string, restarting: boolean): Promise<{ note?: string; failed?: true }>;
  /**
   * A run made without a task is tied to one afterwards (TS5): the key as the tracker resolves it. Throws
   * `TASK_NOT_FOUND`, `INVALID_TASK`, or why the tracker could not be asked: nothing is linked to a key
   * nobody could look up.
   */
  resolve(typed: string): Promise<string>;
  /**
   * The run is now tied to the task: attach it (`add_run`) and say so in a comment. A run that still goes moves
   * the task to `progress`, as a run started for it would (not with mode `disabled`); a finished run moves
   * nothing, its end was before the link. Never throws.
   */
  attach(key: string, runId: string, live: boolean): Promise<{ note?: string; failed?: true }>;
  /**
   * Who may move the status of the task with this key (its source's `transition`); `agent` when the tracker cannot
   * be asked. Absent in a link that does not know the sources (a fake).
   */
  transitionOf?(key: string): Promise<TaskSourcePolicy>;
  /** The sources whose tasks the engine does not move (their `transition` is not `agent`). */
  readonly manualSources?: readonly string[];
  /**
   * The run ended. Never throws. `hinted`: the task is left open for the person (`tasks.on_run.mode: ask`, or a
   * source whose status the engine does not move), with the run noted on it in the second case.
   */
  end(
    key: string,
    runId: string,
    status: RunEnd,
    open?: readonly OpenPullRequest[],
  ): Promise<{
    what: "closed" | "commented" | "hinted" | "awaits_merge" | "failed";
    note?: string;
  }>;
  /**
   * The pull requests a completed run left open (`awaits_merge` before) are settled, none of them open any more: one
   * `merged` closes the task when `tasks.on_run.mode` would have closed it at the end of the run (`hinted` otherwise);
   * all `closed` without a merge give it back to the Backlog (`reopened`, a `todo` status), as a canceled run does.
   * Never throws.
   */
  settled?(
    key: string,
    runId: string,
    prs: { merged: readonly OpenPullRequest[]; closed: readonly OpenPullRequest[] },
  ): Promise<{ what: "closed" | "reopened" | "commented" | "hinted" | "failed"; note?: string }>;
}

const prWords = (prs: readonly OpenPullRequest[]): string => prs.map((pr) => pr.url).join(", ");

const reason = (error: unknown): string =>
  redactText(error instanceof Error ? error.message : String(error));

export function createRunTaskLink(service: TaskService, mode: TaskOnRunMode): RunTaskLink {
  const supported = service.capabilities.runs !== "none";
  return {
    mode,
    manualSources: service.sources
      .filter((source) => !policyAllows(source.transition, "agent"))
      .map((source) => source.name),
    async transitionOf(key) {
      try {
        const task = await service.taskForRun(key);
        return service.sources.find((source) => source.name === task.source)?.transition ?? "agent";
      } catch {
        return "agent";
      }
    },
    async prepare(typed, restart) {
      let task: Task;
      try {
        task = await service.taskForRun(typed);
      } catch (error) {
        if (
          error instanceof KodelError &&
          (error.code === "TASK_NOT_FOUND" || error.code === "INVALID_TASK")
        ) {
          throw error;
        }
        return { restarting: false, warning: `the task was not looked up: ${reason(error)}` };
      }
      if (task.state === "done" && !restart) {
        const runs = task.runs.length > 0 ? `; runs: ${task.runs.join(", ")}` : "";
        throw new KodelError(
          "TASK_ALREADY_DONE",
          `task ${task.key} is already done (status "${task.status}"${runs}). Do not start again on your own: ask the person, and only if they want it, call pipeline_start again with restart_task: true`,
          undefined,
          { task: task.key, status: task.status, runs: task.runs },
        );
      }
      return {
        key: task.key,
        restarting: task.state === "done",
        ...(task.labels === undefined ? {} : { labels: [...task.labels] }),
        ...(task.type === undefined ? {} : { type: task.type }),
        ...(task.title === "" ? {} : { title: task.title }),
      };
    },
    async begin(key, runId, restarting) {
      try {
        const task = await service.taskForRun(key);
        await service.advanceForRun(task, "progress", {
          comment: restarting ? `restarted by run ${runId}` : `started by run ${runId}`,
          ...(supported ? { add_run: runId } : {}),
        });
        return {};
      } catch (error) {
        return { note: `the task was not updated: ${reason(error)}`, failed: true };
      }
    },
    async resolve(typed) {
      return (await service.taskForRun(typed)).key;
    },
    async attach(key, runId, live) {
      try {
        const task = await service.taskForRun(key);
        await service.advanceForRun(task, live && mode !== "disabled" ? "progress" : undefined, {
          comment: `run ${runId} was linked to this task`,
          ...(supported ? { add_run: runId } : {}),
        });
        return {};
      } catch (error) {
        return { note: `the task was not updated: ${reason(error)}`, failed: true };
      }
    },
    async end(key, runId, status, open = []) {
      const action = endAction(mode, status);
      if (action === "none") return { what: "commented" };
      if (action === "hint") return { what: "hinted" };
      try {
        const task = await service.taskForRun(key);
        // The work is not in the base yet: the task stays in progress until its pull request merges.
        if (action === "close" && open.length > 0 && (await service.engineMoves(task))) {
          const words = prWords(open);
          await service.advanceForRun(task, undefined, {
            comment: `run ${runId} completed; its pull request is open (${words}): the task closes when it merges`,
          });
          return { what: "awaits_merge", note: `pull request open: ${words}` };
        }
        if (action === "close" && !(await service.engineMoves(task))) {
          await service.advanceForRun(task, undefined, { comment: `run ${runId} completed` });
          return {
            what: "hinted",
            note: `its task source "${task.source ?? "?"}" lets only the person move its status`,
          };
        }
        if (action === "close") {
          await service.advanceForRun(task, "done", { comment: `done: run ${runId} completed` });
          return { what: "closed" };
        }
        if (action === "reopen" && task.state === "progress" && (await service.engineMoves(task))) {
          await service.advanceForRun(task, "todo", {
            comment: `run ${runId} canceled: the task is open again`,
          });
          return { what: "commented", note: "the task is open again" };
        }
        await service.advanceForRun(task, undefined, { comment: `run ${runId} ${status}` });
        return { what: "commented" };
      } catch (error) {
        return { what: "failed", note: reason(error) };
      }
    },
    async settled(key, runId, prs) {
      // `disabled` leaves the task alone, as at the end of the run.
      if (mode === "disabled") return { what: "commented" };
      try {
        const task = await service.taskForRun(key);
        const moves = await service.engineMoves(task);
        const manual = `its task source "${task.source ?? "?"}" lets only the person move its status`;
        if (prs.merged.length === 0) {
          const words = prWords(prs.closed);
          if (task.state === "progress" && moves) {
            await service.advanceForRun(task, "todo", {
              comment: `the pull requests of run ${runId} were closed without merging (${words}): the task is open again`,
            });
            return { what: "reopened", note: `pull request closed without merging: ${words}` };
          }
          await service.advanceForRun(task, undefined, {
            comment: `the pull requests of run ${runId} were closed without merging (${words})`,
          });
          return {
            what: "hinted",
            note: `pull request closed without merging: ${words}${moves ? "" : `; ${manual}`}`,
          };
        }
        if (task.state === "done") return { what: "closed", note: "the task was already closed" };
        const words = prWords(prs.merged);
        const unmerged =
          prs.closed.length > 0 ? `; closed without merging: ${prWords(prs.closed)}` : "";
        if (endAction(mode, "completed") !== "close" || !moves) {
          await service.advanceForRun(task, undefined, {
            comment: `pull request merged (${words}${unmerged}), run ${runId}`,
          });
          return {
            what: "hinted",
            note: moves ? `tasks.on_run.mode is ${mode}: the person closes the task` : manual,
          };
        }
        await service.advanceForRun(task, "done", {
          comment: `done: pull request merged (${words}${unmerged}), run ${runId}`,
        });
        return { what: "closed", note: `pull request merged: ${words}` };
      } catch (error) {
        return { what: "failed", note: reason(error) };
      }
    },
  };
}
