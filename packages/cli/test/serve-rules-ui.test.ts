/** The e2e of the GitHub plugin (F19): the window edits a project's `serve.start` rules (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { AutostartView } from "@kodel-ai/node-client";
import { NO_START_RULE, START_EMPTY, withDefaultRules } from "@kodel-ai/pipeline-core/serve";
import { stopProblem } from "../../ui/src/board-model";
import {
  modeWords,
  moved,
  newRule,
  refusalOf,
  rulesDraftOf,
  rulesProblem,
  ruleWords,
  sameRules,
  startOf,
  withValue,
} from "../../ui/src/serve-rules-model";

describe("f19 the rules of serve.start in the window", () => {
  test("e2e_github_f19_no_rule_nothing_and_rules_are_three_states_kept_apart", () => {
    // Absent: no rule written, the one-pipeline default; a save sends null, which takes the key away.
    const none = rulesDraftOf(undefined);
    expect(none.mode).toBe("default");
    expect(startOf(none)).toBeNull();
    // `[]`: the node starts nothing on its own, and it is written as it is.
    const nothing = rulesDraftOf([]);
    expect(nothing.mode).toBe("none");
    expect(startOf(nothing)).toEqual([]);
    expect(sameRules(none, nothing)).toBe(false);
    // Rules: sent back as they were read, the engine kept.
    const read = [
      {
        pipeline: "dev",
        engine: "codex",
        match: { source: ["github"], status: ["todo", "ready"], approval: "any" as const },
      },
      { pipeline: "triage" },
    ];
    const rules = rulesDraftOf(read);
    expect(rules.mode).toBe("rules");
    expect(startOf(rules)).toEqual(read);
    expect(sameRules(rules, rulesDraftOf(read))).toBe(true);
  });

  test("e2e_github_f19_each_state_says_what_the_node_does", () => {
    expect(modeWords("default", ["dev"])).toContain("starts every todo task you approved with dev");
    expect(modeWords("default", ["dev", "triage"])).toContain("starts nothing on its own");
    expect(modeWords("none", ["dev"])).toContain("starts no task on its own");
    expect(modeWords("rules", ["dev"])).toContain("The first rule");
  });

  test("e2e_github_f19_rules_are_added_moved_and_checked_before_a_save", () => {
    const a = newRule(["dev", "triage"]);
    expect(a.pipeline).toBe("dev");
    const b = { ...newRule(["triage"]), sources: ["github"], priorities: ["urgent", "high"] };
    const list = moved([a, b], 1, -1);
    expect(list.map((r) => r.pipeline)).toEqual(["triage", "dev"]);
    expect(moved(list, 0, -1)).toEqual(list);
    expect(startOf({ mode: "rules", rules: list })).toEqual([
      { pipeline: "triage", match: { source: ["github"], priority: ["urgent", "high"] } },
      { pipeline: "dev" },
    ]);
    expect(ruleWords(b)).toBe(
      "Takes todo tasks from github of priority urgent or high that you approved",
    );
    expect(rulesProblem({ mode: "rules", rules: [] })).toContain("Add a rule");
    expect(rulesProblem({ mode: "rules", rules: [{ ...a, pipeline: "" }] })).toBe(
      "Rule 1 names no pipeline",
    );
    expect(rulesProblem({ mode: "none", rules: [] })).toBeUndefined();
  });

  test("e2e_github_f19_the_node_s_refusals_go_to_the_rule_or_the_list", () => {
    expect(
      refusalOf("settings_invalid", 'serve.start.1: the project has no pipeline "deploy"'),
    ).toEqual({ rule: 1, text: 'This project has no pipeline "deploy".' });
    expect(
      refusalOf(
        "settings_invalid",
        'serve.start.0.match.source: the project has no task source "jira"',
      ),
    ).toEqual({ rule: 0, text: 'This project has no task source "jira".' });
    const checkout = refusalOf(
      "config_in_checkout",
      "the serve block of this project is in its checkout's .kodel/config.yaml: change it there",
    );
    expect(checkout.inCheckout).toBe(true);
    expect(checkout.rule).toBeUndefined();
    expect(refusalOf(undefined, "the node is not reachable")).toEqual({
      text: "the node is not reachable",
    });
  });

  test("e2e_github_f19_a_name_with_a_comma_is_kept_whole", () => {
    const read = rulesDraftOf([{ pipeline: "dev", match: { status: ["Done, archived"] } }]);
    expect(startOf(read)).toEqual([{ pipeline: "dev", match: { status: ["Done, archived"] } }]);
    expect(withValue(["todo"], "  ready ")).toEqual(["todo", "ready"]);
    expect(withValue(["todo"], "todo")).toEqual(["todo"]);
    expect(withValue(["todo"], " ")).toEqual(["todo"]);
  });

  test("e2e_github_f19_the_board_s_banner_leads_to_the_rules", () => {
    const view = (why: string) =>
      ({ setting: true, enabled: true, why }) as unknown as AutostartView;
    // The node's own words: no rule, several pipelines and no rule, and `[]`.
    const several = withDefaultRules({ start: [], no_rule: NO_START_RULE } as never, [
      "a",
      "b",
    ]).no_rule;
    for (const why of [NO_START_RULE, START_EMPTY, several ?? ""]) {
      expect(stopProblem(view(why))?.rules).toBe(true);
    }
    // A rule's engine is a problem of the committed config, which this editor does not fix.
    expect(
      stopProblem(
        view(
          "serve.start[0].engine is used only as committed: commit .kodel/config.yaml or put the rule back as it was",
        ),
      )?.rules,
    ).toBeUndefined();
    expect(
      stopProblem(view("claude is not signed in for the agents' sandbox"))?.rules,
    ).toBeUndefined();
  });
});
