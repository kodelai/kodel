/**
 * What plugins show of a step in its card (TASK-RDET part 8): the owner's status in the header (one line, also when the
 * card is folded), its tools' rows, its checks' verdicts between the attempts, the line of what a check waits for, an
 * error of the environment with what the person can do, and the other plugins' statuses in their own rows. The mark of
 * a verdict (✓ / ✗) is the window's, drawn from `passed`; the plugin's words stand beside it, signed with its name.
 */
import type { PluginStepView } from "@kodel-ai/run-feed";
import { RichText } from "./rich-text";
import { confirmLinkText } from "./rich-text-model";

/** The icons of a tool's row the window draws (`host.tools.result({ icon })`); another name draws none. */
const ICONS: Record<string, string> = {
  alert: "⚠",
  check: "✓",
  clock: "◷",
  download: "↓",
  edit: "✎",
  eye: "◉",
  "file-text": "≡",
  "git-branch": "⑂",
  "git-commit": "●",
  "git-merge": "⑃",
  "git-pull-request": "⇅",
  globe: "◎",
  link: "↗",
  play: "▶",
  refresh: "↻",
  search: "⌕",
  terminal: "›",
  upload: "↑",
  x: "✕",
};

/** What the person can do about an error of the environment, by its code. */
const ENV_WORDS: Record<string, string> = {
  ENV_AUTH_EXPIRED: "The sign-in expired: sign in again in the node's settings, then resume.",
  ENV_NO_ACCESS: "No access: give it access, then resume.",
  ENV_UNAVAILABLE: "The service is down: resume when it is back.",
  ENV_REJECTED:
    "The service refused by its rules: change what it refused (the pipeline, the settings), then resume.",
  ENV_NOT_FOUND: "Something the step needs is missing: create it, then resume.",
  ENV_RATE_LIMITED: "A rate limit: resume when it lifts.",
};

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
  const lines = [
    ...(v.rows ?? []).map((r) => ({
      at: r.at,
      key: `row-${r.at}-${r.tool}`,
      el: (
        <div class={`pf-row${r.ok ? "" : " pf-row--bad"}`}>
          <span class="pf-icon">
            {r.display.icon === undefined ? "" : (ICONS[r.display.icon] ?? "")}
          </span>
          <RichText value={r.display} plugin={v.plugin} {...k} />
        </div>
      ),
    })),
    ...(v.verdicts ?? []).map((d) => ({
      at: d.at,
      key: `v-${d.at}-${d.check}`,
      el: (
        <div class={`pf-verdict pf-verdict--${d.passed ? "ok" : "bad"}`}>
          <span class="pf-mark">{d.passed ? "✓" : "✗"}</span>
          <span class="pf-check">{d.check}</span>
          {d.summary === undefined ? null : <RichText value={d.summary} plugin={v.plugin} {...k} />}
          <span class="pf-by">{v.plugin}</span>
        </div>
      ),
    })),
  ].sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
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
          <div class="pf-env-do">{ENV_WORDS[v.env.code] ?? "Fix it, then resume."}</div>
          {v.env.link === undefined ? null : (
            <a
              class="rt-link"
              href={v.env.link}
              target="_blank"
              rel="noopener noreferrer"
              onClick={(e) => {
                if (!confirm(confirmLinkText(v.env?.link ?? ""))) e.preventDefault();
              }}
            >
              Open {new URL(v.env.link).hostname} ↗
            </a>
          )}
        </div>
      )}
      {(v.others ?? []).slice(0, 3).map((o) => (
        <div class="pf-other" key={o.plugin}>
          <span class="pf-by">{o.plugin}</span>
          <RichText value={o.status} plugin={o.plugin} />
        </div>
      ))}
      {(v.others?.length ?? 0) > 3 ? (
        <div class="pf-other pf-by">{(v.others?.length ?? 0) - 3} more plugins</div>
      ) : null}
    </div>
  );
}
