/** @jsxImportSource preact */
/**
 * Overriding a check (TASK-S8RK, step 4): the confirmation the pause's pin and the gate's outdated pin open. It asks the
 * node what the override would do (the check of the pause, or the one named), then takes the person's reason, which
 * is kept with the run; nothing is written before Override. Also the list of a run's overrides a final gate shows.
 */
import type { GateOverride, RunOverrideCheckView } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useCheckTitle } from "./check-titles";
import { useClient } from "./context";

type Checked = Extract<RunOverrideCheckView, { ok: true }>;

export function OverrideFlow(props: {
  project: string;
  runId: string;
  /** The pause whose failed check it is, or the check by its id. */
  ask: { pause: string } | { check: string };
  notify: (text: string, ok: boolean) => void;
  onDone: () => void;
  onCancel: () => void;
}) {
  const api = useClient();
  const title = useCheckTitle();
  const [checked, setChecked] = useState<Checked | undefined>();
  const [refused, setRefused] = useState<string | undefined>();
  const [reason, setReason] = useState("");
  const [error, setError] = useState<string | undefined>();
  const [busy, setBusy] = useState(true);
  const askKey = "pause" in props.ask ? `p:${props.ask.pause}` : `c:${props.ask.check}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: asked again only for another pause or check
  useEffect(() => {
    let live = true;
    setBusy(true);
    api
      .overrideCheck(props.runId, props.ask, props.project)
      .then((found) => {
        if (!live) return;
        if (found.ok) setChecked(found);
        else setRefused(found.reason);
      })
      .catch((e: unknown) => live && setRefused((e as Error).message))
      .finally(() => live && setBusy(false));
    return () => {
      live = false;
    };
  }, [askKey]);
  const override = async () => {
    if (checked === undefined) return;
    setBusy(true);
    try {
      const result = await api.override(props.runId, checked.flow, reason.trim(), props.project);
      if (result.status === "refused") {
        setError(result.reason);
        return;
      }
      props.notify(`Overrode ${title(checked.check, checked.check)}`, true);
      props.onDone();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  if (refused !== undefined) {
    return (
      <div class="tf-override" id="tf-override-refused">
        <div class="tf-pin-why tf-bad">Can't override: {refused}</div>
        {"pause" in props.ask ? (
          <div class="tf-pin-why">
            To override a failing check before its limits run out, stop the run after its step
            first.
          </div>
        ) : null}
        <div class="tf-pin-acts">
          <button type="button" class="ws-btn" onClick={props.onCancel}>
            Close
          </button>
        </div>
      </div>
    );
  }
  if (checked === undefined) {
    return (
      <div class="tf-override" id="tf-override-confirm">
        <div class="tf-pin-why">Checking…</div>
      </div>
    );
  }
  return (
    <div class="tf-override" id="tf-override-confirm">
      <div class="tf-pin-top">
        <b>
          Override <code title={checked.check}>{title(checked.check, checked.check)}</code>?
        </b>
      </div>
      <label class="tf-pin-label" for="tf-override-reason">
        Reason (saved to history)
      </label>
      <textarea
        id="tf-override-reason"
        class="tf-pin-text"
        rows={2}
        value={reason}
        placeholder="Flaky on CI; tracked in KOD-60"
        onInput={(e) => {
          setReason((e.target as HTMLTextAreaElement).value);
          setError(undefined);
        }}
      />
      <div class="tf-pin-why">
        {checked.at === "pause"
          ? "The step continues as if this check passed. Shown at final approval."
          : "No longer counted as outdated at approval. Shown at final approval."}
      </div>
      {error ? (
        <div class="tf-pin-why tf-bad" id="tf-override-error">
          {error}
        </div>
      ) : null}
      <div class="tf-pin-acts">
        <button type="button" class="ws-btn" disabled={busy} onClick={props.onCancel}>
          Cancel
        </button>
        <button
          type="button"
          class="ws-btn primary"
          id="tf-override-go"
          disabled={busy || reason.trim() === ""}
          title={reason.trim() === "" ? "Say why the check is overridden" : undefined}
          onClick={() => void override()}
        >
          Override
        </button>
      </div>
    </div>
  );
}

/** The checks a person overrode in the run, as a final gate lists them ("Overrides · N"). */
export function OverridesBlock(props: { overrides: GateOverride[] | undefined }) {
  const list = props.overrides ?? [];
  const title = useCheckTitle();
  if (list.length === 0) return null;
  return (
    <div class="tf-overrides" id="tf-gate-overrides" data-count={list.length}>
      <div class="tf-rh">
        Overrides<span class="ws-faint"> · {list.length}</span>
      </div>
      <ul>
        {list.map((o) => (
          <li key={`${o.check_id}|${o.ts}`}>
            <span class="tf-badge waived">Overridden</span>{" "}
            <b title={o.check_id}>{title(o.check_id, o.check_id)}</b>
            {o.attempt === undefined ? "" : `, attempt ${o.attempt}`} — “{o.reason}”
            <span class="ws-faint">
              {" "}
              · at the {o.at},{" "}
              {new Date(o.ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}
