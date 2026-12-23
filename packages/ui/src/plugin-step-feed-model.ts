/**
 * The words and the order of what plugins show of a step in its card (TASK-RDET part 8), apart from how they are drawn
 * (`plugin-step-feed.tsx`). Everything here came from a plugin or from the journal: nothing may throw on it.
 */
import type { PluginStepView } from "@kodel-ai/run-feed";

/** The icons of a tool's row the window draws (`host.tools.result({ icon })`); another name draws none. */
export const FEED_ICONS: Record<string, string> = {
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
export const ENV_WORDS: Record<string, string> = {
  ENV_AUTH_EXPIRED: "The sign-in expired: sign in again in the node's settings, then resume.",
  ENV_NO_ACCESS: "No access: give it access, then resume.",
  ENV_UNAVAILABLE: "The service is down: resume when it is back.",
  ENV_REJECTED:
    "The service refused by its rules: change what it refused (the pipeline, the settings), then resume.",
  ENV_NOT_FOUND: "Something the step needs is missing: create it, then resume.",
  ENV_RATE_LIMITED: "A rate limit: resume when it lifts.",
};

/** The other plugins' statuses shown in rows of their own; the rest are counted. */
export const OTHERS_SHOWN = 3;

/** The icon of a row, or "" for a name the window does not draw (an own property only). */
export const iconOf = (name: string | undefined): string =>
  name !== undefined && Object.hasOwn(FEED_ICONS, name) ? (FEED_ICONS[name] ?? "") : "";

/** What the person can do about `code`. */
export const envAdvice = (code: string): string =>
  Object.hasOwn(ENV_WORDS, code) ? (ENV_WORDS[code] ?? "") : "Fix it, then resume.";

const HOST_NAME =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)*[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

/** The host an error's link opens, or undefined when it is no https address the window can open. */
export function envLinkHost(link: string | undefined): string | undefined {
  if (link === undefined) return undefined;
  try {
    const url = new URL(link);
    // Browsers differ on what they take as a host (Chromium reads `https:// x` as `%20x`): only a plain name passes.
    return url.protocol === "https:" && HOST_NAME.test(url.hostname) ? url.hostname : undefined;
  } catch {
    return undefined;
  }
}

export type FeedLine =
  | { kind: "row"; key: string; at: string; row: NonNullable<PluginStepView["rows"]>[number] }
  | {
      kind: "verdict";
      key: string;
      at: string;
      verdict: NonNullable<PluginStepView["verdicts"]>[number];
    };

/** The tools' rows and the checks' verdicts in the order they happened; ties keep rows first, then as given. */
export function feedLines(view: PluginStepView): FeedLine[] {
  const lines: FeedLine[] = [
    ...(view.rows ?? []).map((row, i) => ({
      kind: "row" as const,
      key: `row-${i}-${row.at}-${row.tool}`,
      at: row.at,
      row,
    })),
    ...(view.verdicts ?? []).map((verdict, i) => ({
      kind: "verdict" as const,
      key: `v-${i}-${verdict.at}-${verdict.check}`,
      at: verdict.at,
      verdict,
    })),
  ];
  return lines
    .map((line, i) => ({ line, i }))
    .sort((a, b) => (a.line.at < b.line.at ? -1 : a.line.at > b.line.at ? 1 : a.i - b.i))
    .map((x) => x.line);
}

/** The other plugins shown in rows, and how many more there are. */
export function othersOf(view: PluginStepView): {
  shown: NonNullable<PluginStepView["others"]>;
  more: number;
} {
  const all = view.others ?? [];
  return { shown: all.slice(0, OTHERS_SHOWN), more: Math.max(0, all.length - OTHERS_SHOWN) };
}
