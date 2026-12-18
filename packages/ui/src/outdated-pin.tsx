/** @jsxImportSource preact */
/**
 * What became outdated at a gate (TASK-S8RK, step 2): pinned above the gate in the feed's dock once the agent's turn
 * ended, when checks ran on files that changed since (an edit the person asked for, say). Dismiss hides it until the
 * list grows; Approve asks for a reason all the same. Re-run comes with the re-run of checks at a gate (step 3).
 * The list is plain lines for now; it becomes the check card (`CheckCard`) once that lands.
 */
import type { GateDetail, OutdatedResult } from "@kodel-ai/node-client";
import { useState } from "preact/hooks";
import { OverrideFlow } from "./override-flow";

/** The most checks the pin names; the rest are counted. */
const SHOWN = 6;

/** The pin's key: a gate's attempt and what is outdated at it. Dismissed for one key, it shows again for another. */
export function outdatedKeyOf(detail: GateDetail | undefined): string | undefined {
  if (detail?.kind !== "gate" || (detail.outdated?.length ?? 0) === 0) return undefined;
  const list = (detail.outdated ?? []).map(
    (r) => `${r.node}|${r.check_id ?? (r.index === undefined ? "work" : `#${r.index}`)}`,
  );
  return `${detail.node}#${detail.attempt}|${list.join(",")}`;
}

/** A check as the pin names it: its id, or its kind and place; a command step by its slug. */
export function outdatedName(r: OutdatedResult): string {
  if (r.index === undefined) return r.node;
  return r.check_id ?? `${r.kind ?? "check"} #${r.index + 1}`;
}

export function OutdatedChecksPin(props: {
  detail: GateDetail;
  onDismiss: () => void;
  /** The person may override a check (TASK-S8RK, step 4): each outdated check gets Override…. */
  override?: {
    project: string;
    runId: string;
    notify: (text: string, ok: boolean) => void;
    onDone: () => void;
  };
}) {
  const [overriding, setOverriding] = useState<string | undefined>();
  const list = props.detail.outdated ?? [];
  const n = list.length;
  const shown = list.slice(0, SHOWN);
  const attachments = list.some((r) => r.bound === "attachment");
  const files = list.some((r) => r.bound === "tree");
  const what =
    files && attachments ? "Files and attachments" : attachments ? "An attachment" : "Files";
  return (
    <div class="tf-pin" id="tf-pin-outdated-checks">
      <div class="tf-pin-top">
        <span class="tf-st waiting">!</span>
        <b>
          {n} {n === 1 ? "check" : "checks"} outdated
        </b>
      </div>
      <div class="tf-pin-why">{what} changed since they ran.</div>
      <ul class="tf-pin-why tf-pin-q" id="tf-outdated-list">
        {shown.map((r) => (
          <li key={`${r.node}|${r.check_id ?? r.index ?? "work"}`}>
            {outdatedName(r)}
            {r.index === undefined || outdatedName(r) === r.node ? null : (
              <span class="ws-faint"> · {r.node}</span>
            )}
            {props.override !== undefined &&
            r.check_id !== undefined &&
            overriding === undefined ? (
              <button
                type="button"
                class="ws-btn tf-outdated-act"
                data-override={r.check_id}
                onClick={() => setOverriding(r.check_id)}
              >
                Override…
              </button>
            ) : null}
          </li>
        ))}
        {n > shown.length ? <li>and {n - shown.length} more</li> : null}
      </ul>
      {props.detail.uncommitted ? (
        <div class="tf-pin-why" id="tf-outdated-uncommitted">
          Not in the approved commit: the changes are not committed.
        </div>
      ) : null}
      {props.detail.branchesWrote ? (
        <div class="tf-pin-why" id="tf-outdated-branches">
          Other branches were at work during the edit.
        </div>
      ) : null}
      {overriding !== undefined && props.override !== undefined ? (
        <OverrideFlow
          project={props.override.project}
          runId={props.override.runId}
          ask={{ check: overriding }}
          notify={props.override.notify}
          onCancel={() => setOverriding(undefined)}
          onDone={() => {
            setOverriding(undefined);
            props.override?.onDone();
          }}
        />
      ) : (
        <div class="tf-pin-acts">
          <button type="button" class="ws-btn" id="tf-outdated-dismiss" onClick={props.onDismiss}>
            Dismiss
          </button>
        </div>
      )}
    </div>
  );
}
