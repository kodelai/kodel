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
  const url = safeLink(pr.url);
  return {
    key: `${pr.host}/${pr.repo}#${pr.number}`,
    label: `${pr.repo} #${pr.number}`,
    title: pr.title ?? `Pull request #${pr.number}`,
    ...(url === undefined ? {} : { url }),
    badges: [stateBadge(pr), ...(review === undefined ? [] : [review]), ciBadge(pr)],
    failing: pr.ci.failing.map((c) => {
      const link = safeLink(c.url);
      return { name: c.name, ...(link === undefined ? {} : { url: link }), required: c.required };
    }),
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
