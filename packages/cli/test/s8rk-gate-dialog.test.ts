/** TASK-S8RK, step 2: the client's dialog at a gate asks for a reason before approving past outdated checks. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type RunFreshness } from "@kodel-ai/local";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { ElicitRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { HumanHost } from "../src/elicit";
import { createServer } from "../src/mcp-server";

let dir: string;

const PIPELINE = [
  "name: demo",
  "nodes:",
  "  - slug: write",
  "    kind: agent",
  "    prompt: write a file for {{task}}",
  "    checks:",
  '      - { kind: diff, paths: ["out.txt"] }',
  "  - slug: approve",
  "    kind: human",
  "    prompt: Looks fine?",
  "edges:",
  "  - { from: write, to: approve }",
  "  - { from: approve, to: write, when: rejected }",
  "",
].join("\n");

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-s8rk-dialog-"));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  git("commit", "-q", "--allow-empty", "-m", "initial");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, ".kodel", "pipelines", "demo.yaml"), PIPELINE);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

const OUTDATED: RunFreshness = {
  state: "outdated",
  tree: "1".repeat(40),
  outdated: [
    {
      node: "write",
      attempt: 1,
      index: 0,
      kind: "diff",
      check_id: "write/diff#1",
      params_hash: "p1",
      bound: "tree",
    },
  ],
  unknown: [],
};

/** The host, with every run's results outdated: as after the person's edit at the gate. */
const outdatedHost = (host: LocalPipelineHost): HumanHost => ({
  open: async (id) => {
    const run = await host.open(id);
    if (run === undefined) return undefined;
    return new Proxy(run, {
      get(target, key) {
        if (key === "freshness") return async () => OUTDATED;
        const value = Reflect.get(target, key, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  },
});

type Form = {
  message: string;
  requestedSchema: { properties: Record<string, { title?: string }> };
};
type Reply = { action: "accept"; content: Record<string, unknown> };

describe("s8rk the dialog at a gate", () => {
  test("s8rk_dialog_asks_override_reason", async () => {
    const host = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
    const server = createServer(host, "0.0.0", undefined, undefined, {
      humans: outdatedHost(host),
      dialog: true,
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client(
      { name: "agent", version: "0.0.0" },
      { capabilities: { elicitation: {} } },
    );
    const forms: Form[] = [];
    // First an approval without a reason, then one with it.
    const replies: Reply[] = [
      { action: "accept", content: { decision: "approve" } },
      { action: "accept", content: { decision: "approve", reason: "tested by hand" } },
    ];
    client.setRequestHandler(ElicitRequestSchema, async (request) => {
      forms.push(request.params as unknown as Form);
      return replies[Math.min(forms.length - 1, replies.length - 1)] as Reply;
    });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const call = async (name: string, args: Record<string, unknown>) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse(((result.content as { text: string }[])[0] as { text: string }).text);
    };

    const started = await call("pipeline_start", { task: "add a file" });
    const runId = started.run_id as string;
    await writeFile(join(dir, "out.txt"), "hello\n");
    const done = await call("pipeline_complete_step", {
      run_id: runId,
      node_slug: "write",
      attempt: 1,
    });

    expect(forms.length).toBeGreaterThanOrEqual(2);
    expect(forms[0]?.message).toContain("Outdated since they ran");
    expect(forms[0]?.requestedSchema.properties.reason?.title).toContain(
      "approve with outdated checks",
    );
    expect(forms[1]?.message).toContain("approving with outdated checks needs a reason");
    expect(done.dialog).toMatchObject({ answer: "decided" });

    const journal = await readFile(join(dir, ".kodel", "runs", runId, "journal.jsonl"), "utf8");
    const decided = journal
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line))
      .find((r) => r.event === "gate_decided");
    expect(decided).toMatchObject({
      decision: "approved",
      reason: "tested by hand",
      freshness: "known",
      outdated: [{ node: "write", check_id: "write/diff#1", params_hash: "p1" }],
    });
    await Promise.all([client.close(), server.close()]);
  });
});
