/**
 * What a section of a plugin in a run's card says (`ui.views`, plugin api part 10): for the `pull_request` block, a
 * row per pull request with its state, its review and its CI as words and tones, the failing checks by name. Pure, so
 * the words are tested apart from the screen.
 */
import type { PullRequestCard, RunPluginView } from "@kodel-ai/node-client";

export type Tone = "ok" | "bad" | "wait" | "run" | "off";

export interface Badge {
  word: string;
  tone: Tone;
}

export interface PullRequestRow {
  key: string;
  /** `acme/app #12`. */
  label: string;
  title: string;
  /** Absent when the address is not http or https: the title is then shown without a link. */
  url?: string;
  badges: Badge[];
  /** The checks that failed, each with its page when the host gave one. */
  failing: { name: string; url?: string; required: boolean }[];
  /** Said under the row: the card is not fresh, or why CI says nothing. */
  note?: string;
  /** How the review of an open pull request stands, in counts and names, with its page. */
  review?: { text: string; url?: string };
}

export interface SectionView {
  key: string;
  title: string;
  /** Whose interface it is: the person sees which plugin draws it. */
  by: string;
  rows: PullRequestRow[];
  /** The line of an empty section: what goes here. */
  empty: string;
}

/** A link the window opens: http or https only (a check's page comes from outside, `javascript:` included). */
export function safeLink(url: string | undefined): string | undefined {
  if (url === undefined || url.length > 2048) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

export function stateBadge(pr: PullRequestCard): Badge {
  switch (pr.state) {
    case "draft":
      return { word: "Draft", tone: "off" };
    case "open":
      return { word: "Open", tone: "run" };
    case "merged":
      return { word: "Merged", tone: "ok" };
    case "closed":
      return { word: "Closed", tone: "bad" };
  }
}

export function reviewBadge(pr: PullRequestCard): Badge | undefined {
  if (pr.state === "merged" || pr.state === "closed") return undefined;
  switch (pr.review) {
    case "approved":
      return { word: "Approved", tone: "ok" };
    case "changes_requested":
      return { word: "Changes requested", tone: "bad" };
    case "review_required":
      return { word: "Review requested", tone: "wait" };
    default:
      return undefined;
  }
}

/** An open pull request that does not merge into its base; nothing while the host has not worked it out. */
export function conflictBadge(pr: PullRequestCard): Badge | undefined {
  return prOpen(pr) && pr.mergeable === false ? { word: "Conflicts", tone: "bad" } : undefined;
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;

/**
 * The review of an open pull request beyond its decision: the threads not resolved and who asks for changes. Counts
 * and names only (the text of a comment is someone else's, never shown here); nothing when the host said nothing.
 */
export function reviewLine(pr: PullRequestCard): { text: string; url?: string } | undefined {
  const r = pr.reviews;
  if (r === undefined || !prOpen(pr)) return undefined;
  const parts: string[] = [];
  if (r.unresolved !== undefined && r.unresolved > 0) {
    parts.push(`${plural(r.unresolved, "review thread", "review threads")} unresolved`);
  } else if (r.threads !== undefined && r.threads > 0) {
    parts.push(`${plural(r.threads, "review thread", "review threads")}, all resolved`);
  }
  const by = r.changes_requested_by ?? [];
  if (by.length > 0) {
    const names =
      by.length > 3 ? `${by.slice(0, 3).join(", ")} and ${by.length - 3} more` : by.join(", ");
    parts.push(`changes requested by ${names}`);
  }
  if (parts.length === 0) return undefined;
  const text = parts.join(" · ");
  const url = safeLink(r.url);
  return {
    text: text.charAt(0).toUpperCase() + text.slice(1),
    ...(url === undefined ? {} : { url }),
  };
}

export function ciBadge(pr: PullRequestCard): Badge {
  const ci = pr.ci;
  switch (ci.state) {
    case "passing":
      return { word: "CI passing", tone: "ok" };
    case "failing": {
      // The checks the step waits for; an optional red one is listed but not counted here.
      const counted = ci.failing.filter((c) => c.required).length;
      return {
        word: counted === 1 ? "CI failing: 1 check" : `CI failing: ${counted} checks`,
        tone: "bad",
      };
    }
    case "pending":
      return {
        word: ci.pending === 1 ? "CI running: 1 check" : `CI running: ${ci.pending} checks`,
        tone: "wait",
      };
    case "none":
      return { word: "No CI", tone: "off" };
    default:
      return { word: "CI unknown", tone: "off" };
  }
}

export function pullRequestRow(pr: PullRequestCard): PullRequestRow {
  const review = reviewBadge(pr);
  const conflicts = conflictBadge(pr);
  const line = reviewLine(pr);
  const url = safeLink(pr.url);
  return {
    key: `${pr.host}/${pr.repo}#${pr.number}`,
    label: `${pr.repo} #${pr.number}`,
    title: pr.title ?? `Pull request #${pr.number}`,
    ...(url === undefined ? {} : { url }),
    badges: [
      stateBadge(pr),
      ...(conflicts === undefined ? [] : [conflicts]),
      ...(review === undefined ? [] : [review]),
      ciBadge(pr),
    ],
    failing: pr.ci.failing.map((c) => {
      const link = safeLink(c.url);
      return { name: c.name, ...(link === undefined ? {} : { url: link }), required: c.required };
    }),
    ...(line === undefined ? {} : { review: line }),
    ...(pr.live
      ? {}
      : {
          note: `As the run last saw it: the code host could not be asked now${pr.problem ? ` (${pr.problem})` : ""}.`,
        }),
  };
}

export function sectionOf(view: RunPluginView): SectionView {
  return {
    key: `${view.plugin}:${view.id}`,
    title: view.title,
    by: `Plugin ${view.plugin}`,
    rows: view.data.pull_requests.map(pullRequestRow),
    empty:
      "No pull request yet: the run's pull request step opens one, and it shows here with its CI.",
  };
}

/** How often the sections of a run that goes on are read again: CI moves meanwhile. */
export const VIEWS_LIVE_MS = 15_000;
/**
 * How often they are read once the run is over, while a pull request of it is still open: a merge or a close on the
 * code host shows without a reload. The node keeps the host's answers for half a minute, so a shorter wait would read
 * the same answer again.
 */
export const VIEWS_AFTER_MS = 30_000;

/** Whether a pull request can still change on the code host: a merged or closed one stays as it is. */
export const prOpen = (pr: PullRequestCard): boolean => pr.state === "open" || pr.state === "draft";

/**
 * When the sections are read again, or never (`undefined`): while the run goes, and after it while one of its pull
 * requests is open. A read that failed (`views` absent) is tried again at the slower pace.
 */
export function viewsRefreshMs(
  views: RunPluginView[] | undefined,
  live: boolean,
): number | undefined {
  if (live) return VIEWS_LIVE_MS;
  if (views === undefined) return VIEWS_AFTER_MS;
  return views.some((v) => v.data.pull_requests.some(prOpen)) ? VIEWS_AFTER_MS : undefined;
}

/** A pull request in the head of a run's feed: its number and the one word that matters most now. */
export interface PullRequestChip {
  key: string;
  /** `#12`. */
  label: string;
  word: string;
  tone: Tone;
  /** The whole line on hover: `acme/app #12 · Open · CI passing`. */
  title: string;
  url?: string;
}

/** The chip of a pull request: merged or closed says so; an open one says its CI when that is red or running. */
export function prChip(pr: PullRequestCard): PullRequestChip {
  const row = pullRequestRow(pr);
  const state = stateBadge(pr);
  const ci = ciBadge(pr);
  const lead =
    prOpen(pr) && (pr.ci.state === "failing" || pr.ci.state === "pending")
      ? { word: ci.tone === "bad" ? "CI failing" : "CI running", tone: ci.tone }
      : state;
  return {
    key: row.key,
    label: `#${pr.number}`,
    word: lead.word,
    tone: lead.tone,
    title: [row.label, ...row.badges.map((b) => b.word)].join(" · "),
    ...(row.url === undefined ? {} : { url: row.url }),
  };
}

/** Every pull request of a run's sections, once each, for the head of its feed. */
export function prChips(views: RunPluginView[] | undefined): PullRequestChip[] {
  const seen = new Set<string>();
  const out: PullRequestChip[] = [];
  for (const v of views ?? []) {
    for (const pr of v.data.pull_requests) {
      const chip = prChip(pr);
      if (seen.has(chip.key)) continue;
      seen.add(chip.key);
      out.push(chip);
    }
  }
  return out;
}
