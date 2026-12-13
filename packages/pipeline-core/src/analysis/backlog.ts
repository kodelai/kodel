/**
 * Which tasks of a project stand in its Backlog (TASK-JVAR): open, no run of them at work, and not in the node's
 * Queue. The board draws the column by this rule, and the analyzer keeps the top of it analyzed.
 */
import type { TaskState } from "../tasks";

export interface BacklogRow {
  key: string;
  state: TaskState;
  /** An agent made or changed it and no person approved it since. */
  waitsForApproval?: boolean;
  /** The dependencies that hold it back. */
  blockedBy?: readonly string[];
}

/** A task nothing holds back: open, approved, its links let go. */
export const readyRow = (row: BacklogRow): boolean =>
  row.state === "todo" && row.waitsForApproval !== true && (row.blockedBy?.length ?? 0) === 0;

/**
 * The rows of the Backlog, in the order given (the tracker's). `working`: the keys of tasks a run works or waits on;
 * `queue`: the node's queue of the project when it says one, else every ready task counts as queued; `autostart`
 * absent: the node starts nothing by itself, so nothing is queued.
 */
export function backlogRows<R extends BacklogRow>(
  rows: readonly R[],
  working: ReadonlySet<string>,
  autostart: { queue?: readonly string[] } | undefined,
): R[] {
  const queued = (row: R) =>
    autostart !== undefined &&
    (autostart.queue === undefined ? readyRow(row) : autostart.queue.includes(row.key));
  return rows.filter((row) => row.state !== "done" && !working.has(row.key) && !queued(row));
}
