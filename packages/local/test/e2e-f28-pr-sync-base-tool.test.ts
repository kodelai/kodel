/**
 * The bundled GitHub plugin's `pr_sync_base` as an agent calls it on a run's step (third GitHub e2e, F28 live): the
 * real plugin process on Node 25, the connector's tool call with the run the server's resolver gives it, the node's
 * `ctx.run.fetchBase` against a remote served over HTTP, and the plugin's `ctx.tool` naming the tool to push with.
 */
import { afterAll, beforeAll, expect } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, normalize } from "node:path";
import type { CatalogEntry, PipelineSpec, RunStatus } from "@kodel-ai/pipeline-core";
import { connectToolsPlugin, inspectToolsPlugin, pluginConfigHash } from "../src";
import { localPluginRuns, type PluginToolCallRecord } from "../src/plugins/run-context";
import { commandSandbox } from "../src/sandbox";
import { describe25, test25 } from "./helpers/node25";

const git = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "t",
      GIT_AUTHOR_EMAIL: "t@example.com",
      GIT_COMMITTER_NAME: "t",
      GIT_COMMITTER_EMAIL: "t@example.com",
      GIT_CONFIG_GLOBAL: "/dev/null",
    },
  }).trim();

const put = (dir: string, path: string, text: string) => {
  mkdirSync(join(dir, path, ".."), { recursive: true });
  writeFileSync(join(dir, path), text);
};

let top: string;
let state: string;
let server: ReturnType<typeof Bun.serve> | undefined;
let remote: string;
let dir: string;
let other: string;
let base: string;

beforeAll(() => {
  top = realpathSync(mkdtempSync(join(tmpdir(), "kodel-f28-tool-")));
  state = join(top, "state");
  mkdirSync(state);
  const served = join(top, "served");
  const bare = join(served, "kodelai", "playground.git");
  mkdirSync(bare, { recursive: true });
  dir = join(top, "repo");
  other = join(top, "other");
  mkdirSync(dir);
  git(dir, "init", "-q", "-b", "main");
  put(dir, "docs/a.md", "one\ntwo\nthree\n");
  git(dir, "add", "-A");
  git(dir, "commit", "-q", "-m", "base");
  base = git(dir, "rev-parse", "HEAD");
  git(dir, "init", "-q", "--bare", "-b", "main", bare);
  git(dir, "push", "-q", bare, "main");
  git(dir, "checkout", "-q", "-b", "kodel/run-1");
  put(dir, "docs/a.md", "one\nthe run's two\nthree\n");
  git(dir, "commit", "-q", "-am", "the run's work");
  git(top, "clone", "-q", bare, other);
  // The base moves on, on the remote only.
  put(other, "docs/a.md", "one\nupstream two\nthree\n");
  git(other, "commit", "-q", "-am", "upstream");
  git(other, "push", "-q", "origin", "main");
  git(bare, "update-server-info");
  // The remote over git's dumb HTTP: its files as they are.
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const path = normalize(join(served, decodeURIComponent(new URL(req.url).pathname)));
      if (!path.startsWith(`${served}/`) || !existsSync(path) || !statSync(path).isFile()) {
        return new Response("not found", { status: 404 });
      }
      return new Response(readFileSync(path));
    },
  });
  remote = `http://127.0.0.1:${server.port}/kodelai/playground.git`;
});

afterAll(() => {
  server?.stop(true);
  if (top !== undefined) rmSync(top, { recursive: true, force: true });
});

describe25("e2e F28 pr_sync_base called by the agent on the step", () => {
  test25(
    "e2e_f28_pr_sync_base_answers_the_tip_and_names_the_served_pr_push",
    async () => {
      const entry: CatalogEntry = {
        transport: { kind: "plugin", from: "builtin:github", options: { web_host: "127.0.0.1" } },
      };
      if (entry.transport.kind !== "plugin") throw new Error("not a plugin");
      const inspected = await inspectToolsPlugin("github", entry.transport, state);
      const spec = {
        nodes: [{ slug: "pr", kind: "github.pr", push: true, params: { settings: {} } }],
      } as unknown as PipelineSpec;
      const runState: { status: RunStatus; baseBranch: string; driverEngine: string } = {
        status: "running",
        baseBranch: "main",
        driverEngine: "claude",
      };
      const env = { ...process.env, KODEL_STATE_DIR: state };
      const journaled: PluginToolCallRecord[] = [];
      const connection = await connectToolsPlugin({
        id: "github",
        entry,
        base: state,
        approved: pluginConfigHash(entry, inspected),
        project: "p",
        sandbox: () => commandSandbox({ stateBase: state, env })(top),
        env,
        runs: localPluginRuns({
          run: {
            runId: "r-1",
            pinnedPipeline: async () => ({ spec }),
            state: async () => runState,
            pluginRun: async () => ({
              cwd: dir,
              repos: [{ name: "playground", dir, branch: "kodel/run-1", base, remote }],
            }),
          },
          open: async () => [{ slug: "pr", attempt: 1 }],
          base: state,
          env,
          onToolCall: async (_ref, call) => {
            journaled.push(call);
          },
        }),
      });
      try {
        const answer = await connection.callTool(
          "pr_sync_base",
          {},
          {
            signal: AbortSignal.timeout(60_000),
            timeoutMs: 60_000,
            run: { id: "r-1", attempt: 1, step: "pr" },
          },
        );
        const text = JSON.stringify(answer.content);
        expect(answer.isError).not.toBe(true);
        const tip = git(other, "rev-parse", "HEAD");
        const first = answer.content[0] as { type?: string; text?: string } | undefined;
        const got = JSON.parse(first?.type === "text" ? (first.text ?? "{}") : "{}") as Record<
          string,
          unknown
        >;
        expect(got).toMatchObject({ base: "main", tip, behind: 1, conflicts: ["docs/a.md"] });
        expect(String(got.next)).toContain(`git merge --signoff --no-edit ${tip}`);
        // The name the run's agent (claude) sees the tool by, as a step's hooks are told it.
        expect(String(got.next)).toContain("mcp__kodel__github__pr_push");
        expect(text).not.toContain("is not a tool of this plugin");
        expect(git(dir, "cat-file", "-t", tip)).toBe("commit");
        // TASK-RDET: the tool's row in the step's feed comes from the plugin's own process, checked by the node.
        expect(journaled.map((c) => c.display?.icon)).toEqual(["git-merge"]);
        expect(journaled[0]?.display?.text).toBe(
          `Fetched main at ${tip.slice(0, 7)}: 1 behind, 1 file conflicts`,
        );
      } finally {
        await connection.close();
      }
    },
    90_000,
  );
});
