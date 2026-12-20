/**
 * TASK-S8RK, step 3, the CLI and the node's API of a re-run at a gate: what a person names (`--check`, `--step`), the
 * gate it is for, the words of how it came out, and the two calls of the page (checked, then run, by the same device
 * for the same run). The engine's part is in pipeline-core's and local's `s8rk-rerun` tests.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "@kodel-ai/local";
import type { RerunCheckView, RerunView } from "@kodel-ai/node-client";
import type { RunState } from "@kodel-ai/pipeline-core";
import { runCli } from "../src/cli";
import { RerunRefused, rerunGate, rerunItems, rerunLines } from "../src/gate-rerun";
import { HUMAN_ONLY_COMMANDS } from "../src/human-only";
import { DeviceStore } from "../src/web/devices";
import {
  COOKIE,
  createHandler,
  type RerunAsk,
  type WebApi,
  type WebRequest,
  type WebResponse,
} from "../src/web/handler";
import { at, sourceOf } from "./web-source";

describe("s8rk kodel gate rerun", () => {
  test("s8rk_rerun_items_name_checks_by_id_and_command_steps_by_slug", () => {
    expect(
      rerunItems({ checks: ["impl/command#1", "a/b/diff#2"], steps: ["verify", "build"] }),
    ).toEqual([
      { node: "impl", check_id: "impl/command#1" },
      { node: "a/b", check_id: "a/b/diff#2" },
      { node: "verify" },
      { node: "build" },
    ]);
    expect(() => rerunItems({ checks: ["verify"] })).toThrow(RerunRefused);
    expect(rerunItems({})).toEqual([]);
  });

  test("s8rk_rerun_is_for_the_gate_that_waits", () => {
    const state = (nodes: [string, string][]) =>
      ({ active: nodes.map(([node, phase]) => ({ node, phase })) }) as unknown as RunState;
    expect(rerunGate(state([["final-approval", "human"]]), undefined)).toBe("final-approval");
    expect(() => rerunGate(state([["impl", "agent"]]), undefined)).toThrow("does not wait");
    const two = state([
      ["gate-a", "human"],
      ["gate-b", "human"],
    ]);
    expect(() => rerunGate(two, undefined)).toThrow("--node");
    expect(rerunGate(two, "gate-b")).toBe("gate-b");
    expect(() => rerunGate(two, "impl")).toThrow("does not wait");
  });

  test("s8rk_rerun_lines_say_how_each_item_came_out", () => {
    expect(
      rerunLines({
        gate: "final-approval",
        attempt: 1,
        running: false,
        items: [
          {
            node: "impl",
            index: 1,
            check_id: "impl/command#1",
            status: "passed",
            durationMs: 1234,
          },
          { node: "build", status: "failed", reason: "exited with 1" },
        ],
      }),
    ).toEqual(["  impl/command#1: passed (1.2 s)", "  build: failed: exited with 1"]);
  });

  test("s8rk_gate_rerun_is_a_command_of_the_person", () => {
    // `kodel gate rerun` is the `gate` command: refused without a terminal and inside an agent's session.
    expect(HUMAN_ONLY_COMMANDS).toContain("gate");
  });
});

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-web-rerun-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const HOST = "127.0.0.1:4317";

function request(path: string, cookie: string, body: unknown): WebRequest {
  const url = new URL(path, `http://${HOST}`);
  return {
    method: "POST",
    path: url.pathname,
    query: url.searchParams,
    headers: {
      host: HOST,
      cookie: `${COOKIE}=${cookie}`,
      origin: `http://${HOST}`,
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
    ip: "10.0.0.1",
  };
}

const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

async function setup(refuse?: string, clock: { now: number } = { now: Date.now() }) {
  const ran: { runId: string; ask: RerunAsk }[] = [];
  const api: WebApi = {
    source: "project",
    project: "p",
    sessions: async () => ({ sessions: [], proposals: 0 }),
    detail: async () => undefined,
    diff: async () => ({ kind: "missing" }),
    checkRerun: async (_runId, ask): Promise<RerunCheckView> =>
      refuse === undefined
        ? { ok: true, gate: ask.node ?? "final-approval", items: ask.items }
        : { ok: false, code: "INVALID_ARGUMENTS", message: refuse },
    rerun: async (runId, ask): Promise<RerunView> => {
      ran.push({ runId, ask });
      return { ok: true, gate: ask.node };
    },
  };
  const devices = new DeviceStore(join(dir, "web"));
  const audit: string[] = [];
  const handler = createHandler({
    source: sourceOf([{ api, redact: (text) => text }]),
    devices,
    assets: { html: "", js: "", css: "" },
    secureCookie: false,
    audit: (line) => audit.push(line),
    clock: () => clock.now,
  });
  const pair = async (name: string) => {
    const paired = await devices.redeemPairing((await devices.createPairing()).code, name);
    if (!paired) throw new Error("no pairing");
    return paired.credential;
  };
  const call = (cookie: string, runId: string, path: string, body: unknown) =>
    handler.handle(request(at("p", `/runs/${runId}${path}`), cookie, body));
  return { ran, audit, pair, call };
}

describe("s8rk the node's API of a re-run", () => {
  test("s8rk_rerun_is_checked_then_run_by_the_same_device", async () => {
    const t = await setup();
    const phone = await t.pair("phone");
    const items = [{ node: "verify" }, { node: "impl", check_id: "impl/command#1" }];
    const checked = await t.call(phone, "r_1", "/rerun/check", { items });
    expect(checked.status).toBe(200);
    const { flow, result } = bodyOf(checked);
    expect(result).toEqual({ ok: true, gate: "final-approval", items });
    expect(t.ran).toEqual([]);
    // Another device, or another run, cannot use the flow.
    const laptop = await t.pair("laptop");
    expect((await t.call(laptop, "r_1", "/rerun", { flow })).status).toBe(409);
    const again = bodyOf(await t.call(phone, "r_1", "/rerun/check", { items })).flow;
    expect((await t.call(phone, "r_2", "/rerun", { flow: again })).status).toBe(409);
    const third = bodyOf(await t.call(phone, "r_1", "/rerun/check", { items })).flow;
    const done = await t.call(phone, "r_1", "/rerun", { flow: third });
    expect(bodyOf(done)).toEqual({ ok: true, result: { ok: true, gate: "final-approval" } });
    expect(t.ran).toEqual([{ runId: "r_1", ask: { node: "final-approval", items } }]);
    expect(t.audit.some((l) => l.includes("ran again at final-approval of r_1"))).toBe(true);
  });

  test("s8rk_rerun_refuses_a_stale_flow", async () => {
    const clock = { now: Date.now() };
    const t = await setup(undefined, clock);
    const phone = await t.pair("phone");
    const items = [{ node: "verify" }];
    // A flow already used is gone.
    const used = bodyOf(await t.call(phone, "r_1", "/rerun/check", { items })).flow;
    expect((await t.call(phone, "r_1", "/rerun", { flow: used })).status).toBe(200);
    expect((await t.call(phone, "r_1", "/rerun", { flow: used })).status).toBe(409);
    // One checked too long ago is not what the person looks at now.
    const old = bodyOf(await t.call(phone, "r_1", "/rerun/check", { items })).flow;
    clock.now += 31 * 60_000;
    expect((await t.call(phone, "r_1", "/rerun", { flow: old })).status).toBe(409);
    // Another device cannot use a fresh one either.
    const fresh = bodyOf(await t.call(phone, "r_1", "/rerun/check", { items })).flow;
    const laptop = await t.pair("laptop");
    expect((await t.call(laptop, "r_1", "/rerun", { flow: fresh })).status).toBe(409);
    expect(t.ran.length).toBe(1);
  });

  test("s8rk_a_refused_rerun_check_leaves_nothing_to_run", async () => {
    const t = await setup('a "result" check does not run again at a gate');
    const phone = await t.pair("phone");
    const checked = bodyOf(
      await t.call(phone, "r_1", "/rerun/check", {
        items: [{ node: "review", check_id: "review/result#1" }],
      }),
    );
    expect(checked.result).toMatchObject({ ok: false, code: "INVALID_ARGUMENTS" });
    expect((await t.call(phone, "r_1", "/rerun", { flow: checked.flow })).status).toBe(409);
    // An empty list is not a request.
    expect((await t.call(phone, "r_1", "/rerun/check", { items: [] })).status).toBe(400);
    expect(t.ran).toEqual([]);
  });
});

const yaml = (lines: string[]) => `${lines.join("\n")}\n`;

/** A project whose pipeline is like `dev.yaml` where it matters: a command step `verify` before the gate. */
async function project(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "kodel-gate-rerun-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  await mkdir(join(root, ".kodel", "pipelines"), { recursive: true });
  await writeFile(
    join(root, ".kodel", "pipelines", "dev.yaml"),
    yaml([
      "name: dev",
      "nodes:",
      "  - { slug: impl, kind: agent, prompt: do it }",
      "  - { slug: verify, kind: command, command: 'test ! -f broken.txt' }",
      "  - { slug: final-approval, kind: human, prompt: fine? }",
      "edges:",
      "  - { from: impl, to: verify }",
      "  - { from: verify, to: final-approval }",
      "  - { from: verify, to: impl, when: failed }",
      "  - { from: final-approval, to: impl, when: rejected }",
    ]),
  );
  await writeFile(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  return root;
}

async function atGate(root: string): Promise<LocalRun> {
  const host = new LocalPipelineHost({ root, heartbeatMs: 0 });
  const run = (await host.start({ pipeline: "dev", task: "t", restart: false })).run as LocalRun;
  expect((await run.completeStep("impl", 1)).ok).toBe(true);
  await run.waitForRest(30_000);
  expect((await run.state()).active.map((v) => v.node)).toEqual(["final-approval"]);
  return run;
}

async function cli(root: string, args: string[], confirmed: string[] = []) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: root,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: true,
    environment: {},
    select: async () => [],
    confirm: async (question) => {
      confirmed.push(question);
      return true;
    },
  });
  return { code, out, err };
}

describe("s8rk kodel gate rerun on a project", () => {
  test("s8rk_gate_rerun_runs_a_command_step_again_and_says_how", async () => {
    const root = await project();
    try {
      const run = await atGate(root);
      await writeFile(join(root, "broken.txt"), "an edit at the gate\n");
      // Nothing named: the outdated ones are offered as flags.
      const bare = await cli(root, ["gate", "rerun", run.runId]);
      expect(bare.code).not.toBe(0);
      expect(bare.err).toContain("--step verify");
      const asked: string[] = [];
      const { code, out } = await cli(
        root,
        ["gate", "rerun", run.runId, "--step", "verify"],
        asked,
      );
      expect(code).toBe(0);
      expect(asked).toEqual([
        'Run again at "final-approval", on the files as they are now: verify?',
      ]);
      expect(out).toContain("verify: failed");
      expect(out).toContain("waiting at final-approval#1 (gate)");
      const journal = await run.journal();
      expect(journal.filter((r) => r.event === "rerun_finished")).toEqual([
        expect.objectContaining({ gate: "final-approval", node: "verify", passed: false }),
      ]);
      // A result check is not a thing to run again; neither is a gate that does not wait.
      const refused = await cli(root, ["gate", "rerun", run.runId, "--check", "impl/result#1"]);
      expect(refused.code).not.toBe(0);
      const off = await cli(root, ["gate", "approve", run.runId, "--step", "verify"]);
      expect(off.code).not.toBe(0);
      expect(off.err).toContain("--check and --step are for `kodel gate rerun`");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("s8rk_wait_wakes_when_a_rerun_ends", async () => {
    const root = await project();
    try {
      const run = await atGate(root);
      let watching: () => void = () => {};
      const watched = new Promise<void>((resolve) => {
        watching = resolve;
      });
      const waited = (async () => {
        let out = "";
        const code = await runCli(["wait", run.runId, "--json"], {
          cwd: root,
          out: (t) => {
            out += t;
          },
          err: () => {},
          interactive: false,
          environment: {},
          pollMs: 10,
          onWatching: () => watching(),
          select: async () => [],
          confirm: async () => true,
        });
        return { code, out };
      })();
      await watched;
      expect((await run.rerun({ items: [{ node: "verify" }] })).ok).toBe(true);
      await run.waitForRest(30_000, "final-approval");
      const { code, out } = await waited;
      expect(code).toBe(0);
      expect(JSON.parse(out.trim()).last_decision.what).toBe(
        'checks ran again at "final-approval"',
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
