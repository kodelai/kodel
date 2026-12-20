/**
 * What the engine does with a run's task (`tasks.on_run` of the project config). Apart from `run-task.ts`, which needs
 * the whole service: the settings' catalog reads these, and a client of the catalog does not load the engine.
 *
 * `auto`: attach at the start, `progress` at the start, `done` when the run completes.
 * `ask`: the same at the start; at the end the agent is told to ask the person and does it with
 * `task_update`. `disabled`: the engine does nothing and `pipeline_start` has no `task_key`.
 */
export const TASK_ON_RUN_MODES = ["auto", "ask", "disabled"] as const;
export type TaskOnRunMode = (typeof TASK_ON_RUN_MODES)[number];
export const DEFAULT_TASK_ON_RUN: TaskOnRunMode = "auto";
