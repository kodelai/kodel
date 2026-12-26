/** @jsxImportSource preact */
/**
 * "Intervene" (TASK-S8RK, step 7): the last resort when a step's instruction forbids what the person asks. The run's
 * actions open a short form (what the agent is to do outside the step); while the intervention is open, the feed's
 * dock pins "Intervening" with Resume step, which hands the agent its step back. Both go through a check and a
 * confirmation of the node (`POST …/intervene`), as `kodel run intervene` does.
 */
import type { InterventionView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";
import { PLAIN_TEXT } from "./prompt";

type Notify = (text: string, ok: boolean) => void;

/** Minutes since the intervention opened, as the pin says them. */
export function interventionAge(since: number, now: number): string {
  const min = Math.max(0, Math.floor((now - since) / 60_000));
  if (min < 1) return "just now";
  if (min < 60) return `${min} min`;
  const h = Math.floor(min / 60);
  return `${h} h ${min % 60} min`;
}

/** The form behind the run's Intervene: what the agent is to do outside the step, then the node's confirmation. */
export function InterveneFlow(props: {
  project: string;
  runId: string;
  /** The step it is about, when the run has several at work. */
  node?: string;
  stepName: string;
  notify: Notify;
  onClose: () => void;
  onDone: () => void;
}) {
  const api = useClient();
  const [reason, setReason] = useState("");
  const [flow, setFlow] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  const ask = { reason: reason.trim(), ...(props.node === undefined ? {} : { node: props.node }) };
  const send = async () => {
    setBusy(true);
    try {
      const r = await api.interveneRun(
        props.runId,
        flow === undefined ? ask : { ...ask, flow },
        props.project,
      );
      if (r.step === "confirm") {
        setFlow(r.flow);
        return;
      }
      setFlow(undefined);
      const { result } = r;
      props.notify(
        result.status === "refused"
          ? result.reason
          : result.status === "already"
            ? "Already intervening in this step"
            : `Intervening in ${props.stepName}`,
        result.status !== "refused",
      );
      if (result.status !== "refused") props.onDone();
    } catch (e) {
      setFlow(undefined);
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tf-cancel tf-intervene" id="tf-intervene">
      <label class="tf-pin-label" for="tf-intervene-reason">
        What should the agent do outside {props.stepName}?
      </label>
      <textarea
        id="tf-intervene-reason"
        rows={2}
        value={reason}
        placeholder="Spike the cache in tasks.ts and measure it"
        disabled={flow !== undefined}
        {...PLAIN_TEXT}
        onInput={(e) => setReason((e.target as HTMLTextAreaElement).value)}
      />
      {flow === undefined ? null : (
        <p class="tf-small" id="tf-intervene-sure">
          The step's instruction is set aside until you resume it. The engine still checks the step
          when it is handed in.
        </p>
      )}
      <div class="tf-pin-acts">
        <button
          type="button"
          class="ws-btn"
          onClick={() => (flow === undefined ? props.onClose() : setFlow(undefined))}
        >
          {flow === undefined ? "Cancel" : "Back"}
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id="tf-intervene-go"
          disabled={busy || ask.reason === ""}
          title={ask.reason === "" ? "Say what the agent should do" : undefined}
          onClick={() => void send()}
        >
          {flow === undefined ? "Intervene" : "Confirm"}
        </button>
      </div>
    </div>
  );
}

/** The open intervention, pinned above the composer: what was asked, for how long, and Resume step. */
export function InterventionPin(props: {
  project: string;
  runId: string;
  intervention: InterventionView;
  stepName: string;
  canResume: boolean;
  notify: Notify;
  onResumed: () => void;
  /** The clock, for a test or a static render. */
  now?: () => number;
}) {
  const api = useClient();
  const clock = props.now ?? Date.now;
  const [now, setNow] = useState(clock());
  const [flow, setFlow] = useState<number | undefined>();
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const timer = setInterval(() => setNow(clock()), 30_000);
    return () => clearInterval(timer);
  }, [clock]);
  const { intervention: iv } = props;
  const resume = async () => {
    setBusy(true);
    try {
      const r = await api.interveneRun(
        props.runId,
        { end: true, node: iv.node, ...(flow === undefined ? {} : { flow }) },
        props.project,
      );
      if (r.step === "confirm") {
        setFlow(r.flow);
        return;
      }
      setFlow(undefined);
      const { result } = r;
      props.notify(
        result.status === "refused" ? result.reason : `${props.stepName} resumed`,
        result.status !== "refused",
      );
      if (result.status !== "refused") props.onResumed();
    } catch (e) {
      setFlow(undefined);
      props.notify((e as Error).message, false);
    } finally {
      setBusy(false);
    }
  };
  return (
    <div class="tf-pin gate tf-pin-intervene" id="tf-pin-intervene">
      <div class="tf-pin-bar">
        <span class="tf-st">✎</span>
        <span class="tf-pin-name">
          <b>Intervening</b> · {props.stepName} paused · {interventionAge(iv.since, now)}
        </span>
        <span class="tf-pin-acts">
          {!props.canResume ? (
            <span class="tf-note">This device may not resume the step.</span>
          ) : (
            <>
              {flow === undefined ? null : (
                <button type="button" class="ws-btn" onClick={() => setFlow(undefined)}>
                  Cancel
                </button>
              )}
              <button
                type="button"
                class="ws-btn primary"
                id="tf-resume-step"
                disabled={busy}
                onClick={() => void resume()}
              >
                {flow === undefined ? "Resume step" : "Confirm resume"}
              </button>
            </>
          )}
        </span>
      </div>
      <div class="tf-pin-why" id="tf-intervene-ask">
        {iv.reason}
      </div>
    </div>
  );
}
