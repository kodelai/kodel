/** @jsxImportSource preact */
/** A session an automation started, in the centre: what started it, its result, and what a message there changes. */
import type { AutomationStartDetail } from "@kodel-ai/node-client";
import type { AutomationRef } from "@kodel-ai/pipeline-core/automations";
import { useEffect } from "preact/hooks";
import { OutcomeBadge, StartMark, useAutomationRead } from "./automation-parts";
import {
  automationHash,
  leftWords,
  lineOf,
  markOf,
  pastWords,
  startTime,
  zoneOf,
} from "./automations-model";
import { useClient } from "./context";
import type { NodeData } from "./node-data";

/** The start a session was made by; reading the session is reading its result. */
export function useSessionStart(
  data: NodeData,
  ref: AutomationRef | undefined,
): AutomationStartDetail | undefined {
  const api = useClient();
  const got = useAutomationRead(data, ref === undefined ? "" : `${ref.id}/${ref.start}`, () =>
    ref === undefined ? Promise.resolve(undefined) : api.automationStart(ref.id, ref.start),
  );
  const fresh = got.value?.fresh === true;
  const id = ref?.id;
  const start = ref?.start;
  useEffect(() => {
    if (fresh && id !== undefined && start !== undefined) {
      void api.seenAutomationStart(id, start).catch(() => undefined);
    }
  }, [api, id, start, fresh]);
  return got.value;
}

/** Names the first message for what it is: the person wrote it once, in the automation. */
export const sentByAutomation =
  (start: AutomationStartDetail | undefined) =>
  (text: string): string | undefined =>
    start !== undefined && text.trim() === start.message.trim()
      ? "Sent by the automation"
      : undefined;

/** In the header: the automation, the time of the start and how it ended. */
export function AutomationTag(props: { start: AutomationStartDetail | undefined; data: NodeData }) {
  const { start, data } = props;
  if (start === undefined) return null;
  return (
    <span class="au-tag" id="ws-session-automation">
      <a class="ws-link" href={automationHash(start.automation, start.id)}>
        {start.name}
      </a>
      <span class="ws-faint au-nowrap">
        {pastWords(startTime(start), zoneOf(data.automations?.view, start.automation), data.now)}
      </span>
      <OutcomeBadge start={start} />
    </span>
  );
}

/** Over the message field: the result of the start, once it has one. */
export function AutomationNote(props: { start: AutomationStartDetail | undefined }) {
  const { start } = props;
  if (start === undefined || start.state !== "closed") return null;
  const left = leftWords(start.counts);
  const none = start.outcome === "no_result";
  return (
    <div class="au-fin" id="ws-session-result">
      <div class="au-finline">
        <StartMark mark={markOf(start)} />
        <b>{none ? "The session ended without a result" : lineOf(start)}</b>
      </div>
      {none ? <p>kodel reminded the agent once.</p> : null}
      {left.length > 0 ? (
        <p>
          <a class="ws-link" href={automationHash(start.automation, start.id)}>
            {left.join(" · ")}
          </a>
        </p>
      ) : null}
      <p>
        {start.session_state === "gone"
          ? "The working folder was removed: this session cannot go on."
          : "What you ask here does not change the result of this start."}
      </p>
    </div>
  );
}
