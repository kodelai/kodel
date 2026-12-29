/**
 * G-28 and G-29: a pipeline with a pull request step is made in the form, without YAML: the kinds the form offers, the
 * step it adds (which the engine reads at once), the settings of its kind, and the warning about `push: true`.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { localRegistry } from "@kodel-ai/local";
import {
  editPipelineText,
  labelsOf,
  type PipelineEdit,
  parsePipeline,
} from "@kodel-ai/pipeline-core";
import { parseManifest, withPluginKinds } from "@kodel-ai/pipeline-core/plugins";
import {
  addProblem,
  kindGroups,
  kindOn,
  pushWarning,
  settingOf,
  settingValues,
  TEMPLATES,
} from "../../ui/src/pipelines-model";
import { specView, stepKindsOf } from "../src/web/pipelines";

const manifestText = readFileSync(
  join(import.meta.dir, "../../../plugins/github/kodel-plugin.json"),
  "utf8",
);
const manifest = parseManifest(manifestText, { bundled: true });
const registry = withPluginKinds(localRegistry(), [manifest]);
const host = (off?: string) =>
  ({
    registry,
    pluginStepKinds: () =>
      (manifest.steps ?? []).map((step) => ({
        kind: `github.${step.name}`,
        plugin: "github",
        pluginTitle: "GitHub",
        step,
        push: true,
        ...(off === undefined ? {} : { off }),
      })),
  }) as never as Parameters<typeof stepKindsOf>[0];

const feature = TEMPLATES.find((t) => t.name === "feature")?.yaml ?? "";
const change = (text: string, edits: PipelineEdit[]) =>
  editPipelineText(text, edits, (n) => labelsOf(registry, n));
const add = (after: string, slug: string, kind: string): PipelineEdit => ({
  op: "add_step",
  after,
  slug,
  kind,
});

describe("G-28: the form adds every kind of step", () => {
  test("g28_each_kind_added_reads_as_a_pipeline_at_once", () => {
    for (const kind of ["agent", "command", "human", "pr", "ci", "merge", "github.pr"]) {
      for (const after of ["impl", "final-approval"]) {
        const shown = specView(parsePipeline(feature, { registry }), host());
        const problem = addProblem(shown, after, kind);
        // CI has no last place in a pipeline: the form says so, and the engine's edit refuses it.
        expect(problem !== undefined).toBe(kind === "ci" && after === "final-approval");
        if (problem !== undefined) {
          expect(() => change(feature, [add(after, "new", kind)])).toThrow("add that step first");
          continue;
        }
        const spec = parsePipeline(change(feature, [add(after, "new", kind)]), { registry });
        expect(spec.nodes.find((n) => n.slug === "new")?.kind).toBe(kind);
      }
    }
  });

  test("g28_a_failed_pull_request_goes_back_to_the_agent_that_made_the_change", () => {
    const text = change(feature, [add("review", "pr", "pr"), add("pr", "ci", "ci")]);
    const spec = parsePipeline(text, { registry });
    const ways = (slug: string) =>
      spec.edges.filter((e) => e.from === slug).map((e) => `${e.when}>${e.to}`);
    expect(ways("review").sort()).toEqual(["blocking_findings>impl", "passed>pr"]);
    expect(ways("pr").sort()).toEqual(["conflicts>impl", "failed>impl", "passed>ci"]);
    expect(ways("ci")).toContain("failed>impl");
  });

  test("g28_a_kind_named_like_a_part_of_an_object_is_added_like_any_other", () => {
    expect(change(feature, [add("impl", "new", "constructor")])).toContain("kind: constructor");
  });

  test("g28_a_merge_stands_on_the_persons_step_and_is_refused_without_one", () => {
    const spec = parsePipeline(change(feature, [add("final-approval", "merge", "merge")]), {
      registry,
    });
    expect(spec.nodes.find((n) => n.slug === "merge")?.params.approval).toBe("final-approval");
    const alone = "name: p\nnodes:\n  - slug: impl\n    kind: agent\n    prompt: do\n";
    expect(() => change(alone, [add("impl", "merge", "merge")])).toThrow("where you decide");
  });

  test("g28_the_kinds_come_with_the_settings_of_their_manifest", () => {
    const kinds = stepKindsOf(host());
    const pr = kinds.find((k) => k.kind === "github.pr");
    expect(pr).toMatchObject({ settings_at: "settings", push: true, plugin: { title: "GitHub" } });
    expect(Object.keys(pr?.settings?.properties ?? {})).toContain("wait_ci");
    expect(kinds.map((k) => k.kind)).toEqual(expect.arrayContaining(["pr", "ci", "merge"]));

    const text = change(feature, [
      add("final-approval", "open", "github.pr"),
      { op: "set", path: ["nodes", 6, "settings", "draft"], value: false },
    ]);
    const node = specView(parsePipeline(text, { registry }), host()).nodes[6];
    if (node === undefined) throw new Error("the step is there");
    expect(settingValues(node, pr)).toMatchObject({ draft: false, wait_ci: true });
  });

  test("g28_a_plugin_that_is_off_is_shown_and_not_offered_as_on", () => {
    // GitHub never turned on: the node knows no kind of it, and the form still names it.
    const none = stepKindsOf({ registry: localRegistry() });
    const shown = kindGroups(none).flatMap((g) => g.kinds);
    expect(shown.find((k) => k.kind === "github.pr")?.off).toBeDefined();
    expect(kindOn(none, "github.pr")).toBe(false);
    expect(kindOn(stepKindsOf(host("turned off")), "github.pr")).toBe(false);
    expect(kindOn(stepKindsOf(host()), "github.pr")).toBe(true);
    // Named once when the node knows it.
    const both = kindGroups(stepKindsOf(host("turned off"))).flatMap((g) => g.kinds);
    expect(both.filter((k) => k.kind === "github.pr")).toHaveLength(1);
  });

  test("g28_an_emptied_setting_goes_back_to_the_default", () => {
    expect(settingOf({ type: "string" }, "  ")).toBeUndefined();
    expect(settingOf({ type: "integer" }, "4")).toBe(4);
    expect(settingOf({ type: "integer" }, "many")).toBe("many");
  });
});

describe("G-29: push is asked for, never turned on by itself", () => {
  test("g29_a_step_that_pushes_says_it_cannot_until_the_person_allows_it", () => {
    const text = change(feature, [add("final-approval", "open", "github.pr")]);
    expect(text).not.toContain("push:");
    const before = specView(parsePipeline(text, { registry }), host()).nodes[6];
    expect(before).toMatchObject({ push_missing: true });
    expect(pushWarning("github.pr")).toContain("push: true");

    const allowed = change(text, [{ op: "set", path: ["nodes", 6, "push"], value: true }]);
    const after = specView(parsePipeline(allowed, { registry }), host()).nodes[6];
    expect(after?.push).toBe(true);
    expect(after?.push_missing).toBeUndefined();
  });

  test("g29_no_warning_for_a_step_kodel_pushes_for_itself", () => {
    const text = change(feature, [add("final-approval", "open", "pr")]);
    const view = specView(parsePipeline(text, { registry }), host());
    expect(view.nodes.some((n) => n.push_missing)).toBe(false);
  });
});
