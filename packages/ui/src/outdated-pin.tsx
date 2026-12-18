/** @jsxImportSource preact */
/**
 * What became outdated at a gate (TASK-S8RK, steps 2–3): pinned above the gate in the feed's dock once the agent's turn
 * ended, when checks ran on files that changed since (an edit the person asked for, say). The person ticks what to
 * run again (the quick ones are ticked) and follows the re-run in the same pin; Dismiss hides it until the list
 * changes, and Approve asks for a reason all the same. A check that cannot run again (a review the step's agent wrote)
 * is listed without a box: it is overridden or sent back. The list is plain lines for now; it becomes the check card
 * (`CheckCard`) once that lands.
 */
import type { GateDetail, GateRerunItem, OutdatedResult } from "@kodel-ai/node-client";
import { useEffect, useState } from "preact/hooks";
import { useCheckTitle } from "./check-titles";
import { OverrideFlow } from "./override-flow";

/** The most checks the pin names; the rest are counted. */
const SHOWN = 8;
/** A check that took less than this is ticked to run again by default; a longer one is the person's call. */
export const QUICK_MS = 2 * 60_000;

/** The pin's key: a gate's attempt and what is outdated at it. Dismissed for one key, it shows again for another. */
export function outdatedKeyOf(detail: GateDetail | undefined): string | undefined {
  if (detail?.kind !== "gate" || (detail.outdated?.length ?? 0) === 0) return undefined;
  const list = (detail.outdated ?? []).map((r) => `${itemKey(r)}${r.failed === true ? "!" : ""}`);
  return `${detail.node}#${detail.attempt}|${list.join(",")}`;
}

/** One result, the same for an outdated one and for an item of a re-run. */
export function itemKey(r: { node: string; check_id?: string; index?: number }): string {
  return `${r.node}|${r.check_id ?? (r.index === undefined ? "work" : `#${r.index}`)}`;
}

/** A check as the pin names it: its id, or its kind and place; a command step by its slug. */
export function outdatedName(r: {
  node: string;
  index?: number;
  kind?: string;
  check_id?: string;
}): string {
  if (r.index === undefined) return r.node;
  return r.check_id ?? `${r.kind ?? "check"} #${r.index + 1}`;
}

/** Where an override is asked and what is done after it. */
interface OverrideProps {
  project: string;
  runId: string;
  notify: (text: string, ok: boolean) => void;
  onDone: () => void;
}

/** What the person asks the node to run again. */
export interface RerunPick {
  node: string;
  check_id?: string;
}

const pickOf = (r: OutdatedResult): RerunPick =>
  r.index === undefined || r.check_id === undefined
    ? { node: r.node }
    : { node: r.node, check_id: r.check_id };

/** What is ticked to run again when the pin opens: what can run again and is quick, or took a time nobody knows. */
export function defaultPicks(list: OutdatedResult[]): Set<string> {
  return new Set(
    list
      .filter(
        (r) => r.rerunnable === true && (r.durationMs === undefined || r.durationMs < QUICK_MS),
      )
      .map(itemKey),
  );
}

/** What the default picks run: the "Re-run first" of an approval past outdated checks. */
export function defaultRerun(detail: GateDetail | undefined): RerunPick[] {
  const list = detail?.outdated ?? [];
  const picked = defaultPicks(list);
  return list.filter((r) => picked.has(itemKey(r))).map(pickOf);
}

function took(ms: number | undefined): string {
  if (ms === undefined) return "";
  if (ms < 1000) return "<1 s";
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

export function OutdatedChecksPin(props: {
  detail: GateDetail;
  onDismiss: () => void;
  /** Runs the picked checks again; absent where the person cannot decide at this gate. */
  onRerun?: (picks: RerunPick[]) => void;
  busy?: boolean;
  /** The person may override a check (TASK-S8RK, step 4): each outdated check gets Override…. */
  override?: OverrideProps;
}) {
  const { detail } = props;
  const rerun = detail.rerun;
  if (rerun?.running) return <RerunningPin items={rerun.items} />;
  return <PickPin {...props} />;
}

function PickPin(props: {
  detail: GateDetail;
  onDismiss: () => void;
  onRerun?: (picks: RerunPick[]) => void;
  busy?: boolean;
  /** The person may override a check (TASK-S8RK, step 4): each outdated check gets Override…. */
  override?: OverrideProps;
}) {
  const [overriding, setOverriding] = useState<string | undefined>();
  const nameOf = useCheckTitle();
  const list = props.detail.outdated ?? [];
  const listKey = list.map(itemKey).join(",");
  const [picked, setPicked] = useState(() => defaultPicks(list));
  // A new list (a re-run ended, another edit) is ticked afresh.
  useEffect(() => setPicked(defaultPicks(list)), [listKey]);
  const n = list.length;
  const shown = list.slice(0, SHOWN);
  const failed = list.filter((r) => r.failed === true).length;
  const attachments = list.some((r) => r.bound === "attachment" && r.failed !== true);
  const files = list.some((r) => r.bound === "tree" && r.failed !== true);
  const what =
    files && attachments ? "Files and attachments" : attachments ? "An attachment" : "Files";
  const chosen = list.filter((r) => picked.has(itemKey(r)));
  const toggle = (key: string) =>
    setPicked((now) => {
      const next = new Set(now);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  const title =
    failed === n
      ? `${n} ${n === 1 ? "check" : "checks"} failed on re-run`
      : `${n} ${n === 1 ? "check" : "checks"} outdated`;
  return (
    <div class="tf-pin" id="tf-pin-outdated-checks">
      <div class="tf-pin-top">
        <span class={`tf-st ${failed > 0 ? "failed" : "waiting"}`}>!</span>
        <b>{title}</b>
      </div>
      {failed < n ? <div class="tf-pin-why">{what} changed since they ran.</div> : null}
      <ul class="tf-rr" id="tf-outdated-list">
        {shown.map((r) => {
          const key = itemKey(r);
          const can = r.rerunnable === true && props.onRerun !== undefined;
          const meta = [
            r.index === undefined ? "Command step" : r.node,
            r.durationMs === undefined ? "" : `~${took(r.durationMs)}`,
          ]
            .filter((x) => x !== "")
            .join(" · ");
          return (
            <li key={key} class="tf-rr-row">
              <label
                class="tf-rr-pick"
                title={r.rerunnable === true ? undefined : "Can't re-run: override or send back"}
              >
                <input
                  type="checkbox"
                  checked={can && picked.has(key)}
                  disabled={!can || props.busy === true}
                  aria-label={`Re-run ${nameOf(r.check_id, outdatedName(r))}`}
                  onChange={() => toggle(key)}
                />
                <span class="tf-rr-name" title={r.check_id}>
                  {nameOf(r.check_id, outdatedName(r))}
                  <small>{meta}</small>
                </span>
              </label>
              <span class={`pl-badge ${r.failed === true ? "bad" : "wait"}`}>
                {r.failed === true ? "Failed" : "Outdated"}
              </span>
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
          );
        })}
        {n > shown.length ? <li class="tf-rr-more">and {n - shown.length} more</li> : null}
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
      {props.detail.rerun?.items.some((i) => i.othersWrote === true) ? (
        <div class="tf-pin-why" id="tf-rerun-branches">
          Other branches were at work during the re-run.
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
          <button
            type="button"
            class="ws-btn"
            id="tf-outdated-dismiss"
            disabled={props.busy === true}
            onClick={props.onDismiss}
          >
            Dismiss
          </button>
          {props.onRerun === undefined ? null : (
            <button
              type="button"
              class="ws-btn primary"
              id="tf-outdated-rerun"
              disabled={props.busy === true || chosen.length === 0}
              title={chosen.length === 0 ? "Select checks to re-run" : undefined}
              onClick={() => props.onRerun?.(chosen.map(pickOf))}
            >
              Re-run {chosen.length} {chosen.length === 1 ? "check" : "checks"}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

const BADGE: Record<
  GateRerunItem["status"],
  { word: string; cls: string; st: string; glyph: string }
> = {
  queued: { word: "Queued", cls: "", st: "", glyph: "·" },
  running: { word: "Running", cls: "run", st: "running", glyph: "●" },
  passed: { word: "Passed", cls: "ok", st: "passed", glyph: "✓" },
  failed: { word: "Failed", cls: "bad", st: "failed", glyph: "✕" },
};

/** A re-run that goes on: each item and how it came out; the gate is decided once it ends. */
function RerunningPin(props: { items: GateRerunItem[] }) {
  const title = useCheckTitle();
  const done = props.items.filter((i) => i.status === "passed" || i.status === "failed").length;
  return (
    <div class="tf-pin" id="tf-pin-rerun">
      <div class="tf-pin-top">
        <span class="tf-st running">●</span>
        <b>Re-running checks</b>
        <span class="ws-faint">
          · {done}/{props.items.length}
        </span>
      </div>
      <ul class="tf-rr" id="tf-rerun-list">
        {props.items.map((i) => {
          const b = BADGE[i.status];
          return (
            <li key={itemKey(i)} class="tf-rr-row" data-status={i.status}>
              <span class="tf-rr-pick">
                <span class={`tf-st ${b.st}`}>{b.glyph}</span>
                <span class="tf-rr-name" title={i.check_id}>
                  {title(i.check_id, outdatedName(i))}
                  <small>
                    {i.status === "failed" && i.reason !== undefined
                      ? i.reason
                      : i.index === undefined
                        ? "Command step"
                        : i.node}
                  </small>
                </span>
              </span>
              <span class="tf-rr-time">{took(i.durationMs)}</span>
              <span class={`pl-badge ${b.cls}`}>{b.word}</span>
            </li>
          );
        })}
      </ul>
      <div class="tf-pin-why">Approve waits until the re-run ends.</div>
    </div>
  );
}
