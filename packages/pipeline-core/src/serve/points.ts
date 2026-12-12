/**
 * The two points of the host's queue that later work plugs into (phase 1 of the host/executor split). Only the points
 * are here, each with the one behaviour the node has today; no other policy and no other source exist yet.
 *
 * - The admission point says whether a piece of work may enter the queue at all. Today a task enters when a person
 *   approved it, or when the rule that takes it says `approval: any`; later a policy of the host may stand here.
 * - The work-source point says where the queue's candidates come from. Today they are the tasks of the project's
 *   tracker; later a schedule or an event may be another source of the same queue.
 */
import type { PriorityPlaces } from "../schedule/rank";
import type { ServeApproval, ServeStartRule, ServeTaskView } from "./plan";

/** Whether a task may enter the queue, under the approval setting of the rule that takes it. */
export interface AdmissionPoint {
  readonly name: string;
  admits(task: Pick<ServeTaskView, "needs_approval">, approval: ServeApproval | undefined): boolean;
}

/**
 * Today's admission: a task an agent made or changed waits for a person's `kodel task approve`, unless the rule says
 * `approval: any`. Without a rule's setting, approval is required (fail closed).
 */
export const personApproval: AdmissionPoint = {
  name: "person_approval",
  admits: (task, approval) => task.needs_approval !== true || approval === "any",
};

/** What a work source gives one cycle: the candidates, whether the list is whole, and what orders them. */
export interface WorkBatch {
  list: ServeTaskView[];
  complete: boolean;
  /** Sources whose read had a problem: none of their tasks starts in this cycle, the others' do. */
  incomplete_sources?: string[];
  /** Most urgent first. With several sources a name may stand twice, once for each source's place. */
  priorities: string[];
  /** Where each source's priorities stand in `priorities`, when several sources have them. */
  priority_places?: PriorityPlaces;
  /** Every open item, read without the rules' filter, when an item has links: the order counts them all. */
  graph?: ServeTaskView[];
}

/** Where the candidates of the queue come from. */
export interface WorkSource {
  /** `tasks`: the project's tracker; the only source today. */
  readonly kind: "tasks";
  /** The candidates the rules may take, or why they cannot be read (then nothing starts in that cycle). */
  read(
    rules: readonly ServeStartRule[],
  ): Promise<({ ok: true } & WorkBatch) | { ok: false; reason: string }>;
}
