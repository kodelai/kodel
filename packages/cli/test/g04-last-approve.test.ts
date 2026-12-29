/** G-04: the last decision of a run says where the code is left and whether there is a pull request. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalHost, localRegistry } from "@kodel-ai/local";
import type { GateEnds } from "@kodel-ai/node-client";
import { parsePipeline, stepsAfterApproval } from "@kodel-ai/pipeline-core";
import { endsLine } from "../../ui/src/gate-ends";
import { pipelineEnds, TEMPLATES } from "../../ui/src/pipelines-model";
import { loadGateDetail } from "../src/tui/gate";
import { specView } from "../src/web/pipelines";

const registry = localRegistry();
const read = (name: string) =>
  parsePipeline(TEMPLATES.find((t) => t.name === name)?.yaml ?? "", { registry });

const line = (ends: GateEnds, over: { changed?: false; pr?: number } = {}) =>
  endsLine({
    ends,
    changes: { kind: over.changed === false ? "none" : "changes" } as never,
    ...(over.pr === undefined ? {} : { code: { pr: { number: over.pr } } as never }),
  });

describe("G-04: the words", () => {
  test("g04_the_line_names_the_branch_and_the_pull_request", () => {
    const branch = "kodel/r1";
    expect(line({ next: [], branch, uncommitted: 2 })).toBe(
      "Finishes the run. 2 files stay uncommitted in branch kodel/r1. No pull request.",
    );
    expect(line({ next: [], branch, uncommitted: 1 })).toContain("1 file stays uncommitted");
    expect(line({ next: [], branch, uncommitted: 0 }, { pr: 7 })).toBe(
      "Finishes the run. Changes are committed in branch kodel/r1. Pull request #7 stays open.",
    );
    expect(line({ next: [], uncommitted: 3 })).toContain("in the project folder");
    expect(line({ next: [], branch, uncommitted: 0 }, { changed: false })).toContain(
      "No files changed.",
    );
    expect(line({ next: [], branch })).toContain("Changes stay in branch kodel/r1.");
    const pr = [{ slug: "pull-request", kind: "github.pr" }];
    expect(line({ next: pr, branch, uncommitted: 2 })).toBe(
      "2 files are uncommitted in branch kodel/r1. Opens a pull request.",
    );
    expect(line({ next: [{ slug: "merge", kind: "merge" }], uncommitted: 0 }, { pr: 7 })).toContain(
      "Merges pull request #7.",
    );
    expect(endsLine(undefined)).toBeUndefined();
  });

  test("g04_a_gate_with_another_decision_after_it_is_not_the_last", () => {
    const feature = read("feature");
    expect(stepsAfterApproval(feature, "plan-approval", registry)).toBeUndefined();
    expect(stepsAfterApproval(feature, "final-approval", registry)).toEqual([]);
  });

  test("g04_a_pipeline_says_how_it_ends", () => {
    const ends = (name: string) => pipelineEnds(specView(read(name), { registry }));
    expect(ends("feature")).toBe("Ends with changes in a branch, no pull request");
    expect(ends("pull-request")).toBe("Ends with an open pull request, not merged");
  });
});

describe("G-04: a run at its last gate", () => {
  let dir: string;
  const git = (...args: string[]) =>
    execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "kodel-g04-")));
    git("init", "-q", "-b", "main");
    await writeFile(join(dir, "a.txt"), "a\n");
    await writeFile(join(dir, ".gitignore"), ".kodel/\n");
    git("add", "-A");
    git("commit", "-q", "-m", "first");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  test("g04_the_gate_counts_the_files_left_out_of_the_commit", async () => {
    const spec = parsePipeline(
      [
        "name: fix",
        "nodes:",
        "  - { slug: impl, kind: agent, prompt: x }",
        "  - { slug: approval, kind: human, prompt: look }",
        "edges:",
        "  - { from: impl, to: approval }",
        "  - { from: approval, to: impl, when: rejected }",
        "",
      ].join("\n"),
    );
    const host = new LocalHost(spec, { root: dir, heartbeatMs: 0 });
    const { run } = await host.start("t");
    await writeFile(join(dir, "a.txt"), "b\n");
    await writeFile(join(dir, "new.txt"), "n\n");
    await run.completeStep("impl", 1);
    await run.settle();
    const detail = await loadGateDetail({ open: async () => run }, run.runId, Date.now());
    expect(detail?.ends).toEqual({ next: [], uncommitted: 2 });
    git("add", "-A");
    git("commit", "-q", "-m", "work");
    const after = await loadGateDetail({ open: async () => run }, run.runId, Date.now());
    expect(after?.ends).toEqual({ next: [], uncommitted: 0 });
  });
});
