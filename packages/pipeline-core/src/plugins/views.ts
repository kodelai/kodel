/**
 * The places of plugins in the window, as far as this kodel shows them: a section of a run (`run_sections`) drawn by a
 * component of the window itself (`builtin: pull_request`). An entry this kodel does not know is not shown (the
 * manifest marks it `disabled`), and a page (`html`) waits for the plugin's frames. Pure: the node gathers the run's
 * journal and asks the code host.
 */
import type { CheckRun, PullRequest, RepoRef, ReviewDecision, ReviewSummary } from "../code";
import { GREEN_CONCLUSIONS } from "../code-checks";
import type { PluginManifest } from "./manifest";
import type { PluginPlace } from "./manifest-v2";

/** The placements and blocks the window draws today: the rest of `ui.views` waits for part 10. */
export const SHOWN_PLACEMENTS = ["run.section"] as const;
export const SHOWN_BLOCKS = ["pull_request", "live_screen"] as const;

/** The state of a pull request as the person reads it: a draft is not "open" to them. */
export type PullRequestCardState = "draft" | "open" | "merged" | "closed";

/**
 * What CI says of the pull request's head, counted as `ci_green` counts it: the checks the branch requires (every
 * check when it requires none, or when the host cannot say which).
 */
export interface CiSummary {
  state: "pending" | "passing" | "failing" | "none" | "unknown";
  /** How many checks the head has. */
  total: number;
  /** The checks that failed, by name, with their page; `required: false` for one the state does not count. */
  failing: { name: string; url?: string; required: boolean }[];
  /** The counted checks that have not finished. */
  pending: number;
}

/** A link the window may open: http or https only (a check's page comes from outside, `javascript:` included). */
export function safeLink(url: unknown): string | undefined {
  if (typeof url !== "string" || url.length > 2048) return undefined;
  try {
    const u = new URL(url);
    return u.protocol === "https:" || u.protocol === "http:" ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** A pull request of a run, as its card shows it. */
export interface PullRequestCard {
  /** `owner/name`. */
  repo: string;
  host: string;
  number: number;
  url: string;
  title?: string;
  state: PullRequestCardState;
  review?: ReviewDecision;
  /** The review in counts and names, as the code host says it now (never the text of a comment). */
  reviews?: ReviewSummary;
  /**
   * Whether the pull request merges into its base without conflicts, as the code host says it now: `false` is a
   * conflict, `null` the host has not worked it out yet; absent on a card the host was not asked for.
   */
  mergeable?: boolean | null;
  base?: string;
  branch?: string;
  head_sha?: string;
  ci: CiSummary;
  /** Read from the code host now; false: as the run's journal last saw it (the host could not be asked). */
  live: boolean;
  /** Why the host could not be asked, when `live` is false. */
  problem?: string;
}

/** The data of a `pull_request` block. */
export interface PullRequestBlockData {
  pull_requests: PullRequestCard[];
}

/** One view of a plugin in a run's card, with its data (the envelope of part 10 grows from this one). */
export interface RunPluginView {
  plugin: string;
  id: string;
  placement: (typeof SHOWN_PLACEMENTS)[number];
  title: string;
  /**
   * `live_screen`: the screen of the plugin's sidecar beside the run's agent, opened by the window itself (a WebSocket
   * of the node); its `data` holds no pull request.
   */
  block: (typeof SHOWN_BLOCKS)[number];
  data: PullRequestBlockData;
}

/**
 * The sections of the plugins a run shows: a `run_sections` entry with a component this kodel draws, of a plugin whose
 * kinds of steps the run's pipeline uses (`when.step_kinds`), or of any plugin the run has when it names no `when`.
 */
export function runSectionViews(
  manifests: readonly PluginManifest[],
  kinds: readonly string[],
): { plugin: string; view: PluginPlace }[] {
  const out: { plugin: string; view: PluginPlace }[] = [];
  for (const m of manifests) {
    for (const view of m.run_sections ?? []) {
      if (view.disabled !== undefined) continue;
      if (view.builtin === undefined || !(SHOWN_BLOCKS as readonly string[]).includes(view.builtin))
        continue;
      const wanted = view.when?.step_kinds;
      // A screen is beside the agent of any run of the project: the plugin's tools, not its steps, are its reason.
      const used =
        view.builtin === "live_screen" ||
        (wanted === undefined
          ? kinds.some((k) => k.startsWith(`${m.id}.`))
          : wanted.some((k) => kinds.includes(k)));
      if (used) out.push({ plugin: m.id, view });
    }
  }
  return out;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown, max = 512): string | undefined =>
  typeof v === "string" && v !== "" ? v.slice(0, max) : undefined;

/** A pull request a plugin's tool answered (`{ pull_request: {…} }`), as the journal keeps it; undefined if none. */
function journaledPr(result: unknown): PullRequestCard | undefined {
  const pr = isRecord(result) ? result.pull_request : undefined;
  if (!isRecord(pr)) return undefined;
  const repo = text(pr.repo, 200);
  const host = text(pr.host, 255);
  const url = text(pr.url, 2048);
  const number = pr.number;
  if (
    repo === undefined ||
    !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) ||
    repo.split("/").some((part) => part === "." || part === "..") ||
    host === undefined ||
    url === undefined ||
    !/^https:\/\//.test(url) ||
    safeLink(url) === undefined ||
    typeof number !== "number" ||
    !Number.isInteger(number) ||
    number < 1
  ) {
    return undefined;
  }
  const state =
    pr.state === "merged" || pr.state === "closed"
      ? pr.state
      : pr.draft === true
        ? "draft"
        : "open";
  const card: PullRequestCard = {
    repo,
    host,
    number,
    url,
    state,
    ci: { state: "unknown", total: 0, failing: [], pending: 0 },
    live: false,
  };
  const title = text(pr.title);
  if (title !== undefined) card.title = title;
  if (
    pr.review === "approved" ||
    pr.review === "changes_requested" ||
    pr.review === "review_required"
  )
    card.review = pr.review;
  const base = text(pr.base, 255);
  if (base !== undefined) card.base = base;
  const branch = text(pr.branch, 255);
  if (branch !== undefined) card.branch = branch;
  if (typeof pr.head_sha === "string" && /^[0-9a-f]{40}$/.test(pr.head_sha))
    card.head_sha = pr.head_sha;
  return card;
}

/**
 * The pull requests a plugin's tools answered in a run, newest answer of each first seen order kept: what the run's
 * journal holds of them (`plugin_call` with a `result`).
 */
export function journaledPullRequests(
  records: readonly { event: string; [field: string]: unknown }[],
  plugin: string,
): PullRequestCard[] {
  const found = new Map<string, PullRequestCard>();
  for (const r of records) {
    if (r.event !== "plugin_call" || r.plugin !== plugin || r.call !== "tool" || r.ok !== true)
      continue;
    const pr = journaledPr(r.result);
    if (pr === undefined) continue;
    const key = `${pr.host}/${pr.repo}#${pr.number}`;
    // The latest answer of a pull request is what it is now: a field it leaves out (a review taken back) is gone.
    found.set(key, pr);
  }
  return [...found.values()];
}

/** The repository of a card, as the code host contract names it. */
export const repoRefOf = (card: PullRequestCard): RepoRef => {
  const [owner, name] = card.repo.split("/") as [string, string];
  return { host: card.host, owner, name };
};

/** What CI says of a head, from its checks, counted as `ci_green { require: required }` counts them. */
export function ciSummaryOf(checks: readonly CheckRun[], requiredKnown = true): CiSummary {
  const narrowed = requiredKnown && checks.some((c) => c.required);
  const counts = (c: CheckRun) => (narrowed ? c.required : true);
  const red = (c: CheckRun) =>
    c.status === "completed" && !GREEN_CONCLUSIONS.includes(c.conclusion ?? "");
  const failing = checks.filter(red).map((c) => {
    const url = safeLink(c.url);
    return {
      name: c.name.slice(0, 255),
      ...(url === undefined ? {} : { url }),
      required: counts(c),
    };
  });
  // The counted ones first: they are what keeps the step from closing.
  failing.sort((a, b) => Number(b.required) - Number(a.required));
  const counted = checks.filter(counts);
  const pending = counted.filter((c) => c.status !== "completed").length;
  return {
    state:
      checks.length === 0
        ? "none"
        : counted.some(red)
          ? "failing"
          : pending > 0
            ? "pending"
            : "passing",
    total: checks.length,
    failing,
    pending,
  };
}

/** A card brought up to date from the code host: its pull request now and the checks of its head. */
export function liveCard(
  card: PullRequestCard,
  pr: PullRequest,
  checks: { checks: readonly CheckRun[]; required_known: boolean } | undefined,
): PullRequestCard {
  const out: PullRequestCard = {
    ...card,
    url: (/^https:\/\//.test(pr.url) ? safeLink(pr.url) : undefined) ?? card.url,
    state: pr.state === "open" ? (pr.draft ? "draft" : "open") : pr.state,
    base: pr.base_ref,
    branch: pr.head_ref,
    head_sha: pr.head_sha,
    ci: checks === undefined ? card.ci : ciSummaryOf(checks.checks, checks.required_known),
    live: true,
  };
  if (pr.title !== undefined) out.title = pr.title;
  if (pr.review !== undefined) out.review = pr.review;
  else delete out.review;
  if (pr.reviews !== undefined) out.reviews = pr.reviews;
  else delete out.reviews;
  out.mergeable = pr.mergeable;
  delete out.problem;
  return out;
}
