/** The ids of an automation and of its starts. Apart from the records, so that a session's record can name one. */
import { z } from "zod/v3";

export const AUTOMATION_ID = /^a-[0-9a-z]{8}$/;
/** `s-` a planned start (its time and trigger), `m-` one a person asked for. */
export const START_ID = /^(?:s-[0-9a-z]{8,10}-[0-9a-z]{4}|m-[0-9a-z]{8,10}-[0-9a-z]{4})$/;

/** Which start of which automation. */
export const automationRefSchema = z
  .object({ id: z.string().regex(AUTOMATION_ID), start: z.string().regex(START_ID) })
  .strict();
export type AutomationRef = z.infer<typeof automationRefSchema>;

/** `<automation>/<start>`, as an argv carries it. */
export function parseAutomationRef(text: string): AutomationRef | undefined {
  const [id, start, ...rest] = text.split("/");
  const read = automationRefSchema.safeParse({ id, start });
  return rest.length === 0 && read.success ? read.data : undefined;
}
export const automationRefText = (ref: AutomationRef): string => `${ref.id}/${ref.start}`;

/** A proposal of a manager about an automation (`proposal.ts`). */
export const AUTOMATION_PROPOSAL_ID = /^aup_[0-9a-f]{12}$/;
export const AUTOMATION_PROPOSAL_KINDS = [
  "create",
  "change",
  "delete",
  "enable",
  "disable",
] as const;
export type AutomationProposalKind = (typeof AUTOMATION_PROPOSAL_KINDS)[number];
