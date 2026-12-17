/**
 * TASK-S8RK, step 7: `kodel run intervene` and the node's `POST …/intervene` (a person's, confirmed), the agent's
 * instruction swapped while the intervention is open, and the wake of `kodel wait` and of an sdk agent's watcher on
 * `intervention_started` / `intervention_ended` (TC-31, TC-34).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "@kodel-ai/local";
import type { RunInterveneView } from "@kodel-ai/node-client";
import { runInterveneSchema } from "@kodel-ai/node-client/contract-check";
import { runCli } from "../src/cli";
import { demoApi } from "../src/web/command";
import { DeviceStore } from "../src/web/devices";
import { createHandler, type WebApi, type WebResponse } from "../src/web/handler";
import { at, sourceOf } from "./web-source";

let dir: string;

const PIPELINE = [
  "name: plans",
  "nodes:",
  "  - { slug: plan, kind: agent, prompt: Write the plan only. Change no file. }",
  "  - { slug: gate, kind: human, prompt: fine? }",
  "edges:",
  "  - { from: plan, to: gate }",
  "  - { from: gate, to: plan, when: rejected }",
  "",
].join("\n");

const ASK = "Spike the cache in tasks.ts and measure it";

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-s8rk-iv-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "pipelines", "plans.yaml"), PIPELINE);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function cli(args: string[], person: { interactive?: boolean; confirm?: boolean } = {}) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: person.interactive ?? true,
    environment: {},
    select: async () => [],
    confirm: async () => person.confirm ?? true,
    readLine: async () => "",
  });
  return { code, out, err };
}

async function started(): Promise<LocalRun> {
  const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  return (await host.start({ pipeline: "plans", task: "t", restart: false })).run as LocalRun;
}

async function waitJson(runId: string): Promise<Record<string, unknown>> {
  let out = "";
  await runCli(["wait", runId, "--json"], {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: () => {},
    interactive: false,
    environment: {},
    pollMs: 10,
    select: async () => [],
    confirm: async () => true,
  });
  return JSON.parse(out.trim()) as Record<string, unknown>;
}

describe("s8rk_ kodel run intervene", () => {
  test("s8rk_run_intervene_swaps_the_instruction_and_back", async () => {
    const run = await started();
    const begun = await cli(["run", "intervene", run.runId, "--reason", ASK]);
    expect(begun.code).toBe(0);
    expect(begun.out).toContain('intervening in "plan" (attempt 1)');
    const during = await run.nextStep({ nodeSlug: "plan" });
    expect("node" in during && during.node.intervention).toEqual({ reason: ASK });
    expect("node" in during && during.node.prompt).toContain(ASK);
    const refused = await run.completeStep("plan", 1);
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error.code).toBe("INTERVENTION_OPEN");
    const ended = await cli(["run", "intervene", run.runId, "--end"]);
    expect(ended.code).toBe(0);
    expect(ended.out).toContain("ended");
    const after = await run.nextStep({ nodeSlug: "plan" });
    expect("node" in after && after.node.prompt).toContain("Write the plan only");
    const journal = (await run.journal()).map((r) => r.event);
    expect(journal).toContain("intervention_started");
    expect(journal).toContain("intervention_ended");
  });

  test("s8rk_run_intervene_is_a_persons_and_asks_first", async () => {
    const run = await started();
    // No terminal: refused before anything is read.
    expect(
      (await cli(["run", "intervene", run.runId, "--reason", ASK], { interactive: false })).code,
    ).not.toBe(0);
    // The person says no: nothing is written.
    expect(
      (await cli(["run", "intervene", run.runId, "--reason", ASK], { confirm: false })).code,
    ).not.toBe(0);
    // No reason: said before any question.
    const bare = await cli(["run", "intervene", run.runId]);
    expect(bare.code).not.toBe(0);
    expect(bare.err).toContain("--reason");
    expect((await run.journal()).some((r) => r.event === "intervention_started")).toBe(false);
  });

  test("s8rk_new_events_wake", async () => {
    const run = await started();
    await cli(["run", "intervene", run.runId, "--reason", ASK]);
    // Nothing waits for the person: the watcher of an sdk agent is answered at once, with the start as the news.
    const first = await waitJson(run.runId);
    expect(first.outcome).toBe("not_waiting");
    expect(first.last_decision).toMatchObject({ what: 'the person intervenes in "plan"' });
    await cli(["run", "intervene", run.runId, "--end"]);
    const second = await waitJson(run.runId);
    expect(second.last_decision).toMatchObject({
      what: 'the person ended the intervention in "plan"',
    });
  });
});

describe("s8rk_ POST /runs/{run}/intervene", () => {
  const HOST = "127.0.0.1:4317";
  const RUN = "r_0mwwhh8jl_8hsz";
  const bodyOf = (r: WebResponse) => JSON.parse(String(r.body)) as Record<string, unknown>;

  async function node(calls: { ask: unknown; check?: true }[]) {
    const api: WebApi = {
      ...(await demoApi(Date.now())),
      source: "project",
      async interveneRun(runId, ask, options): Promise<RunInterveneView> {
        calls.push({ ask, ...(options.check === true ? { check: true as const } : {}) });
        return "reason" in ask && ask.reason === ""
          ? { status: "refused", code: "INVALID_ARGUMENTS", reason: "say what" }
          : { status: "end" in ask ? "ended" : "started", run_id: runId, node: "plan", attempt: 1 };
      },
    };
    const devices = new DeviceStore(join(dir, "web"));
    const audit: string[] = [];
    const web = createHandler({
      source: sourceOf([{ api }]),
      devices,
      assets: { html: "", js: "", css: "" },
      secureCookie: false,
      audit: (line) => audit.push(line),
    });
    const pair = async (name: string) => {
      const { code } = await devices.createPairing();
      const answer = await web.handle({
        method: "POST",
        path: "/v1/pair",
        query: new URLSearchParams(),
        headers: { host: HOST, origin: `http://${HOST}`, "content-type": "application/json" },
        body: JSON.stringify({ code, name }),
        ip: "127.0.0.1",
      });
      return (answer.headers["set-cookie"] ?? "").split(";")[0] ?? "";
    };
    const as = (cookie: string) => (method: string, path: string, body?: unknown) =>
      web.handle({
        method,
        path: at(api.project, path),
        query: new URLSearchParams(),
        headers: {
          host: HOST,
          origin: `http://${HOST}`,
          cookie,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? "" : JSON.stringify(body),
        ip: "127.0.0.1",
      });
    return { call: as(await pair("phone")), other: as(await pair("laptop")), audit };
  }

  test("s8rk_intervene_route_checks_confirms_then_acts", async () => {
    const calls: { ask: unknown; check?: true }[] = [];
    const { call, other, audit } = await node(calls);
    expect(bodyOf(await call("GET", "/me")).canIntervene).toBe(true);
    const asked = bodyOf(await call("POST", `/runs/${RUN}/intervene`, { reason: ASK }));
    expect(asked.step).toBe("confirm");
    expect(calls).toEqual([{ ask: { reason: ASK }, check: true }]);
    // The flow is the device's that asked, for this run.
    expect((await other("POST", `/runs/${RUN}/intervene`, { flow: asked.flow })).status).toBe(409);
    const again = bodyOf(await call("POST", `/runs/${RUN}/intervene`, { reason: ASK }));
    const done = bodyOf(await call("POST", `/runs/${RUN}/intervene`, { flow: again.flow }));
    expect(done.step).toBe("done");
    expect(runInterveneSchema.safeParse(done.result).success).toBe(true);
    expect(done.result).toMatchObject({ status: "started", node: "plan" });
    expect(calls.at(-1)).toEqual({ ask: { reason: ASK } });
    expect(audit.some((line) => line.includes(`intervened in ${RUN} at plan`))).toBe(true);
    // The end, and a refusal answered at once with nothing asked.
    const end = bodyOf(await call("POST", `/runs/${RUN}/intervene`, { end: true }));
    const ended = bodyOf(await call("POST", `/runs/${RUN}/intervene`, { flow: end.flow }));
    expect(ended.result).toMatchObject({ status: "ended" });
    const empty = bodyOf(await call("POST", `/runs/${RUN}/intervene`, { reason: "" }));
    expect(empty).toMatchObject({ step: "done", result: { status: "refused" } });
    expect((await call("POST", `/runs/${RUN}/intervene`, { end: true, reason: ASK })).status).toBe(
      400,
    );
  });
});
