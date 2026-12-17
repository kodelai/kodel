/**
 * The views of plugins in a run's card (plugin api part 10, the slice the GitHub plugin needs): the `run.section`
 * views of the plugins whose steps the run's pipeline uses, each with its data. For the `pull_request` block that is
 * the pull requests the plugin's tools answered in the run (its journal), brought up to date from the code host: the
 * state, the review and the CI of each one now, not only as the run last saw them. What the host cannot answer stays as
 * the journal has it, marked so.
 */
import type { CheckRun, JournalRecord, PullRequest } from "@kodel-ai/pipeline-core";
import {
  journaledPullRequests,
  liveCard,
  type PluginManifest,
  type PullRequestCard,
  type RunPluginView,
  repoRefOf,
  runSectionViews,
} from "@kodel-ai/pipeline-core/plugins";
import { type OpenedCodeHost, openCodeHost } from "./code-host";

/** How long the code host's answer about a pull request is kept: a card read every few seconds asks it less. */
export const RUN_VIEW_TTL_MS = 30_000;

export interface RunViewsInput {
  /** The project's checkout and the state base: where the code host of a repository is found. */
  root: string;
  base: string;
  env?: NodeJS.ProcessEnv;
  /** The plugins of the project whose kinds of steps a pipeline may use (`loadPluginSteps`). */
  manifests: readonly PluginManifest[];
  /** The kinds of the steps of the run's pinned pipeline. */
  kinds: readonly string[];
  /** The run's journal. */
  journal: readonly JournalRecord[];
  /** The code host of a remote; `openCodeHost` by default. */
  openHost?: (remoteUrl: string) => Promise<OpenedCodeHost | undefined>;
  now?: () => number;
  /** Each call of the code host is bounded by it. */
  timeoutMs?: number;
}

interface Kept {
  at: number;
  pr: PullRequest | undefined;
  checks: CheckRun[] | undefined;
  problem?: string;
}

const kept = new Map<string, Kept>();

/** The views of a run's card, each with its data. */
export async function runPluginViews(o: RunViewsInput): Promise<RunPluginView[]> {
  const views: RunPluginView[] = [];
  for (const { plugin, view } of runSectionViews(o.manifests, o.kinds)) {
    if (view.block !== "pull_request") continue;
    const cards = journaledPullRequests(o.journal, plugin);
    views.push({
      plugin,
      id: view.id,
      placement: "run.section",
      title: view.title ?? plugin,
      block: "pull_request",
      data: { pull_requests: await Promise.all(cards.map((c) => fresh(o, c))) },
    });
  }
  return views;
}

/** A card as the code host has its pull request now; the journal's own when the host cannot say. */
async function fresh(o: RunViewsInput, card: PullRequestCard): Promise<PullRequestCard> {
  const now = (o.now ?? Date.now)();
  const key = `${o.root}\n${card.host}/${card.repo}#${card.number}`;
  let got = kept.get(key);
  if (got === undefined || now - got.at > RUN_VIEW_TTL_MS) {
    got = await ask(o, card).catch((e: unknown) => ({
      at: now,
      pr: undefined,
      checks: undefined,
      problem: e instanceof Error ? e.message : String(e),
    }));
    got.at = now;
    kept.set(key, got);
  }
  if (got.pr === undefined) {
    return { ...card, live: false, problem: got.problem ?? "the code host does not know it" };
  }
  return liveCard(card, got.pr, got.checks);
}

async function ask(o: RunViewsInput, card: PullRequestCard): Promise<Kept> {
  const remoteUrl = `https://${card.host}/${card.repo}.git`;
  const host = await (
    o.openHost ??
    ((url: string) =>
      openCodeHost({
        base: o.base,
        projectRoot: o.root,
        remoteUrl: url,
        ...(o.env === undefined ? {} : { env: o.env }),
      }))
  )(remoteUrl);
  if (host === undefined) {
    return { at: 0, pr: undefined, checks: undefined, problem: `nothing serves ${card.host}` };
  }
  const call = { signal: AbortSignal.timeout(o.timeoutMs ?? 15_000) };
  try {
    const repo = repoRefOf(card);
    const pr = await host.getPr(repo, card.number, call);
    if (pr === undefined) return { at: 0, pr: undefined, checks: undefined };
    const checks = (await host.checks(repo, pr.head_sha, call)).checks;
    return { at: 0, pr, checks };
  } finally {
    await host.close().catch(() => undefined);
  }
}
