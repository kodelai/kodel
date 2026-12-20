import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalPipelineHost, type LocalRun } from "../src";

// What the window shows of a change of a run's pipeline and decides about it (`changeContext`, `decideChange`).

const PIPELINE = (check: string) =>
  [
    "name: demo",
    "nodes:",
    "  - slug: write",
    "    kind: agent",
    "    prompt: write it",
    "    checks:",
    `      - { kind: command, command: '${check}' }`,
    "  - slug: approve",
    "    kind: human",
    "    prompt: ok?",
    "edges:",
    "  - { from: write, to: approve }",
    "  - { from: approve, to: write, when: rejected }",
    "",
  ].join("\n");

const V1 = PIPELINE("node -e 0");
const PROPOSED = PIPELINE("node -e 2");
const EDITED = PIPELINE("node -e 1");
const FILE = ".kodel/pipelines/demo.yaml";

let dir: string;
const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });

beforeEach(async () => {
  dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-change-decision-")));
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  await mkdir(join(dir, ".kodel", "pipelines"), { recursive: true });
  await writeFile(join(dir, FILE), V1);
  await writeFile(join(dir, ".kodel", "config.yaml"), "worktree:\n  mode: off\n");
  await writeFile(join(dir, ".gitignore"), ".kodel/runs\n.kodel/worktrees\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function startRun(): Promise<LocalRun> {
  const h = new LocalPipelineHost({ root: dir, heartbeatMs: 0 });
  const { run } = await h.start({ pipeline: "demo", task: "t", restart: false });
  return (await h.open(run.runId)) as LocalRun;
}

async function journal(run: LocalRun): Promise<Record<string, unknown>[]> {
  const text = await readFile(join(dir, ".kodel", "runs", run.runId, "journal.jsonl"), "utf8");
  return text
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const proposed = async (run: LocalRun, text = PROPOSED) => {
  expect((await run.proposeChange({ yaml: text, summary: "a different check" })).ok).toBe(true);
  const found = await run.pendingChange();
  if (!found) throw new Error("no change waits");
  return found;
};

describe("the change of a run's pipeline as a window shows and decides it", () => {
  test("web_run_pipeline_change_shows_proposal", async () => {
    const run = await startRun();
    const found = await proposed(run);
    expect(await run.changeContext(found)).toMatchObject({
      summary: "a different check",
      pipeline: "demo",
      total: 2,
      baseYaml: V1,
      fileEdited: false,
      fileHash: expect.any(String),
    });
  });

  test("web_run_pipeline_change_shows_at_pause_and_gate", async () => {
    const run = await startRun();
    await run.completeStep("write", 1);
    await run.waitForRest(10_000);
    // the run now waits at the gate `approve`
    expect((await run.state()).active.some((v) => v.node === "approve")).toBe(true);
    const found = await proposed(run);
    expect(found.info.source).toBe("proposal");
    expect((await run.changeContext(found)).pipeline).toBe("demo");
  });

  test("web_run_pipeline_change_shows_and_is_decided_at_a_pause", async () => {
    const run = await startRun();
    // the person asked the run to stop after this step: it rests at a pause, not at a gate
    expect((await run.stopAfterStep({ reason: "look first" })).ok).toBe(true);
    await run.completeStep("write", 1);
    await run.waitForRest(10_000);
    const state = await run.state();
    expect(state.active.some((v) => v.node === "approve")).toBe(false);
    expect("stopped" in (await run.inspect())).toBe(true);
    const found = await proposed(run);
    // the window shows a change only for a run that says it waits for it: a stopped run says so too
    const looked = await run.inspect();
    expect("waiting" in looked && looked.waiting).toMatchObject({
      reason: "pipeline_changed",
      behind: "paused",
    });
    const context = await run.changeContext(found);
    expect(context.summary).toBe("a different check");
    const done = await run.decideChange({
      action: "accept",
      source: "proposal",
      hash: found.hash,
      standing: found.info.standing,
      ...(context.fileHash === undefined ? {} : { fileHash: context.fileHash }),
      decider: { via: "web", by: "device-1" },
    });
    expect(done.ok).toBe(true);
    expect(await run.pendingChange()).toBeUndefined();
  });

  test("web_run_pipeline_change_file_source", async () => {
    const run = await startRun();
    await writeFile(join(dir, FILE), EDITED);
    const found = await run.pendingChange();
    expect(found?.info).toMatchObject({ source: "file", watched: FILE });
    const context = await run.changeContext(found as NonNullable<typeof found>);
    expect(context.summary).toBeUndefined();
    expect(context.fileEdited).toBe(false); // only a proposal is written over a file edit

    const done = await run.decideChange({
      action: "accept",
      source: "file",
      hash: found?.hash ?? "",
      standing: found?.info.standing ?? "",
      decider: { via: "web", by: "device-1" },
    });
    expect(done.ok).toBe(true);
    expect(await run.pendingChange()).toBeUndefined();
  });

  test("web_run_pipeline_change_accept_records_decider", async () => {
    const run = await startRun();
    const found = await proposed(run);
    const context = await run.changeContext(found);
    const done = await run.decideChange({
      action: "accept",
      source: "proposal",
      hash: found.hash,
      standing: found.info.standing,
      ...(context.fileHash === undefined ? {} : { fileHash: context.fileHash }),
      decider: { via: "web", by: "device-1" },
    });
    expect(done.ok).toBe(true);
    expect(await run.pendingChange()).toBeUndefined();
    const accepted = (await journal(run)).find((r) => r.event === "pipeline_accepted");
    expect(accepted).toMatchObject({
      source: "proposal",
      decided_via: "web",
      decider: "device-1",
    });
  });

  test("web_run_pipeline_change_accept_lets_the_run_go_on_under_the_new_pipeline", async () => {
    const run = await startRun();
    const failing = PIPELINE('node -e "process.exit(3)"');
    const found = await proposed(run, failing);
    const context = await run.changeContext(found);
    const done = await run.decideChange({
      action: "accept",
      source: "proposal",
      hash: found.hash,
      standing: found.info.standing,
      ...(context.fileHash === undefined ? {} : { fileHash: context.fileHash }),
      decider: { via: "web", by: "device-1" },
    });
    expect(done.ok).toBe(true);
    // what the CLI does after `apply`, the node does by itself: the step is judged by the new check, which fails
    // where the old one would have passed
    await run.completeStep("write", 1);
    await run.waitForRest(10_000);
    expect((await run.state()).nodes.write?.lastFailure?.source).toBe("check:command");
  });

  test("web_run_pipeline_change_accept_refuses_stale", async () => {
    const run = await startRun();
    const found = await proposed(run);
    const context = await run.changeContext(found);
    const shown = {
      action: "accept" as const,
      source: "proposal" as const,
      standing: found.info.standing,
      ...(context.fileHash === undefined ? {} : { fileHash: context.fileHash }),
      decider: { via: "web" as const },
    };
    // another version of the proposal replaces the one that was shown
    await proposed(run, PIPELINE("node -e 3"));
    expect(await run.decideChange({ ...shown, hash: found.hash })).toMatchObject({
      ok: false,
      code: "modified",
    });
    // the run stands where it stood: nothing was accepted
    expect((await run.pendingChange())?.info.source).toBe("proposal");
    // a standing that is not the run's now
    const again = (await run.pendingChange()) as NonNullable<
      Awaited<ReturnType<typeof run.pendingChange>>
    >;
    expect(
      await run.decideChange({ ...shown, hash: again.hash, standing: "elsewhere" }),
    ).toMatchObject({ ok: false, code: "modified" });
  });

  test("web_run_pipeline_change_none_is_not_found", async () => {
    const run = await startRun();
    expect(
      await run.decideChange({
        action: "accept",
        source: "proposal",
        hash: "x",
        decider: { via: "web" },
      }),
    ).toMatchObject({ ok: false, code: "not_found" });
  });

  test("web_run_pipeline_change_refused_not_acceptable", async () => {
    const run = await startRun();
    // the pipeline's name may not change under a run
    await writeFile(join(dir, FILE), V1.replace("name: demo", "name: other"));
    const found = await run.pendingChange();
    expect(found?.info.refused).toContain("name of the pipeline");
    expect(
      await run.decideChange({
        action: "accept",
        source: "file",
        hash: found?.hash ?? "",
        decider: { via: "web" },
      }),
    ).toMatchObject({ ok: false, code: "refused" });
  });

  test("web_run_pipeline_change_discard", async () => {
    const run = await startRun();
    const found = await proposed(run);
    expect(
      await run.decideChange({
        action: "discard",
        source: "proposal",
        hash: found.hash,
        decider: { via: "web" },
      }),
    ).toEqual({ ok: true, effects: [] });
    expect(await run.pendingChange()).toBeUndefined();

    await writeFile(join(dir, FILE), EDITED);
    const edited = await run.pendingChange();
    expect(
      await run.decideChange({
        action: "discard",
        source: "file",
        hash: edited?.hash ?? "",
        decider: { via: "web" },
      }),
    ).toMatchObject({ ok: true });
    expect(await readFile(join(dir, FILE), "utf8")).toBe(V1);
  });

  test("web_run_pipeline_change_discard_refuses_stale", async () => {
    const run = await startRun();
    const found = await proposed(run);
    // (a) the proposal was taken back, and a hand edit of the file waits instead: the file is not put back
    await run.proposeChange({ yaml: "", summary: "taken back" });
    await writeFile(join(dir, FILE), EDITED);
    expect(
      await run.decideChange({
        action: "discard",
        source: "proposal",
        hash: found.hash,
        decider: { via: "web" },
      }),
    ).toMatchObject({ ok: false, code: "modified" });
    expect(await readFile(join(dir, FILE), "utf8")).toBe(EDITED);

    // (b) the file was edited again after it was shown
    const shown = await run.pendingChange();
    await writeFile(join(dir, FILE), PIPELINE("node -e 9"));
    expect(
      await run.decideChange({
        action: "discard",
        source: "file",
        hash: shown?.hash ?? "",
        decider: { via: "web" },
      }),
    ).toMatchObject({ ok: false, code: "modified" });
    expect(await readFile(join(dir, FILE), "utf8")).toBe(PIPELINE("node -e 9"));
  });

  test("web_run_pipeline_change_accept_proposal_over_edited_file", async () => {
    const run = await startRun();
    await writeFile(join(dir, FILE), EDITED);
    const found = await proposed(run);
    const context = await run.changeContext(found);
    expect(context.fileEdited).toBe(true);
    expect(found.info.source).toBe("proposal");

    // the file is changed again after it was shown: the proposal is not written over it
    await writeFile(join(dir, FILE), PIPELINE("node -e 8"));
    expect(
      await run.decideChange({
        action: "accept",
        source: "proposal",
        hash: found.hash,
        standing: found.info.standing,
        ...(context.fileHash === undefined ? {} : { fileHash: context.fileHash }),
        decider: { via: "web" },
      }),
    ).toMatchObject({ ok: false, code: "modified" });
    expect(await readFile(join(dir, FILE), "utf8")).toBe(PIPELINE("node -e 8"));

    // dropping the proposal leaves the file alone
    expect(
      await run.decideChange({
        action: "discard",
        source: "proposal",
        hash: found.hash,
        decider: { via: "web" },
      }),
    ).toMatchObject({ ok: true });
    expect(await readFile(join(dir, FILE), "utf8")).toBe(PIPELINE("node -e 8"));

    // the file as it is now, shown and confirmed: the proposal replaces it
    const second = await proposed(run);
    const fresh = await run.changeContext(second);
    expect(
      await run.decideChange({
        action: "accept",
        source: "proposal",
        hash: second.hash,
        standing: second.info.standing,
        ...(fresh.fileHash === undefined ? {} : { fileHash: fresh.fileHash }),
        decider: { via: "web" },
      }),
    ).toMatchObject({ ok: true });
    expect(await readFile(join(dir, FILE), "utf8")).toBe(PROPOSED);
  });
});
