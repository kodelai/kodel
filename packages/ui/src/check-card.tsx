/** @jsxImportSource preact */
/**
 * The card of a check (TASK-S8RK, step 0): one component for every place a check is shown, the checks of an agent's
 * step, a command step, and the step page. A row says the state, what is checked and how long it took; open, it
 * says why it failed, the command and its exit code, the rounds of a review, the tail of what it printed, and the
 * full log on request. A failed and a running check are open by themselves.
 */
import type { CheckItem, CheckStatus } from "@kodel-ai/run-feed";
import { useEffect, useState } from "preact/hooks";
import { useClient } from "./context";

/** A check's state in one word. */
export const CHECK_WORD: Record<CheckStatus, string> = {
  next: "Queued",
  running: "Running",
  passed: "Passed",
  failed: "Failed",
  not_run: "Skipped",
  paused: "Paused",
  overridden: "Overridden",
  outdated: "Outdated",
};

const ICON: Record<CheckStatus, string> = {
  next: "",
  running: "",
  passed: "✓",
  failed: "✕",
  not_run: "",
  paused: "‖",
  overridden: "!",
  outdated: "!",
};

/** Where a check's full log is read from: the run and the attempt of its step. */
export interface CheckSource {
  project?: string | undefined;
  runId: string;
  node: string;
  attempt: number;
}

/** A check's time, short: `0.4 s`, `41 s`, `1 min 20 s`. */
export function checkTime(ms: number | undefined): string {
  if (ms === undefined) return "";
  if (ms < 1000) return `${(ms / 1000).toFixed(1)} s`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60);
  return s % 60 === 0 ? `${m} min` : `${m} min ${s % 60} s`;
}

/** The second line of a row: what is checked, and the round a review is at. */
function subline(c: CheckItem): string {
  const parts = [c.what];
  if (c.rounds) parts.push(`round ${c.rounds.current}/${c.rounds.max}`);
  if ((c.status === "not_run" || c.status === "paused") && c.reason) parts.push(c.reason);
  return parts.filter(Boolean).join(" · ");
}

const openByItself = (c: CheckItem): boolean => c.status === "failed" || c.status === "running";

/** Whether a check has more to show than its row. */
function hasBody(c: CheckItem, source: CheckSource | undefined): boolean {
  return (
    // A check that did not run, or that waits for the environment, says why on its row.
    (c.reason !== undefined && c.status !== "not_run" && c.status !== "paused") ||
    c.command !== undefined ||
    c.exitCode !== undefined ||
    c.outputTail !== undefined ||
    (c.rounds?.history.length ?? 0) > 0 ||
    (c.findings?.length ?? 0) > 0 ||
    c.usage !== undefined ||
    (c.output !== undefined && source !== undefined)
  );
}

export function CheckCard(props: { check: CheckItem; source?: CheckSource | undefined }) {
  const c = props.check;
  const [open, setOpen] = useState(openByItself(c));
  // A check that fails or starts while the card is shown opens; the person's own fold stays otherwise.
  useEffect(() => {
    if (openByItself(c)) setOpen(true);
  }, [c.status]);
  const body = hasBody(c, props.source);
  // The running time ticks between the reads of the run.
  const [, setTick] = useState(0);
  useEffect(() => {
    if (c.status !== "running") return;
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [c.status]);
  const ms =
    c.status === "running" && c.startedAt !== undefined
      ? Math.max(0, Date.now() - Date.parse(c.startedAt))
      : c.durationMs;
  const sub = subline(c);
  return (
    <div class={`ck ck-${c.status}${open && body ? " open" : ""}`} data-check={c.id}>
      <button
        type="button"
        class="ck-h"
        aria-expanded={body ? open : undefined}
        disabled={!body}
        onClick={() => setOpen(!open)}
      >
        <span class="ck-chev">{body ? "▶" : ""}</span>
        <span class={`ck-ic ck-ic-${c.status}`} aria-hidden="true">
          {ICON[c.status]}
        </span>
        <span class="ck-nm">
          {c.label}
          {sub ? <small>{sub}</small> : null}
        </span>
        <span class="ck-tm">
          {c.status === "next" || c.status === "not_run" ? "" : checkTime(ms)}
        </span>
        <span class={`ck-badge ck-b-${c.status}`}>{CHECK_WORD[c.status]}</span>
      </button>
      {open && body ? (
        <CheckBody
          // A check run again in the same attempt starts with its new tail, not the old full log.
          key={`${c.status}:${c.durationMs ?? ""}`}
          check={c}
          source={props.source}
        />
      ) : null}
    </div>
  );
}

function CheckBody(props: { check: CheckItem; source?: CheckSource | undefined }) {
  const c = props.check;
  const api = useClient();
  const [full, setFull] = useState<string | undefined>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const source = props.source;
  const readFull = async () => {
    if (!source) return;
    setLoading(true);
    setError(undefined);
    try {
      const out = await api.checkOutput(
        source.runId,
        source.node,
        source.attempt,
        c.index < 0 ? "command" : c.index,
        source.project,
      );
      setFull(out.text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  };
  const shown = full ?? c.outputTail;
  const facts: string[] = [];
  if (c.exitCode !== undefined) facts.push(`Exit ${c.exitCode}`);
  if (c.usage?.tokens !== undefined) facts.push(`${c.usage.tokens.toLocaleString("en")} tokens`);
  if (c.usage?.costUsd !== undefined) facts.push(`$${c.usage.costUsd.toFixed(2)}`);
  const showWhy = c.reason && c.status !== "not_run" && c.status !== "paused";
  // The engine's reason for a command repeats what it printed: with the output shown, its first line says why.
  const why = shown && c.reason ? (c.reason.split("\n")[0] ?? c.reason) : c.reason;
  return (
    <div class="ck-b">
      {showWhy ? <div class={c.status === "failed" ? "ck-why bad" : "ck-why"}>{why}</div> : null}
      {c.rounds && c.rounds.history.length > 0 ? (
        <div class="ck-rounds">
          {c.rounds.history.map((r) => (
            <span key={r.round} class={r.passed ? "ok" : "bad"}>
              Round {r.round} ·{" "}
              {r.passed ? "passed" : `${r.findings} issue${r.findings === 1 ? "" : "s"}`}
            </span>
          ))}
          {c.status === "running" ? (
            <span class="cur">Round {c.rounds.current} · running</span>
          ) : null}
        </div>
      ) : null}
      {c.findings && c.findings.length > 0 ? (
        <ul class="ck-findings">
          {c.findings.map((f, i) => (
            <li key={f.id ?? i} data-finding={f.id}>
              {f.severity ? <span class={`ck-sev ck-sev-${f.severity}`}>{f.severity}</span> : null}
              {f.location ? <code class="ck-loc">{f.location}</code> : null}
              <span class="ck-desc">{f.description}</span>
            </li>
          ))}
        </ul>
      ) : null}
      {c.command && c.command !== c.what ? <code class="ck-cmd">{c.command}</code> : null}
      {facts.length ? (
        <div class="ck-kv">
          {facts.map((f) => (
            <span key={f}>{f}</span>
          ))}
        </div>
      ) : null}
      {shown ? <pre class={`ck-out${full !== undefined ? " full" : ""}`}>{shown}</pre> : null}
      {error ? <div class="ck-why bad">{error}</div> : null}
      {c.output && source ? (
        <div class="ck-acts">
          {full === undefined ? (
            <button type="button" class="ws-btn" disabled={loading} onClick={readFull}>
              {loading ? "Loading…" : "View full log"}
            </button>
          ) : (
            <button type="button" class="ws-btn" onClick={() => setFull(undefined)}>
              Show tail
            </button>
          )}
        </div>
      ) : null}
    </div>
  );
}

/** The checks of one attempt of a step, with a line of how many passed. */
export function CheckList(props: {
  checks: readonly CheckItem[];
  source?: CheckSource | undefined;
  /** No heading: the list is the whole body (a command step). */
  bare?: boolean;
}) {
  const list = props.checks;
  if (list.length === 0) return null;
  const passed = list.filter((c) => c.status === "passed").length;
  const failed = list.filter((c) => c.status === "failed").length;
  const summary = failed > 0 ? `${failed} failed` : `${passed}/${list.length}`;
  return (
    <div class="ck-list" data-checks={list.length}>
      {props.bare ? null : (
        <div class="ck-list-h">
          <span class="tf-rh">Checks</span>
          <span class="ws-faint tf-small">· {summary}</span>
        </div>
      )}
      {list.map((c) => (
        <CheckCard key={c.id} check={c} source={props.source} />
      ))}
    </div>
  );
}
