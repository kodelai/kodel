/**
 * The data of a plugin's section in a run's card (plugin api part 10, the `pull_request` block): the pull requests
 * the GitHub plugin's tools answered in the run, brought up to date from the code host (state, review, CI with the
 * failing checks), kept half a minute, and shown as the journal had them when the host cannot be asked.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { CheckRun, JournalRecord, PullRequest } from "@kodel-ai/pipeline-core";
import { parseManifest } from "@kodel-ai/pipeline-core/plugins";
import type { OpenedCodeHost } from "../src";
import {
  keptAnswers,
  pullRequestReader,
  RUN_VIEW_KEPT_MAX,
  RUN_VIEW_TTL_MS,
  runPluginViews,
} from "../src/plugins/run-views";

const github = parseManifest(
  readFileSync(new URL("../../../plugins/github/kodel-plugin.json", import.meta.url), "utf8"),
  { bundled: true },
);
const SHA = "a".repeat(40);
const OURS = new Set(["github.com/acme/app"]);

const record = (
  n: number,
  result: unknown,
  extra: Record<string, unknown> = {},
): JournalRecord => ({
  v: 1 as never,
  id: `id-${n}`,
  epoch: 1,
  seq: n,
  ts: n,
  event: "plugin_call",
  plugin: "github",
  call: "tool",
  name: "pr_open",
  ok: true,
  result,
  ...extra,
});

const opened = (n: number) =>
  record(n, {
    pull_request: {
      repo: "acme/app",
      host: "github.com",
      number: 7,
      url: "https://github.com/acme/app/pull/7",
      title: "Add X",
      state: "open",
      draft: true,
    },
  });

function fakeHost(state: {
  pr: PullRequest | undefined;
  checks: CheckRun[];
  asked: string[];
  fail?: string;
  /** Whether each `getPr` asked for the review summary. */
  reviews?: boolean[];
}) {
  return async (remote: string): Promise<OpenedCodeHost | undefined> => {
    state.asked.push(remote);
    return {
      contract: 2,
      plugin: "github",
      close: async () => {},
      getPr: async (_repo: unknown, _n: number, o: { reviews?: boolean }) => {
        state.reviews?.push(o.reviews === true);
        if (state.fail) throw new Error(state.fail);
        return state.pr;
      },
      checks: async () => ({ checks: state.checks, required_known: true }),
    } as unknown as OpenedCodeHost;
  };
}

describe("papi13 the run card's pull requests", () => {
  test("papi13_views_route_data_is_the_hosts_state_review_and_ci", async () => {
    const state = {
      pr: {
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        head_sha: SHA,
        head_ref: "kodel/r-1",
        base_ref: "main",
        draft: false,
        state: "open",
        mergeable: true,
        title: "Add X",
        review: "changes_requested",
      } as PullRequest,
      checks: [
        {
          id: "1",
          name: "test",
          status: "completed",
          conclusion: "failure",
          required: true,
          url: "https://github.com/acme/app/runs/1",
        },
        { id: "2", name: "lint", status: "completed", conclusion: "success", required: false },
      ] as CheckRun[],
      asked: [] as string[],
      reviews: [] as boolean[],
    };
    let now = 1_000;
    const input = {
      root: "/p-1",
      base: "/state",
      repositories: OURS,
      manifests: [github],
      kinds: ["agent", "github.pr"],
      journal: [opened(1), record(2, { pull_request: null }, { name: "pr_get" })],
      openHost: fakeHost(state),
      now: () => now,
    };
    const [view] = await runPluginViews(input);
    // The card asks the host how the review stands as well.
    expect(state.reviews).toEqual([true]);
    expect(view).toMatchObject({
      plugin: "github",
      id: "pr",
      placement: "run.section",
      title: "Pull requests",
      block: "pull_request",
    });
    expect(view?.data.pull_requests).toEqual([
      {
        repo: "acme/app",
        host: "github.com",
        number: 7,
        url: "https://github.com/acme/app/pull/7",
        title: "Add X",
        state: "open",
        review: "changes_requested",
        mergeable: true,
        base: "main",
        branch: "kodel/r-1",
        head_sha: SHA,
        ci: {
          state: "failing",
          total: 2,
          failing: [{ name: "test", url: "https://github.com/acme/app/runs/1", required: true }],
          pending: 0,
        },
        live: true,
      },
    ]);
    expect(state.asked).toEqual(["https://github.com/acme/app.git"]);
    // Read again within the half minute: the host is not asked again.
    state.pr = { ...state.pr, state: "merged" } as PullRequest;
    expect((await runPluginViews(input))[0]?.data.pull_requests[0]?.state).toBe("open");
    expect(state.asked).toHaveLength(1);
    now += RUN_VIEW_TTL_MS + 1;
    expect((await runPluginViews(input))[0]?.data.pull_requests[0]?.state).toBe("merged");
  });

  test("papi13_a_host_that_cannot_answer_leaves_the_journals_card", async () => {
    const state = {
      pr: undefined,
      checks: [],
      asked: [] as string[],
      fail: "GitHub cannot be reached",
    };
    const [view] = await runPluginViews({
      root: "/p-2",
      base: "/state",
      repositories: OURS,
      manifests: [github],
      kinds: ["github.pr"],
      journal: [opened(1)],
      openHost: fakeHost(state),
    });
    expect(view?.data.pull_requests[0]).toMatchObject({
      state: "draft",
      live: false,
      problem: "GitHub cannot be reached",
      ci: { state: "unknown" },
    });
  });

  test("papi13_no_section_without_the_plugins_step_and_an_empty_one_with_it", async () => {
    const none = await runPluginViews({
      root: "/p-3",
      base: "/state",
      repositories: OURS,
      manifests: [github],
      kinds: ["agent"],
      journal: [opened(1)],
      openHost: async () => undefined,
    });
    expect(none).toEqual([]);
    const empty = await runPluginViews({
      root: "/p-3",
      base: "/state",
      repositories: OURS,
      manifests: [github],
      kinds: ["github.pr"],
      journal: [],
      openHost: async () => undefined,
    });
    expect(empty.map((v) => v.data.pull_requests)).toEqual([[]]);
  });

  test("papi13_a_pull_request_of_another_repository_is_not_asked_about", async () => {
    const state = { pr: undefined, checks: [], asked: [] as string[] };
    const [view] = await runPluginViews({
      root: "/p-4",
      base: "/state",
      repositories: OURS,
      manifests: [github],
      kinds: ["github.pr"],
      journal: [
        record(1, {
          pull_request: {
            repo: "someone/else",
            host: "github.com",
            number: 1,
            url: "https://github.com/someone/else/pull/1",
          },
        }),
      ],
      openHost: fakeHost(state),
    });
    expect(state.asked).toEqual([]);
    expect(view?.data.pull_requests[0]).toMatchObject({
      live: false,
      problem: "it is not a repository of this project",
    });
  });

  test("papi13_reads_at_once_ask_the_host_once_and_open_it_once", async () => {
    let asks = 0;
    let opens = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const openHost = async () => {
      opens += 1;
      return {
        contract: 2,
        plugin: "github",
        close: async () => {},
        getPr: async () => {
          asks += 1;
          await gate;
          return {
            number: 7,
            url: "https://github.com/acme/app/pull/7",
            head_sha: SHA,
            head_ref: "b",
            base_ref: "main",
            draft: false,
            state: "open",
            mergeable: true,
          } as PullRequest;
        },
        checks: async () => ({ checks: [], required_known: true }),
      } as unknown as OpenedCodeHost;
    };
    const input = {
      root: "/p-5",
      base: "/state",
      repositories: OURS,
      manifests: [github],
      kinds: ["github.pr"],
      journal: [opened(1)],
      openHost,
    };
    const both = Promise.all([runPluginViews(input), runPluginViews(input)]);
    await new Promise((r) => setTimeout(r, 20));
    release();
    const [a, b] = await both;
    expect(asks).toBe(1);
    expect(a[0]?.data.pull_requests[0]?.live).toBe(true);
    expect(b[0]?.data.pull_requests[0]?.live).toBe(true);
    // Each read opens at most one host for the repository, however many pull requests it shows.
    expect(opens).toBeLessThanOrEqual(2);
  });

  test("papi13_the_kept_answers_are_bounded", async () => {
    const openHost = async () =>
      ({
        contract: 2,
        plugin: "github",
        close: async () => {},
        getPr: async () => undefined,
        checks: async () => ({ checks: [], required_known: true }),
      }) as unknown as OpenedCodeHost;
    for (let i = 0; i < RUN_VIEW_KEPT_MAX + 50; i++) {
      await runPluginViews({
        root: `/bound-${i}`,
        base: "/state",
        repositories: OURS,
        manifests: [github],
        kinds: ["github.pr"],
        journal: [opened(1)],
        openHost,
      });
    }
    expect(keptAnswers()).toBeLessThanOrEqual(RUN_VIEW_KEPT_MAX);
  });
});

describe("the node's watch of merges reads pull requests (F13 of the GitHub e2e)", () => {
  test("f13_one_reader_opens_one_code_host_per_remote_and_never_asks_about_another_repository", async () => {
    let opened = 0;
    let closed = 0;
    let asked = 0;
    const reader = pullRequestReader({
      root: "/nowhere",
      base: "/nowhere",
      repositories: OURS,
      openHost: async () => {
        opened += 1;
        return {
          contract: 2,
          plugin: "github",
          close: async () => {
            closed += 1;
          },
          getPr: async (_repo: unknown, n: number, o: { reviews?: boolean }) => {
            asked += 1;
            // The watch of merges does not pay for the review summary.
            expect(o.reviews).toBeUndefined();
            return { state: n === 7 ? "merged" : "open" } as PullRequest;
          },
        } as unknown as OpenedCodeHost;
      },
    });
    const pr = (number: number, repo = "acme/app") => ({
      host: "github.com",
      repo,
      number,
      url: `https://github.com/${repo}/pull/${number}`,
    });
    expect(await reader.read(pr(7))).toBe("merged");
    expect(await reader.read(pr(8))).toBe("open");
    expect(await reader.read(pr(9, "someone/else"))).toBeUndefined();
    expect({ opened, asked }).toEqual({ opened: 1, asked: 2 });
    await reader.close();
    expect(closed).toBe(1);
  });
});
