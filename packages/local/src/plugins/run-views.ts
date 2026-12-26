/**
 * The views of plugins in a run's card (plugin api part 10, the slice the GitHub plugin needs): the `run.section`
 * views of the plugins whose steps the run's pipeline uses, each with its data. For the `pull_request` block that is
 * the pull requests the plugin's tools answered in the run (its journal), brought up to date from the code host: the
 * state, the review and the CI of each one now, not only as the run last saw them. What the host cannot answer stays as
 * the journal has it, marked so.
 */
import {
  type CheckRun,
  type JournalRecord,
  type PullRequest,
  parseRemoteUrl,
} from "@kodel-ai/pipeline-core";
import {
  journaledPullRequests,
  liveCard,
  type PluginManifest,
  type PullRequestCard,
  type RunPluginView,
  repoRefOf,
  runSectionViews,
} from "@kodel-ai/pipeline-core/plugins";
import { readProjectIdentity } from "../project-identity";
import { projectRemote } from "../project-remote";
import { type OpenedCodeHost, openCodeHost } from "./code-host";
import type { PullRequestReader } from "./merge-watch";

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
  /** The project's repositories (`host/owner/name`); read from its catalog and checkout when absent. */
  repositories?: Set<string>;
}

interface Kept {
  at: number;
  pr: PullRequest | undefined;
  checks: { checks: CheckRun[]; required_known: boolean } | undefined;
  problem?: string;
}

/** The most answers kept: the oldest go first. */
export const RUN_VIEW_KEPT_MAX = 500;
const kept = new Map<string, Kept>();
/** The asks under way: a second reader of the same pull request waits for the first one's answer. */
const asking = new Map<string, Promise<Kept>>();

/** How many answers are kept now (for tests). */
export const keptAnswers = (): number => kept.size;

function keep(key: string, value: Kept): void {
  kept.delete(key);
  kept.set(key, value);
  while (kept.size > RUN_VIEW_KEPT_MAX) {
    const oldest = kept.keys().next().value;
    if (oldest === undefined) break;
    kept.delete(oldest);
  }
}

/**
 * The repositories of the project, by `host/owner/name`: a pull request of another one is not asked about with the
 * person's sign-in, whatever a plugin's tool answered.
 */
async function projectRepositories(o: RunViewsInput): Promise<Set<string>> {
  const urls: string[] = [];
  const identity = await readProjectIdentity(o.root, o.env ?? process.env).catch(() => undefined);
  for (const r of identity?.repositories ?? []) if (r.clone_url) urls.push(r.clone_url);
  const main = await projectRemote(o.root, o.env ?? process.env);
  if (main !== undefined) urls.push(main);
  const out = new Set<string>();
  for (const url of urls) {
    const p = parseRemoteUrl(url);
    if (p !== undefined) out.add(`${p.host}/${p.path}`.toLowerCase());
  }
  return out;
}

/** The views of a run's card, each with its data. */
export async function runPluginViews(o: RunViewsInput): Promise<RunPluginView[]> {
  const all = runSectionViews(o.manifests, o.kinds);
  // A screen needs nothing read: the window opens it itself, beside the run's agent.
  const screens: RunPluginView[] = all
    .filter((v) => v.view.builtin === "live_screen")
    .map(({ plugin, view }) => ({
      plugin,
      id: view.name,
      placement: "run.section",
      title: view.title ?? plugin,
      block: "live_screen",
      data: { pull_requests: [] },
    }));
  const shown = all.filter((v) => v.view.builtin === "pull_request");
  if (shown.length === 0) return screens;
  const ours = o.repositories ?? (await projectRepositories(o));
  // One code host for each repository of this read: its process is started once, not once per pull request.
  const hosts = new Map<string, Promise<OpenedCodeHost | undefined>>();
  const hostOf = (remoteUrl: string) => {
    let h = hosts.get(remoteUrl);
    if (h === undefined) {
      h = (
        o.openHost ??
        ((url: string) =>
          openCodeHost({
            base: o.base,
            projectRoot: o.root,
            remoteUrl: url,
            ...(o.env === undefined ? {} : { env: o.env }),
          }))
      )(remoteUrl).catch(() => undefined);
      hosts.set(remoteUrl, h);
    }
    return h;
  };
  try {
    const views: RunPluginView[] = [];
    for (const { plugin, view } of shown) {
      const cards = journaledPullRequests(o.journal, plugin);
      views.push({
        plugin,
        id: view.name,
        placement: "run.section",
        title: view.title ?? plugin,
        block: "pull_request",
        data: { pull_requests: await Promise.all(cards.map((c) => fresh(o, c, ours, hostOf))) },
      });
    }
    return [...views, ...screens];
  } finally {
    for (const h of hosts.values()) await (await h)?.close().catch(() => undefined);
  }
}

/** A card as the code host has its pull request now; the journal's own when the host cannot say. */
async function fresh(
  o: RunViewsInput,
  card: PullRequestCard,
  ours: Set<string>,
  hostOf: (remoteUrl: string) => Promise<OpenedCodeHost | undefined>,
): Promise<PullRequestCard> {
  if (!ours.has(`${card.host}/${card.repo}`.toLowerCase())) {
    return { ...card, live: false, problem: "it is not a repository of this project" };
  }
  const now = (o.now ?? Date.now)();
  const key = `${o.root}\n${card.host}/${card.repo}#${card.number}`;
  let got = kept.get(key);
  if (got === undefined || now - got.at > RUN_VIEW_TTL_MS) {
    let pending = asking.get(key);
    if (pending === undefined) {
      pending = ask(o, card, hostOf)
        .catch(
          (e: unknown): Kept => ({
            at: 0,
            pr: undefined,
            checks: undefined,
            problem: e instanceof Error ? e.message : String(e),
          }),
        )
        .then((answer) => {
          answer.at = now;
          keep(key, answer);
          return answer;
        })
        .finally(() => asking.delete(key));
      asking.set(key, pending);
    }
    got = await pending;
  }
  if (got.pr === undefined) {
    return { ...card, live: false, problem: got.problem ?? "the code host does not know it" };
  }
  return liveCard(card, got.pr, got.checks);
}

async function ask(
  o: RunViewsInput,
  card: PullRequestCard,
  hostOf: (remoteUrl: string) => Promise<OpenedCodeHost | undefined>,
): Promise<Kept> {
  const host = await hostOf(`https://${card.host}/${card.repo}.git`);
  if (host === undefined) {
    return { at: 0, pr: undefined, checks: undefined, problem: `nothing serves ${card.host}` };
  }
  const call = { signal: AbortSignal.timeout(o.timeoutMs ?? 15_000) };
  const repo = repoRefOf(card);
  // The card alone asks how the review stands: its answer is kept a while (`RUN_VIEW_TTL_MS`).
  const pr = await host.getPr(repo, card.number, { ...call, reviews: true });
  if (pr === undefined) return { at: 0, pr: undefined, checks: undefined };
  return { at: 0, pr, checks: await host.checks(repo, pr.head_sha, call) };
}

/**
 * Reads where the pull requests a run left open stand now, for one look of the node's watch of merges
 * (`merge-watch.ts`): the project's repositories are read once and one code host is opened per remote, all closed by
 * `close`. A pull request of a repository that is not the project's is never asked about (never with the person's
 * sign-in): it reads `undefined`, as does one the code host cannot be asked about.
 */
export function pullRequestReader(
  o: Pick<RunViewsInput, "root" | "base" | "env" | "openHost" | "timeoutMs" | "repositories">,
): PullRequestReader {
  let ours: Promise<Set<string>> | undefined;
  const hosts = new Map<string, Promise<OpenedCodeHost | undefined>>();
  const open =
    o.openHost ??
    ((remoteUrl: string) =>
      openCodeHost({
        base: o.base,
        projectRoot: o.root,
        remoteUrl,
        ...(o.env === undefined ? {} : { env: o.env }),
      }));
  return {
    async read(pr) {
      ours ??=
        o.repositories === undefined
          ? projectRepositories(o as RunViewsInput)
          : Promise.resolve(o.repositories);
      if (!(await ours).has(`${pr.host}/${pr.repo}`.toLowerCase())) return undefined;
      const url = `https://${pr.host}/${pr.repo}.git`;
      let opening = hosts.get(url);
      if (opening === undefined) {
        opening = open(url).catch(() => undefined);
        hosts.set(url, opening);
      }
      const host = await opening;
      if (host === undefined) return undefined;
      const [owner, name] = pr.repo.split("/") as [string, string];
      const got = await host.getPr({ host: pr.host, owner, name }, pr.number, {
        signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
      });
      return got?.state;
    },
    async close() {
      for (const opening of hosts.values()) await (await opening)?.close().catch(() => undefined);
      hosts.clear();
    },
  };
}
