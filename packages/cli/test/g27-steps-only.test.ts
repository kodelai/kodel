/**
 * G-27: GitHub's tools go only to the steps that name it. The window says so where it promises them, and one press puts
 * the step that opens the pull request into a pipeline of the project, as a draft.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { localRegistry } from "@kodel-ai/local";
import type { NodeClient, PipelineEdit, ProjectConnectorView } from "@kodel-ai/node-client";
import { editPipelineText, labelsOf, parsePipeline } from "@kodel-ai/pipeline-core";
import { parseManifest, withPluginKinds } from "@kodel-ai/pipeline-core/plugins";
import { projectBadge, stepToolsLine } from "../../ui/src/connectors-model";
import { draftPullRequestStep, dropDraft, sessionOf } from "../../ui/src/pipeline-session";
import { hasPullRequest, lastStep, TEMPLATES } from "../../ui/src/pipelines-model";
import { specView } from "../src/web/pipelines";

const github = (over: Partial<ProjectConnectorView["facts"]> = {}): ProjectConnectorView => ({
  id: "github",
  title: "GitHub",
  transport: "plugin",
  source: "node",
  facts: {
    id: "github",
    state: "ready",
    tools: ["pr_get", "pr_open"],
    explicit: ["pr_get", "pr_open"],
    grant: "all",
    ...over,
  },
});

const manifest = parseManifest(
  readFileSync(join(import.meta.dir, "../../../plugins/github/kodel-plugin.json"), "utf8"),
  { bundled: true },
);
const registry = withPluginKinds(localRegistry(), [manifest]);
const feature = TEMPLATES.find((t) => t.name === "feature")?.yaml ?? "";
const spec = specView(parsePipeline(feature, { registry }), { registry });

describe("G-27: who gets GitHub's tools", () => {
  test("g27_tools_kept_for_named_steps_are_not_called_all_tools", () => {
    expect(projectBadge(github()).text).toBe("By step");
    expect(stepToolsLine(github())).toBe("Only for steps that name GitHub, such as github.pr");
    // Tools every agent gets read as before.
    expect(projectBadge(github({ explicit: undefined })).text).toBe("All tools");
    expect(stepToolsLine(github({ explicit: undefined }))).toBeUndefined();
    expect(stepToolsLine(github({ explicit: ["pr_open"] }))).toStartWith("1 of them only");
  });

  test("g27_a_pipeline_with_a_pull_request_step_is_known_by_its_kinds", () => {
    expect(hasPullRequest(["agent", "human"])).toBe(false);
    expect(hasPullRequest(["agent", "github.pr"])).toBe(true);
    expect(hasPullRequest(["agent", ["agent", "pr"]])).toBe(true);
    expect(lastStep(spec)).toBe("final-approval");
  });
});

describe("G-27: one press into the step", () => {
  const holder = globalThis as { localStorage?: unknown };
  const before = holder.localStorage;
  beforeAll(() => {
    const items = new Map<string, string>();
    holder.localStorage = {
      getItem: (k: string) => items.get(k) ?? null,
      setItem: (k: string, v: string) => items.set(k, v),
      removeItem: (k: string) => items.delete(k),
    };
  });
  afterAll(() => {
    if (before === undefined) delete holder.localStorage;
    else holder.localStorage = before;
  });

  test("g27_the_step_is_drafted_at_the_end_and_nothing_is_saved", async () => {
    const saved: unknown[] = [];
    const api = {
      pipelines: async () => ({ step_kinds: [{ kind: "github.pr", title: "Pull request" }] }),
      pipeline: async () => ({ name: "feature", yaml: feature, hash: "h", spec, versions: [] }),
      checkPipeline: async (text: string, _base: unknown, edits: PipelineEdit[]) => {
        const yaml = editPipelineText(text, edits, (n) => labelsOf(registry, n));
        const read = specView(parsePipeline(yaml, { registry }), { registry });
        return { ok: true, yaml, issues: [], spec: read };
      },
      savePipeline: async (body: unknown) => saved.push(body),
    } as unknown as NodeClient;
    expect(await draftPullRequestStep(api, "g27", "feature")).toBe("pull-request");
    const s = sessionOf("g27", "feature");
    expect(s.selected).toBe("pull-request");
    expect(s.spec?.edges).toContainEqual({
      from: "final-approval",
      to: "pull-request",
      when: "approved",
    });
    // The permission to push is the person's to give (G-29).
    expect(s.draft?.text).not.toContain("push:");
    expect(saved).toEqual([]);
    dropDraft("g27", "feature");
  });
});
