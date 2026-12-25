/** @jsxImportSource preact */
/**
 * What plugins show of a step in its card (TASK-RDET part 8): the owner's status in the header (one line, also when the
 * card is folded), its tools' rows, its checks' verdicts between the attempts, the line of what a check waits for, an
 * error of the environment with what the person can do, and the other plugins' statuses in their own rows. The mark of
 * a verdict (✓ / ✗) is the window's, drawn from `passed`; the plugin's words stand beside it, signed with its name.
 */
import type { FeedEntry, PluginStepView, RunStep } from "@kodel-ai/run-feed";
import type { ComponentChildren } from "preact";
import { useState } from "preact/hooks";
import {
  type AttemptLine,
  envAdvice,
  envHead,
  envLinkHost,
  feedLines,
  iconOf,
  othersOf,
  verdictNote,
  waitedText,
} from "./plugin-step-feed-model";
import { RichText } from "./rich-text";
import { confirmLinkText } from "./rich-text-model";

/** The owner's status for the card's header: in its meta, before the time. */
export function PluginHeader(props: { view: PluginStepView | undefined }) {
  const v = props.view;
  if (v?.status === undefined) return null;
  return (
    <span class="tf-pstat" title={`${v.plugin}: ${v.status.text}`}>
      <RichText value={v.status} plugin={v.plugin} />
    </span>
  );
}

type Row = NonNullable<PluginStepView["rows"]>[number];
type Verdict = NonNullable<PluginStepView["verdicts"]>[number];
type KodelLink = { onKodelLink?: (href: string) => void };

/** A row of the plugin's tool: its icon, its words, the plugin's name; a failed call in red. */
function ToolRow(props: { row: Row; plugin: string } & KodelLink) {
  const k = props.onKodelLink === undefined ? {} : { onKodelLink: props.onKodelLink };
  return (
    <div class={`prc-tool${props.row.ok ? "" : " prc-tool--bad"}`} data-tool={props.row.tool}>
      <span class="ic" aria-hidden="true">
        {props.row.ok ? iconOf(props.row.display.icon) : "✕"}
      </span>
      <span class="tx">
        <RichText value={props.row.display} plugin={props.plugin} {...k} />
      </span>
      <span class="by">{props.plugin}</span>
    </div>
  );
}

/** A call of the plugin's tool that runs now. */
function LiveRow(props: { tool: string; plugin: string }) {
  return (
    <div class="prc-tool prc-tool--live" data-tool={props.tool}>
      <span class="ic" aria-hidden="true">
        <span class="prc-spin" />
      </span>
      <span class="tx">{props.tool.replace(/[_-]+/g, " ")}</span>
      <span class="by">{props.plugin}</span>
    </div>
  );
}

/** A verdict of the plugin's check: the window's mark, the plugin's words, a click opens what the agent was told. */
function VerdictLine(
  props: { verdict: Verdict; plugin: string; note?: string | undefined } & KodelLink,
) {
  const [open, setOpen] = useState(false);
  const v = props.verdict;
  const k = props.onKodelLink === undefined ? {} : { onKodelLink: props.onKodelLink };
  const reason = v.reason?.trim();
  const body = (
    <>
      <span class="vi" role="img" aria-label={v.passed ? "Passed" : "Failed"}>
        {v.passed ? "✓" : "✕"}
      </span>
      <span class="vt">
        <b>
          {v.summary === undefined ? (
            v.passed ? (
              "Passed"
            ) : (
              "Failed"
            )
          ) : (
            <RichText value={v.summary} plugin={props.plugin} {...k} />
          )}
        </b>
        {props.note ? <small>{props.note}</small> : null}
      </span>
      <span class="who" title={v.check}>
        Kodel checked
      </span>
    </>
  );
  const cls = `prc-verdict prc-verdict--${v.passed ? "ok" : "bad"}${open ? " prc-verdict--open" : ""}`;
  if (!reason) return <div class={cls}>{body}</div>;
  return (
    <div class={`${cls} prc-verdict--reason`}>
      <button
        type="button"
        class="prc-vh"
        aria-expanded={open}
        title={open ? "Hide what the agent was told" : "What the agent was told"}
        onClick={() => setOpen(!open)}
      >
        {body}
      </button>
      {open ? <pre class="prc-reason">{reason}</pre> : null}
    </div>
  );
}

/** What a check of the plugin waits for: how long, and whether the agent works meanwhile. */
export function PluginWaitLine(
  props: {
    view: PluginStepView;
    now: number;
    agentIdle: boolean;
  } & KodelLink,
) {
  const w = props.view.waiting;
  if (w === undefined) return null;
  const k = props.onKodelLink === undefined ? {} : { onKodelLink: props.onKodelLink };
  const waited = waitedText(w.since, props.now);
  const free = [waited, props.agentIdle ? "the agent is idle" : ""].filter(Boolean).join(" · ");
  return (
    <div class="prc-wait-line" title={`${w.check} · asked ${w.poll}×`}>
      <span class="spin" aria-hidden="true" />
      <span class="wt">
        {w.text === undefined ? (
          `Waiting for ${w.check}`
        ) : (
          <RichText value={w.text} plugin={props.view.plugin} {...k} />
        )}
      </span>
      {free ? <span class="free">{free}</span> : null}
    </div>
  );
}

/** An error of the environment: what went wrong, the plugin's words, what to do and the link it gave. */
export function PluginEnvBox(props: { view: PluginStepView; now: number }) {
  const env = props.view.env;
  if (env === undefined) return null;
  const linkHost = envLinkHost(env.link);
  if (env.code === "ENV_RATE_LIMITED" && env.retry_at !== undefined) {
    const at = new Date(env.retry_at);
    const clock = Number.isFinite(at.getTime())
      ? at.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : "";
    return (
      <div class="prc-wait-line prc-wait-line--wait" title={env.message}>
        <span class="spin" aria-hidden="true" />
        <span class="wt">
          {env.plugin}: rate limited{clock ? `, going on at ${clock}` : ""}
        </span>
        <span class="free">no one needs to act</span>
      </div>
    );
  }
  return (
    <div class="prc-ask" role="alert">
      <div class="h">{envHead(env.plugin, env.code)}</div>
      <div class="msg">{env.message}</div>
      <div class="do">{envAdvice(env.code)}</div>
      {env.link === undefined || linkHost === undefined ? null : (
        <div class="acts">
          <a
            class="ws-btn"
            href={env.link}
            target="_blank"
            rel="noopener noreferrer"
            onClick={(e) => {
              if (!confirm(confirmLinkText(env.link ?? ""))) e.preventDefault();
            }}
          >
            Open {linkHost} ↗
          </a>
        </div>
      )}
    </div>
  );
}

/** The other plugins' statuses on the step, each in a row of its own. */
export function PluginOthers(props: { view: PluginStepView | undefined }) {
  if (props.view === undefined) return null;
  const others = othersOf(props.view);
  if (others.shown.length === 0) return null;
  return (
    <div class="pf-feed">
      {others.shown.map((o) => (
        <div class="pf-other" key={o.plugin}>
          <span class="pf-by">{o.plugin}</span>
          <RichText value={o.status} plugin={o.plugin} />
        </div>
      ))}
      {others.more > 0 ? <div class="pf-other pf-by">{others.more} more plugins</div> : null}
    </div>
  );
}

/**
 * One attempt in the card of a plugin's step: the agent's log with the plugin's rows put in by time, the agent's note
 * before the verdicts that ended the attempt, then the verdicts.
 */
export function PluginAttempt(
  props: {
    step: RunStep;
    lines: AttemptLine[];
    /** The agent's note to the person, when its log does not say it. */
    say?: ComponentChildren;
    entry: (e: FeedEntry) => ComponentChildren;
  } & KodelLink,
) {
  const plugin = props.step.plugin?.plugin ?? "";
  const k = props.onKodelLink === undefined ? {} : { onKodelLink: props.onKodelLink };
  const firstVerdict = props.lines.findIndex((l) => l.kind === "verdict");
  const out: ComponentChildren[] = [];
  props.lines.forEach((l, i) => {
    if (i === firstVerdict && props.say) out.push(<div key="say">{props.say}</div>);
    if (l.kind === "entry") out.push(<div key={l.key}>{props.entry(l.entry)}</div>);
    else if (l.kind === "live") out.push(<LiveRow key={l.key} tool={l.tool} plugin={plugin} />);
    else if (l.kind === "row") out.push(<ToolRow key={l.key} row={l.row} plugin={plugin} {...k} />);
    else
      out.push(
        <VerdictLine
          key={l.key}
          verdict={l.verdict}
          plugin={plugin}
          note={verdictNote(props.step, l.verdict.passed)}
          {...k}
        />,
      );
  });
  if (firstVerdict < 0 && props.say) out.push(<div key="say">{props.say}</div>);
  return (
    <div class="prc-feed" data-attempt={props.step.attempt}>
      {out}
    </div>
  );
}

/** The plugin's lines in the card's body. */
export function PluginStepFeed(props: {
  view: PluginStepView | undefined;
  onKodelLink?: (href: string) => void;
}) {
  const v = props.view;
  if (v === undefined) return null;
  const k = props.onKodelLink === undefined ? {} : { onKodelLink: props.onKodelLink };
  const lines = feedLines(v).map((l) => ({
    key: l.key,
    el:
      l.kind === "row" ? (
        <div class={`pf-row${l.row.ok ? "" : " pf-row--bad"}`}>
          <span class="pf-icon">{iconOf(l.row.display.icon)}</span>
          <RichText value={l.row.display} plugin={v.plugin} {...k} />
        </div>
      ) : (
        <div class={`pf-verdict pf-verdict--${l.verdict.passed ? "ok" : "bad"}`}>
          <span class="pf-mark">{l.verdict.passed ? "✓" : "✗"}</span>
          <span class="pf-check">{l.verdict.check}</span>
          {l.verdict.summary === undefined ? null : (
            <RichText value={l.verdict.summary} plugin={v.plugin} {...k} />
          )}
          <span class="pf-by">{v.plugin}</span>
        </div>
      ),
  }));
  const linkHost = envLinkHost(v.env?.link);
  const others = othersOf(v);
  return (
    <div class="pf-feed">
      {lines.map((l) => (
        <div key={l.key}>{l.el}</div>
      ))}
      {v.waiting === undefined ? null : (
        <div class="pf-wait-line">
          <span class="pf-spin" aria-hidden="true">
            ◷
          </span>
          <span class="pf-check">{v.waiting.check}</span>
          {v.waiting.text === undefined ? (
            <span>waits</span>
          ) : (
            <RichText value={v.waiting.text} plugin={v.plugin} {...k} />
          )}
          <span class="pf-by">asked {v.waiting.poll}×</span>
        </div>
      )}
      {v.env === undefined ? null : (
        <div class="pf-env">
          <div class="pf-env-head">
            <b>{v.env.plugin}</b> needs you: <code>{v.env.code}</code>
          </div>
          <div class="pf-env-msg">{v.env.message}</div>
          <div class="pf-env-do">{envAdvice(v.env.code)}</div>
          {v.env.link === undefined || linkHost === undefined ? null : (
            <a
              class="rt-link"
              href={v.env.link}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                if (!confirm(confirmLinkText(v.env?.link ?? ""))) e.preventDefault();
              }}
            >
              Open {linkHost} ↗
            </a>
          )}
        </div>
      )}
      {others.shown.map((o) => (
        <div class="pf-other" key={o.plugin}>
          <span class="pf-by">{o.plugin}</span>
          <RichText value={o.status} plugin={o.plugin} />
        </div>
      ))}
      {others.more > 0 ? <div class="pf-other pf-by">{others.more} more plugins</div> : null}
    </div>
  );
}
