/**
 * The change of a run's pipeline in the window: the words and buttons of the pin by the situation, the panel that
 * opens from it once, and the parts it shares with the proposal screen of Pipelines.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { PipelineChangeView } from "@kodel-ai/node-client";
import { EMPTY, openFromMain, panelsOf, roleOf } from "../../ui/src/panels-model";
import {
  bannerOf,
  EDIT_WARNING,
  panelStateOf,
  pinButtonsOf,
  REDACTED_REASON,
} from "../../ui/src/pipeline-change-model";
import { diffCounts, lineDiff, unchangedSteps } from "../../ui/src/pipelines-model";

const change = (extra: Partial<PipelineChangeView> = {}): PipelineChangeView => ({
  source: "proposal",
  summary: "Replace the agent step",
  pipeline: "dev",
  changes: [{ slug: "pr", changes: ["work", "checks"] }],
  total: 6,
  redo: ["the checks of pr run again"],
  hash: "h1",
  standing: "s1",
  yaml: "name: dev\nnodes: []\n",
  base_yaml: "name: dev\n",
  file_edited: false,
  file_hash: "f1",
  ...extra,
});

describe("the pin of a change of a run's pipeline", () => {
  test("run_pipeline_change_banner_model_a_proposal", () => {
    const b = bannerOf(change());
    expect(b).toMatchObject({
      title: "The agent proposed changes to this run's pipeline",
      discard: "Discard",
      canAccept: true,
      confirm: {},
    });
    // one line: no step count, no list of steps, no command of a terminal
    expect(JSON.stringify(b)).not.toMatch(/steps?\b|kodel /);
    expect(b.reason).toBeUndefined();
    expect(b.warning).toBeUndefined();
  });

  test("run_pipeline_change_banner_model_an_edited_file", () => {
    const b = bannerOf(change({ source: "file", watched: ".kodel/pipelines/dev.yaml" }));
    expect(b).toMatchObject({
      title: "The pipeline file of this run was edited",
      discard: "Put the file back",
      canAccept: true,
    });
    // putting the file back loses the edit: it is asked first
    expect(b.confirm.discard).toContain("lost");
    expect(b.confirm.accept).toBeUndefined();
  });

  test("run_pipeline_change_banner_model_a_refused_change_cannot_be_accepted", () => {
    const b = bannerOf(change({ refused: "the step pr was already run" }));
    expect(b.canAccept).toBe(false);
    expect(b.reason).toBe("the step pr was already run");
    expect(b.discard).toBe("Discard");
  });

  test("run_pipeline_change_banner_model_a_proposal_over_an_edited_file_warns_and_asks", () => {
    const b = bannerOf(change({ file_edited: true }));
    expect(b.warning).toBe(EDIT_WARNING);
    expect(b.confirm.accept).toContain("Replace the edit");
    // an edited file with no proposal has nothing to be written over
    expect(bannerOf(change({ source: "file", file_edited: true })).warning).toBeUndefined();
  });
});

describe("the panel of a change of a run's pipeline", () => {
  const ref = { kind: "pipeline-change", id: "r_1", project: "p" } as const;

  test("panels_pipeline_change_view_opens_once", () => {
    expect(roleOf(ref)).toBe("view");
    const once = openFromMain(EMPTY, ref, {}, 1200);
    const twice = openFromMain(once, ref, {}, 1200);
    expect(panelsOf(once)).toHaveLength(1);
    expect(panelsOf(twice)).toHaveLength(1);
    expect(panelsOf(twice)[0]?.tabs).toHaveLength(1);
    // another run's change takes the place of this one in the view panel
    const other = openFromMain(twice, { ...ref, id: "r_2" }, {}, 1200);
    expect(panelsOf(other)).toHaveLength(1);
    expect(panelsOf(other)[0]?.tabs[0]?.trail[0]?.id).toBe("r_2");
  });

  test("pipeline_change_panel_model_reads_the_diff_and_the_unchanged_steps", () => {
    const c = change();
    const counts = diffCounts(lineDiff(c.base_yaml, c.yaml));
    expect(counts).toEqual({ add: 1, del: 0 });
    // an empty base reads as all added
    expect(diffCounts(lineDiff("", c.yaml)).add).toBeGreaterThan(0);
    expect(unchangedSteps(c.changes, c.total)).toBe(5);
  });
});

describe("what the window shows by the state of the change", () => {
  test("run_pipeline_change_banner_model_redacted_text_cannot_be_accepted_here", () => {
    const b = bannerOf(change({ redacted: true }));
    expect(b.canAccept).toBe(false);
    expect(b.reason).toBe(REDACTED_REASON);
    // the engine's own refusal is the reason when there is one
    expect(bannerOf(change({ redacted: true, refused: "x" })).reason).toBe("x");
    expect(pinButtonsOf(change({ redacted: true }), true).accept).toBe(false);
  });

  test("run_pipeline_change_no_change_no_pin", () => {
    expect(pinButtonsOf(undefined, true)).toEqual({
      pin: false,
      open: false,
      discard: false,
      accept: false,
    });
  });

  test("run_pipeline_change_a_device_that_may_not_decide_sees_open_only", () => {
    expect(pinButtonsOf(change(), false)).toEqual({
      pin: true,
      open: true,
      discard: false,
      accept: false,
    });
    expect(pinButtonsOf(change(), true)).toMatchObject({ discard: true, accept: true });
  });

  test("pipeline_change_panel_model_a_change_that_is_gone_is_said_so", () => {
    expect(panelStateOf(null)).toBe("reading");
    expect(panelStateOf(undefined)).toBe("gone");
    expect(panelStateOf(change())).toBe("shown");
  });
});

describe("the parts shared with the proposal screen of Pipelines", () => {
  const src = (f: string) => readFileSync(new URL(`../../ui/src/${f}`, import.meta.url), "utf8");

  test("pipelines_proposal_screen_unchanged_after_extract", () => {
    const parts = src("pipeline-parts.tsx");
    const screen = src("pipelines.tsx");
    for (const name of ["ChangesList", "DiffBox", "plural"])
      expect(parts).toMatch(new RegExp(`export (function|const) ${name}\\b`));
    // the proposal screen takes the parts and keeps no copy of them
    expect(screen).toMatch(/from "\.\/pipeline-parts"/);
    expect(screen).not.toMatch(/(function|const) (ChangesList|DiffBox|CHANGE_WORDS)\b/);
    // and the screen of a run's change builds on the same parts
    expect(src("pipeline-change.tsx")).toMatch(
      /ChangesList[\s\S]*DiffBox[\s\S]*from "\.\/pipeline-parts"/,
    );
  });
});
