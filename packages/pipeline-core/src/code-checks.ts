/**
 * The engine's own checks of the code host (part 7 of the plugin api): "the pull request of the run's branch is open, goes
 * into the expected base and points at the run's `HEAD`" (`pr_current`) and "the checks of the code host on `HEAD` are
 * green" (`ci_green`). They speak only the code host contract (`code.ts`), so every plugin with a `code` surface gets
 * them, and they read `HEAD` of the run's working copy from the node, never from the agent or a plugin. The rules are
 * pure functions of what the host gathered; the host asks the code host and waits.
 */

import { z } from "zod/v3";
import type { CheckVerdict } from "./checks";
import type { CheckRun, PullRequest } from "./code";
import type { CheckHandler } from "./registry";

/** The conclusions of a check of the code host that count as green. */
export const GREEN_CONCLUSIONS: readonly string[] = ["success", "neutral", "skipped"];

/** How long `ci_green` waits for the checks of `HEAD` to finish, by default and at most (seconds). */
export const CI_GREEN_WAIT_S = { default: 2700, max: 6 * 3600 } as const;
/** How long `ci_green` waits for a first check of `HEAD` before it says there is none (seconds). */
export const CI_GREEN_NO_CHECKS_S = 180;

const nonEmpty = z.string().min(1);

export const prCurrentCheck: CheckHandler = {
  kind: "pr_current",
  boundTo: "commit",
  feature: "code",
  long: true,
  shape: {
    base: nonEmpty
      .optional()
      .describe(
        "The branch the pull request must go into; the run's base branch, else the repository's default branch, if absent.",
      ),
    require_clean: z
      .boolean()
      .optional()
      .describe("The run's working copy has nothing uncommitted; true if absent."),
  },
};

export const ciGreenCheck: CheckHandler = {
  kind: "ci_green",
  boundTo: "commit",
  feature: "code",
  long: true,
  shape: {
    require: z
      .enum(["required", "all"])
      .optional()
      .describe(
        "Which checks must be green: those the branch requires (every check when it requires none), or all; required if absent.",
      ),
    no_ci: z
      .enum(["pass", "fail"])
      .optional()
      .describe(
        "What a head with no check at all comes to; fail if absent (a commit that skips CI does not pass it).",
      ),
    wait_s: z
      .number()
      .int()
      .positive()
      .max(CI_GREEN_WAIT_S.max)
      .optional()
      .describe(`Seconds to wait for the checks to finish; ${CI_GREEN_WAIT_S.default} if absent.`),
  },
};

/** What the node found for `pr_current`: the pull request of the run's branch (if any) and the working copy. */
export interface PrCurrentFacts {
  branch: string;
  /** The base the pull request must go into. */
  base: string;
  /** `HEAD` of the run's working copy, read by the node. */
  head: string;
  /** The working copy has nothing uncommitted. */
  clean: boolean;
  pr?: PullRequest;
}

/** The facts a check of the code host keeps with its verdict: the pull request as the window shows it. */
export interface CodeCheckFacts {
  pr?: {
    number: number;
    url: string;
    head_sha: string;
    base: string;
    draft: boolean;
    mergeable: boolean | null;
  };
  head?: string;
  checks?: { name: string; status: string; conclusion?: string; required: boolean; url?: string }[];
}

export type CodeCheckVerdict = CheckVerdict & { facts: CodeCheckFacts };

const short = (sha: string) => sha.slice(0, 12);

/** The verdict of `pr_current` on what the node found. */
export function judgePrCurrent(
  f: PrCurrentFacts,
  params: Record<string, unknown>,
): CodeCheckVerdict {
  const facts: CodeCheckFacts = { head: f.head };
  const fail = (reason: string): CodeCheckVerdict => ({ passed: false, reason, facts });
  if (params.require_clean !== false && !f.clean) {
    return fail("the run's working copy has uncommitted changes: commit them, the node pushes");
  }
  const pr = f.pr;
  if (pr === undefined) {
    return fail(`the branch ${f.branch} has no open pull request`);
  }
  facts.pr = prFacts(pr);
  if (pr.state !== "open") return fail(`pull request #${pr.number} is ${pr.state}, not open`);
  if (pr.head_ref !== f.branch) {
    return fail(`pull request #${pr.number} is of the branch ${pr.head_ref}, not ${f.branch}`);
  }
  if (pr.base_ref !== f.base) {
    return fail(`pull request #${pr.number} goes into ${pr.base_ref}, not into ${f.base}`);
  }
  if (pr.head_sha !== f.head) {
    return fail(
      `pull request #${pr.number} points at ${short(pr.head_sha)}, the run's HEAD is ${short(f.head)}: push the run's HEAD`,
    );
  }
  if (pr.mergeable === false) return { ...conflictVerdict(pr), facts };
  return { passed: true, reason: "", facts };
}

/** The pull request as a verdict's facts keep it. */
const prFacts = (pr: PullRequest): NonNullable<CodeCheckFacts["pr"]> => ({
  number: pr.number,
  url: pr.url,
  head_sha: pr.head_sha,
  base: pr.base_ref,
  draft: pr.draft,
  mergeable: pr.mergeable,
});

/** Whether a check failed because the pull request does not merge into its base (`facts.pr.mergeable === false`). */
export const isConflictFailure = (facts: unknown): boolean =>
  typeof facts === "object" &&
  facts !== null &&
  typeof (facts as { pr?: unknown }).pr === "object" &&
  (facts as { pr: { mergeable?: unknown } | null }).pr?.mergeable === false;

const conflictVerdict = (pr: PullRequest): CodeCheckVerdict => ({
  passed: false,
  reason:
    `pull request #${pr.number} does not merge into ${pr.base_ref}: it conflicts with it, and the code host runs no CI on it until it merges. ` +
    `Bring ${pr.base_ref} into the run's branch, resolve the conflicts, commit and push`,
  facts: { head: pr.head_sha, pr: prFacts(pr) },
});

/**
 * The verdict of a check on a pull request that does not merge into its base, or `undefined` when it merges (or the
 * code host has not said yet). Named first: a conflicted pull request gets no CI, so "no check ran" would send the
 * agent to logs that cannot exist (e2e F27).
 */
export function judgeConflict(pr: PullRequest | undefined): CodeCheckVerdict | undefined {
  return pr !== undefined && pr.state === "open" && pr.mergeable === false
    ? conflictVerdict(pr)
    : undefined;
}

/** Where the checks of a head stand: still going (wait and ask again), or a verdict. */
export type CiJudgement = { pending: true; facts: CodeCheckFacts } | CodeCheckVerdict;

/**
 * The verdict of `ci_green` on the checks of `head` as the code host answers now. `waitedS` is how long the node has
 * waited for a first check: with none after `CI_GREEN_NO_CHECKS_S`, the head has no CI.
 */
export function judgeCiGreen(
  head: string,
  answer: { checks: CheckRun[]; required_known: boolean },
  params: Record<string, unknown>,
  waitedS: number,
): CiJudgement {
  const { checks, required_known } = answer;
  // A branch that requires nothing does not make a red check green: with no check required, every check is.
  const narrowed = params.require !== "all" && required_known && checks.some((c) => c.required);
  const counts = (c: CheckRun) => (narrowed ? c.required : true);
  const facts: CodeCheckFacts = {
    head,
    checks: checks.map((c) => ({
      name: c.name,
      status: c.status,
      ...(c.conclusion === undefined ? {} : { conclusion: c.conclusion }),
      required: counts(c),
      ...(c.url === undefined ? {} : { url: c.url }),
    })),
  };
  if (checks.length === 0) {
    // A shorter wait of the check bounds the wait for a first check too, so `no_ci` is reachable.
    const firstWaitS = Math.min(
      CI_GREEN_NO_CHECKS_S,
      typeof params.wait_s === "number" ? params.wait_s : CI_GREEN_WAIT_S.default,
    );
    if (waitedS < firstWaitS) return { pending: true, facts };
    return params.no_ci === "pass"
      ? { passed: true, reason: "", facts }
      : { passed: false, reason: `no check ran on ${short(head)}`, facts };
  }
  const counted = checks.filter(counts);
  if (counted.some((c) => c.status !== "completed")) return { pending: true, facts };
  const red = counted.filter((c) => !GREEN_CONCLUSIONS.includes(c.conclusion ?? ""));
  if (red.length === 0) return { passed: true, reason: "", facts };
  return {
    passed: false,
    reason:
      `checks failed on ${short(head)}: ${red.map((c) => `${c.name} (${c.conclusion ?? "?"})`).join(", ")}. ` +
      "Read their logs (pipeline_ci_logs), fix the cause and commit",
    facts,
  };
}
