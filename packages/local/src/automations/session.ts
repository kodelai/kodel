/** Whether the process that asks serves the session of a start: what the tools of that start are given to. */
import { join } from "node:path";
import type { AutomationRef } from "@kodel-ai/pipeline-core/automations";
import { findOwnManagerSession, holderAlive } from "../manager-holder";
import type { SessionPlace } from "../session-paths";
import { readAgent, readSession } from "../session-records";

export type OwnStart =
  | { ok: true; session: string; cwd?: string; alive(): boolean }
  | { ok: false; reason: string };

/**
 * The session whose holder is above this process, when its record names this very start. The flag of the command alone
 * is not enough: anyone can type one, and only the node writes the record.
 */
export function ownStart(place: SessionPlace, ref: AutomationRef): OwnStart {
  const own = findOwnManagerSession(place);
  if (!own.ok) return { ok: false, reason: own.reason };
  const { id, holder } = own.session;
  const agent = readAgent(join(place.dir, id));
  if (typeof agent === "string") return { ok: false, reason: `the record of ${id} is ${agent}` };
  if (agent.automation?.id !== ref.id || agent.automation.start !== ref.start) {
    return { ok: false, reason: `session ${id} does not work this start of the automation` };
  }
  const session = readSession(join(place.dir, id));
  const cwd = typeof session === "string" ? undefined : session.spec.cwd;
  return {
    ok: true,
    session: id,
    ...(cwd === undefined ? {} : { cwd }),
    alive: () => holderAlive(holder),
  };
}
