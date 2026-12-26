/**
 * The words and the order of what plugins show of a step in its card (TASK-RDET part 8), apart from how they are drawn
 * (`plugin-step-feed.tsx`). Everything here came from a plugin or from the journal: nothing may throw on it.
 */
import type { CheckItem, FeedEntry, PluginStepView, RunStep } from "@kodel-ai/run-feed";
import { parseTs } from "@kodel-ai/run-feed";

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

/** The head of an error of the environment's box, by its code. */
export const ENV_HEADS: Record<string, string> = {
  ENV_AUTH_EXPIRED: "Sign-in expired",
  ENV_NO_ACCESS: "No access",
  ENV_UNAVAILABLE: "Service unavailable",
  ENV_REJECTED: "Rejected",
  ENV_NOT_FOUND: "Not found",
  ENV_RATE_LIMITED: "Rate limited",
};

/** The other plugins' statuses shown in rows of their own; the rest are counted. */
export const OTHERS_SHOWN = 3;

/** The icon of a row, or "" for a name the window does not draw (an own property only). */
export const iconOf = (name: string | undefined): string =>
  name !== undefined && Object.hasOwn(FEED_ICONS, name) ? (FEED_ICONS[name] ?? "") : "";

/** What the person can do about `code`. */
export const envAdvice = (code: string): string =>
  Object.hasOwn(ENV_WORDS, code) ? (ENV_WORDS[code] ?? "") : "Fix it, then resume.";

/** The head of the box of an error of the environment: the plugin and what went wrong. */
export const envHead = (plugin: string, code: string): string =>
  `${plugin}: ${Object.hasOwn(ENV_HEADS, code) ? ENV_HEADS[code] : "Needs you"}`;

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

// One visit of a plugin's step: the card of its attempts (the mockup "Как плагин показывает свой шаг в окне").

/** The check through which the engine runs a plugin's own checks on its step. */
const PLUGIN_STEP_CHECK = "plugin_step";

/** The plugin whose kind the step is, or undefined for a step no plugin owns. */
export function ownerOf(step: Pick<RunStep, "plugin" | "checks">): string | undefined {
  const owner = step.plugin?.plugin;
  if (owner) return owner;
  const what = step.checks?.find((c) => c.kind === PLUGIN_STEP_CHECK)?.what;
  const dot = what?.indexOf(".") ?? -1;
  return what !== undefined && dot > 0 ? what.slice(0, dot) : undefined;
}

/**
 * Whether `next` goes on the visit `prev` belongs to: the same step of a plugin, the next attempt, and `prev` closed by
 * that retry (a failed round of its checks), not by a gate or a route that came back to it.
 */
export function sameVisit(prev: RunStep, next: RunStep): boolean {
  return (
    prev.slug === next.slug &&
    next.attempt === prev.attempt + 1 &&
    prev.retried === true &&
    ownerOf(prev) !== undefined &&
    ownerOf(prev) === ownerOf(next)
  );
}

/** The rounds of the plugin's checks in an attempt, as the engine counts them (round 1 is the first try). */
export function pluginRounds(step: Pick<RunStep, "checks">): CheckItem["rounds"] {
  return step.checks?.find((c) => c.kind === PLUGIN_STEP_CHECK)?.rounds;
}

/**
 * The fix the visit is at: round 1 is the first try, each round after it a fix, so `n` is the round less one and `m`
 * the rounds the engine gives less one. With no rounds from the source, the attempts after the first, and no `m`.
 */
export function visitFix(steps: readonly RunStep[]): { n: number; m?: number } {
  const last = steps.at(-1);
  const r = last === undefined ? undefined : pluginRounds(last);
  if (r === undefined) return { n: Math.max(0, steps.length - 1) };
  return { n: Math.max(0, r.current - 1), m: Math.max(0, r.max - 1) };
}

/** The fix in the card's header: `fix 1/2` while it goes, `fixed once` when it passed; nothing before the first fix. */
export function fixLabel(
  fix: { n: number; m?: number },
  status: RunStep["status"],
): string | undefined {
  if (fix.n === 0) return undefined;
  if (status === "passed")
    return fix.n === 1 ? "fixed once" : fix.n === 2 ? "fixed twice" : `fixed ${fix.n} times`;
  return fix.m === undefined || fix.m === 0 ? `fix ${fix.n}` : `fix ${fix.n}/${fix.m}`;
}

/** The small line under a failed verdict: who fixes it and which fix that is, or that no fix is left. */
export function verdictNote(
  step: Pick<RunStep, "checks" | "retried">,
  passed: boolean,
): string | undefined {
  if (passed) return undefined;
  const r = pluginRounds(step);
  if (r === undefined) return step.retried === true ? "The agent fixes it" : undefined;
  if (r.current >= r.max) return "No fixes left";
  return `The agent fixes it · fix ${r.current} of ${r.max - 1}`;
}

/** `40s`, `11m`, `1h 05m`: how long a check has waited. */
export function waitedText(since: string, now: number): string {
  const from = parseTs(since);
  if (!Number.isFinite(from) || now < from) return "";
  const s = Math.floor((now - from) / 1000);
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, "0")}m`;
}

/**
 * The checks of an attempt the card lists under the plugin's lines: the plugin's own check is said by its verdicts and
 * its waiting line, so it is left out when there are any; the engine's checks of other kinds stay.
 */
export function engineChecks(step: Pick<RunStep, "plugin" | "checks">): CheckItem[] {
  const all = step.checks ?? [];
  const said = (step.plugin?.verdicts?.length ?? 0) > 0 || step.plugin?.waiting !== undefined;
  return said ? all.filter((c) => c.kind !== PLUGIN_STEP_CHECK) : all;
}

/** The plugin's tool a call of the agent is (`mcp__kodel__github__pr_push` is github's `pr_push`), if it is one. */
export function pluginToolOf(toolName: string, plugin: string): string | undefined {
  const at = toolName.lastIndexOf(`__${plugin}__`);
  if (at < 0 || !toolName.startsWith("mcp__")) return undefined;
  const tool = toolName.slice(at + plugin.length + 4);
  return /^[A-Za-z0-9_-]+$/.test(tool) ? tool : undefined;
}

export type AttemptLine =
  | { kind: "entry"; key: string; entry: FeedEntry }
  /** A call of the plugin's tool that has no result yet: its row, live. */
  | { kind: "live"; key: string; entry: FeedEntry; tool: string }
  | FeedLine;

/**
 * The lines of one attempt in the visit's card: the agent's log with the plugin's rows and verdicts put in by time. A
 * finished call of the plugin's tool is said by its row, so its own line goes; one that still runs is drawn as a live
 * row. Lines with no time keep their place.
 */
export function attemptLines(
  view: PluginStepView | undefined,
  log: readonly FeedEntry[],
): AttemptLine[] {
  const plugin = view?.plugin ?? "";
  const drawn = new Set((view?.rows ?? []).map((r) => r.tool));
  const own: Extract<AttemptLine, { entry: FeedEntry }>[] = [];
  for (const entry of log) {
    const tool =
      entry.kind === "tool_call" && plugin ? pluginToolOf(entry.tool_name, plugin) : undefined;
    if (tool !== undefined && entry.pending === true)
      own.push({ kind: "live", key: entry.id, entry, tool });
    else if (tool === undefined || !drawn.has(tool))
      own.push({ kind: "entry", key: entry.id, entry });
  }
  const theirs = view === undefined ? [] : feedLines(view);
  const out: AttemptLine[] = [];
  let j = 0;
  for (const line of own) {
    const t = parseTs(line.entry.at);
    while (j < theirs.length && Number.isFinite(t) && parseTs(theirs[j]?.at) <= t) {
      const next = theirs[j++];
      if (next !== undefined) out.push(next);
    }
    out.push(line);
  }
  for (; j < theirs.length; j++) {
    const next = theirs[j];
    if (next !== undefined) out.push(next);
  }
  return out;
}
