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
import { RUN_VIEW_TTL_MS, runPluginViews } from "../src/plugins/run-views";

const github = parseManifest(
  readFileSync(new URL("../../../plugins/github/kodel-plugin.json", import.meta.url), "utf8"),
  { bundled: true },
);
const SHA = "a".repeat(40);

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
}) {
  return async (remote: string): Promise<OpenedCodeHost | undefined> => {
    state.asked.push(remote);
    return {
      contract: 2,
      plugin: "github",
      close: async () => {},
      getPr: async () => {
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
    };
    let now = 1_000;
    const input = {
      root: "/p-1",
      base: "/state",
      manifests: [github],
      kinds: ["agent", "github.pr"],
      journal: [opened(1), record(2, { pull_request: null }, { name: "pr_get" })],
      openHost: fakeHost(state),
      now: () => now,
    };
    const [view] = await runPluginViews(input);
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
      manifests: [github],
      kinds: ["agent"],
      journal: [opened(1)],
      openHost: async () => undefined,
    });
    expect(none).toEqual([]);
    const empty = await runPluginViews({
      root: "/p-3",
      base: "/state",
      manifests: [github],
      kinds: ["github.pr"],
      journal: [],
      openHost: async () => undefined,
    });
    expect(empty.map((v) => v.data.pull_requests)).toEqual([[]]);
  });
});
