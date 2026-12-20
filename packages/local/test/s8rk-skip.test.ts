/**
 * TASK-S8RK, step 5, on a real store: before a skip the host names what later stands on the step (its attachments
 * and the steps that read them); the skip closes the step and the run goes on by its edge.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost } from "../src";

const PLAN = `name: plan
nodes:
  - slug: plan
    kind: agent
    prompt: write the plan
    checks: [{ kind: attachment, name: plan.md }]
  - { slug: build, kind: agent, prompt: build what plan.md says }
  - { slug: gate, kind: human, prompt: ok? }
  - { slug: ship, kind: agent, prompt: ship it }
edges:
  - { from: plan, to: build }
  - { from: build, to: gate }
  - { from: gate, to: ship }
  - { from: gate, to: build, when: rejected }
`;

let tmp: string;
let root: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-skip-")));
  root = join(tmp, "project");
  await mkdir(join(root, ".kodel", "pipelines"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await writeFile(join(root, ".kodel", "pipelines", "plan.yaml"), PLAN);
  await writeFile(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  await writeFile(join(root, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("s8rk: a skip on a real store", () => {
  test("s8rk_skip_names_dependents", async () => {
    const host = new LocalPipelineHost({ root, heartbeatMs: 0, integrityDir: join(tmp, "i") });
    const started = await host.start({ pipeline: "plan", task: "skip the plan", restart: false });
    const run = await host.open(started.run.runId);
    if (run === undefined) throw new Error("the run cannot be opened");
    await run.nextStep({ serve: {} });

    // Not paused: nothing to skip, and the answer says so.
    const early = await run.skipCheck("plan");
    expect(early).toMatchObject({ ok: false, targets: [] });

    expect((await run.stopAfterStep({ reason: "hold" })).ok).toBe(true);
    const check = await run.skipCheck("plan");
    expect(check).toEqual({
      ok: true,
      node: "plan",
      targets: ["plan"],
      pause: "stop",
      label: "passed",
      next: "build",
      attempt: 1,
      dependents: {
        attachments: ["plan.md"],
        readers: [{ node: "build", reads: ["plan.md"] }],
      },
    });

    // A credential in the reason is refused with a clear error; nothing is written.
    const secret = await run.skip("plan", `use ghp_${"a".repeat(36)}`, { via: "local" });
    expect(secret.ok).toBe(false);
    if (!secret.ok) expect(secret.error.code).toBe("SECRET_IN_RECORD");
    expect((await run.state()).nodes.plan?.status).not.toBe("skipped");

    const skipped = await run.skip("plan", "the plan is in the task", { via: "local" });
    expect(skipped.ok).toBe(true);
    const state = await run.state();
    expect(state.nodes.plan?.status).toBe("skipped");
    // The mark stays: the run stops again after the skipped step, before `build`.
    expect(state.pauses).toMatchObject([
      { reason: "stop", node: "plan", blocked: { to: "build" } },
    ]);
    const journal = await run.journal();
    expect(journal.find((r) => r.event === "node_skipped")).toMatchObject({
      node: "plan",
      attempt: 1,
      reason: "the plan is in the task",
      when: "pause",
      pause: "stop",
      decided_via: "local",
    });

    // The next step is a step a person can skip as well; then the gate cannot be.
    expect((await run.skip("build", "nothing to build", { via: "local" })).ok).toBe(true);
    const gate = await run.skipCheck("gate");
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.error.message).toContain("kind human cannot be skipped");
    const resumed = await run.resume(undefined, { via: "local" });
    expect(resumed.ok).toBe(true);
    const next = await run.nextStep({ serve: {} });
    expect("waiting" in next && next.waiting.reason).toBe("gate");
    host.stop();
  });

  test("s8rk_skip_marked_in_advance_on_a_real_store", async () => {
    const host = new LocalPipelineHost({ root, heartbeatMs: 0, integrityDir: join(tmp, "i") });
    const started = await host.start({ pipeline: "plan", task: "mark the build", restart: false });
    const run = await host.open(started.run.runId);
    if (run === undefined) throw new Error("the run cannot be opened");
    await run.nextStep({ serve: {} });

    // The step being worked cannot be marked; the gate cannot either.
    const working = await run.skipMarkCheck("plan");
    expect(working.ok).toBe(false);
    if (!working.ok) expect(working.error.message).toContain("being worked now");
    expect((await run.skipMarkCheck("gate")).ok).toBe(false);

    const check = await run.skipMarkCheck("build");
    expect(check).toEqual({
      ok: true,
      node: "build",
      marked: [],
      label: "passed",
      next: "gate",
      already: false,
      dependents: { attachments: [], readers: [] },
    });
    const secret = await run.markSkip("build", `use ghp_${"a".repeat(36)}`, { via: "local" });
    expect(secret.ok).toBe(false);
    expect((await run.markSkip("build", "one-line fix", { via: "local" })).ok).toBe(true);
    expect((await run.state()).skipMarks).toMatchObject([
      { node: "build", reason: "one-line fix", via: { via: "local" } },
    ]);
    expect(
      (await run.skipMarkCheck("build")).ok && (await run.skipMarkCheck("build")),
    ).toMatchObject({
      already: true,
      marked: ["build"],
    });
    // Lifted and set again: what the journal keeps.
    expect((await run.clearSkipMark("build", { via: "local" })).ok).toBe(true);
    expect((await run.state()).skipMarks).toBeUndefined();
    expect((await run.markSkip("build", "one-line fix", { via: "local" })).ok).toBe(true);
    host.stop();
    const journal = await run.journal();
    expect(journal.filter((r) => r.event.startsWith("skip_"))).toMatchObject([
      { event: "skip_marked", node: "build", next: "gate", decided_via: "local" },
      { event: "skip_cleared", node: "build", why: "person", decided_via: "local" },
      { event: "skip_marked", node: "build" },
    ]);
  });
});
