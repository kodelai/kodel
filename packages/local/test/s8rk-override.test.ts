/**
 * TASK-S8RK, step 4, on a real store: an override at a pause goes on after the overridden check when the files are as
 * its phase left them; at a gate an overridden result is no longer outdated to an approval; a credential in the reason
 * refuses the write.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost } from "../src";

const LINE = `name: line
nodes:
  - slug: impl
    kind: agent
    prompt: do it
    max_consecutive_failures: 2
    checks:
      - { kind: command, command: "true" }
      - { kind: command, command: "test -f ok" }
      - { kind: command, command: "true" }
  - { slug: gate, kind: human, prompt: ok? }
  - { slug: ship, kind: agent, prompt: ship it }
edges:
  - { from: impl, to: gate }
  - { from: gate, to: ship }
  - { from: gate, to: impl, when: rejected }
`;

let tmp: string;
let root: string;
beforeEach(async () => {
  tmp = await realpath(await mkdtemp(join(tmpdir(), "kodel-override-")));
  root = join(tmp, "project");
  await mkdir(join(root, ".kodel", "pipelines"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await writeFile(join(root, ".kodel", "pipelines", "line.yaml"), LINE);
  await writeFile(join(root, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  await writeFile(join(root, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});
afterEach(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("s8rk: an override on a real store", () => {
  test("s8rk_override_at_pause_and_gate_on_a_real_store", async () => {
    const host = new LocalPipelineHost({ root, heartbeatMs: 0, integrityDir: join(tmp, "i") });
    const started = await host.start({ pipeline: "line", task: "override it", restart: false });
    const run = await host.open(started.run.runId);
    if (run === undefined) throw new Error("the run cannot be opened");
    await run.nextStep({ serve: {} });
    for (let i = 1; i <= 4 && (await run.state()).status !== "paused"; i++) {
      await run.completeStep("impl", i);
      await run.waitForRest(10_000);
    }
    expect((await run.state()).pauses).toMatchObject([{ reason: "consecutive", node: "impl" }]);

    // The check the pause names; another is refused with it.
    expect(await run.overrideCheck("impl/command#2")).toMatchObject({
      ok: true,
      node: "impl",
      attempt: 2,
      at: "pause",
      pause: "consecutive",
      targets: ["impl/command#2"],
    });
    const wrong = await run.overrideCheck("impl/command#1");
    expect(wrong).toMatchObject({ ok: false, targets: ["impl/command#2"] });

    // A credential in the reason is refused with a clear error; nothing is written.
    const secret = await run.override("impl/command#2", `use ghp_${"a".repeat(36)}`, {
      via: "local",
    });
    expect(secret.ok).toBe(false);
    if (!secret.ok) expect(secret.error.code).toBe("SECRET_IN_RECORD");
    expect((await run.state()).pauses.length).toBe(1);

    // The files are as the failed check left them: the checks go on after it, and the run reaches the gate.
    const done = await run.override("impl/command#2", "flaky on this machine", { via: "local" });
    expect(done.ok).toBe(true);
    await run.waitForRest(10_000);
    const state = await run.state();
    expect(state.pauses).toEqual([]);
    expect(state.nodes.impl?.status).toBe("passed");
    expect(state.active).toEqual([expect.objectContaining({ node: "gate", phase: "human" })]);
    const journal = await run.journal();
    expect(journal.find((r) => r.event === "check_overridden")).toMatchObject({
      node: "impl",
      attempt: 2,
      check_id: "impl/command#2",
      reason: "flaky on this machine",
      at: "pause",
      pause: "consecutive",
      decided_via: "local",
    });
    expect(journal.find((r) => r.event === "checks_rerun")).toMatchObject({ from: 2 });
    const after = journal.slice(journal.findIndex((r) => r.event === "check_overridden"));
    expect(after.filter((r) => r.event === "check_finished").map((r) => r.check_id)).toEqual([
      "impl/command#3",
    ]);

    // At the gate: a fresh result is nothing to override.
    const fresh = await run.overrideCheck("impl/command#3");
    expect(fresh).toMatchObject({ ok: false });
    // The files change at the gate: the results are outdated, and one overridden is not any more.
    await writeFile(join(root, "README.md"), "edited at the gate\n");
    const before = await run.freshness();
    expect(before.state).toBe("outdated");
    expect(await run.overrideCheck("impl/command#3")).toMatchObject({
      ok: true,
      at: "gate",
      gate: "gate",
    });
    expect((await run.override("impl/command#3", "only README changed")).ok).toBe(true);
    const now = await run.freshness();
    if (now.state === "no_repo") throw new Error("no repository");
    expect(now.outdated.map((r) => r.check_id)).not.toContain("impl/command#3");
    expect(now.overridden?.map((r) => r.check_id)).toContain("impl/command#3");
    // The route is the gate's.
    expect((await run.state()).active).toEqual([
      expect.objectContaining({ node: "gate", phase: "human" }),
    ]);
    // Twice is refused.
    expect(await run.overrideCheck("impl/command#3")).toMatchObject({ ok: false });
    host.stop();
  }, 60_000);

  test("s8rk_override_is_of_the_attempt_the_person_saw", async () => {
    const host = new LocalPipelineHost({ root, heartbeatMs: 0, integrityDir: join(tmp, "i") });
    const started = await host.start({ pipeline: "line", task: "override it", restart: false });
    const run = await host.open(started.run.runId);
    if (run === undefined) throw new Error("the run cannot be opened");
    await run.nextStep({ serve: {} });
    let attempt = 0;
    while (attempt < 4 && (await run.state()).status !== "paused") {
      await run.completeStep("impl", ++attempt);
      await run.waitForRest(10_000);
    }
    const seen = await run.overrideCheck("impl/command#2");
    if (!seen.ok) throw new Error(seen.error.message);
    expect(seen.pin).toEqual({ at: "pause", attempt: 2, pause: "consecutive" });

    // Another device resumes while the person reads, and the step pauses again on a later attempt.
    expect((await run.resume(undefined, { via: "local" })).ok).toBe(true);
    await run.waitForRest(10_000);
    while (attempt < 6 && (await run.state()).status !== "paused") {
      await run.completeStep("impl", ++attempt);
      await run.waitForRest(10_000);
    }
    const state = await run.state();
    expect(state.pauses).toMatchObject([{ reason: "consecutive", node: "impl" }]);
    expect(state.nodes.impl?.attempt).toBeGreaterThan(2);

    // The confirmation is of attempt 2: it is refused, nothing is waived, the pause stays.
    const stale = await run.override("impl/command#2", "flaky", { via: "local" }, seen.pin);
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe("OVERRIDE_STALE");
    expect((await run.state()).pauses.length).toBe(1);
    expect((await run.journal()).some((r) => r.event === "check_overridden")).toBe(false);

    // A fresh look pins the attempt now shown, and that override goes through.
    const again = await run.overrideCheck("impl/command#2");
    if (!again.ok) throw new Error(again.error.message);
    expect(again.pin.attempt).toBe(state.nodes.impl?.attempt ?? -1);
    expect((await run.override("impl/command#2", "flaky", { via: "local" }, again.pin)).ok).toBe(
      true,
    );
    host.stop();
  }, 60_000);
});
