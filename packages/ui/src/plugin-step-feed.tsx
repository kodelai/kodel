/** @jsxImportSource preact */
/**
 * What plugins show of a step in its card (TASK-RDET part 8): the owner's status in the header (one line, also when the
 * card is folded), its tools' rows, its checks' verdicts between the attempts, the line of what a check waits for, an
 * error of the environment with what the person can do, and the other plugins' statuses in their own rows. The mark of
 * a verdict (✓ / ✗) is the window's, drawn from `passed`; the plugin's words stand beside it, signed with its name.
 */
import type { PluginStepView } from "@kodel-ai/run-feed";
import { envAdvice, envLinkHost, feedLines, iconOf, othersOf } from "./plugin-step-feed-model";
import { RichText } from "./rich-text";
import { confirmLinkText } from "./rich-text-model";

/** The owner's status for the card's header. */
export function PluginHeader(props: { view: PluginStepView | undefined }) {
  const v = props.view;
  if (v?.status === undefined) return null;
  return (
    <span class="tf-pstat" title={`${v.plugin}: ${v.status.text}`}>
      <RichText value={v.status} plugin={v.plugin} />
    </span>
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
