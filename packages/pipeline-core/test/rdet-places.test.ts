/** TASK-RDET part 3: which places of plugins a run shows, and the bounds of a page's data. */
import { describe, expect, test } from "bun:test";
import {
  boundViewData,
  type PluginManifest,
  parseManifest,
  placeOf,
  runPlaces,
  VIEW_DATA_MAX_BYTES,
} from "../src/plugins";

const m = (id: string, extra: Record<string, unknown>): PluginManifest =>
  parseManifest(
    JSON.stringify({
      id,
      version: "1.0.0",
      api: 1,
      entry: "plugin.ts",
      tools: [{ name: "t", description: "T.", input: { type: "object", properties: {} } }],
      steps: [{ name: "pr", base: "agent" }],
      ...extra,
    }),
  );

const gh = m("gh", {
  step_cards: [
    { name: "pr", html: "ui/pr.html", kit: 1, when: { facts: ["pr"] } },
    { name: "always", html: "ui/a.html", kit: 1 },
    { name: "agentonly", html: "ui/b.html", kit: 1, when: { step_kinds: ["agent"] } },
  ],
  run_sections: [
    { name: "prs", builtin: "pull_request" },
    { name: "page", title: "PRs", html: "ui/prs.html", kit: 1 },
    { name: "later", html: "ui/l.html", kit: 9 },
  ],
  panels: [{ name: "cilog", html: "ui/cilog.html", kit: 1 }],
});
const other = m("zz", {
  step_cards: [{ name: "x", html: "ui/x.html", kit: 1, when: { step_kinds: ["gh.pr"] } }],
});

describe("rdet places of a run", () => {
  test("rdet_a_step_card_is_the_owners_and_filtered_by_its_facts", () => {
    const steps = [
      { slug: "impl", kind: "agent" },
      { slug: "pr", kind: "gh.pr" },
    ];
    const none = runPlaces([other, gh], steps);
    // The owner's cards only (another plugin's card on gh.pr is the project's choice, off), its own facts decide.
    expect(none.filter((p) => p.place === "step_cards").map((p) => `${p.step}:${p.name}`)).toEqual([
      "pr:always",
    ]);
    const withPr = runPlaces([gh], steps, (step, plugin) =>
      step === "pr" && plugin === "gh" ? { pr: { number: 1 } } : {},
    );
    expect(withPr.filter((p) => p.place === "step_cards").map((p) => p.name)).toEqual([
      "pr",
      "always",
    ]);
  });

  test("rdet_a_run_shows_the_sections_of_plugins_it_uses_and_never_lists_panels", () => {
    const places = runPlaces([gh], [{ slug: "pr", kind: "gh.pr" }]);
    expect(places.filter((p) => p.place === "run_sections")).toEqual([
      {
        plugin: "gh",
        plugin_title: "gh",
        place: "run_sections",
        name: "prs",
        title: "gh",
        builtin: "pull_request",
      },
      {
        plugin: "gh",
        plugin_title: "gh",
        place: "run_sections",
        name: "page",
        title: "PRs",
        page: { kit: 1 },
      },
    ]);
    expect(places.some((p) => p.place === "panels")).toBe(false);
    expect(
      runPlaces([gh], [{ slug: "impl", kind: "agent" }]).filter((p) => p.place === "run_sections"),
    ).toEqual([]);
    expect(placeOf(gh, "panels", "cilog")?.html).toBe("ui/cilog.html");
    expect(placeOf(gh, "run_sections", "later")).toBeUndefined();
    expect(placeOf(gh, "__proto__", "x")).toBeUndefined();
  });

  test("rdet_view_data_is_cut_visit_first_then_tools", () => {
    const big = "x".repeat(VIEW_DATA_MAX_BYTES);
    const d = {
      plugin: { id: "gh", version: "1" },
      run: { id: "r", status: "running", repos: [] },
      facts: { pr: { n: 1 } },
      visit: [big],
      tools: [1],
      options: {},
    };
    expect(boundViewData(d)).toMatchObject({ visit: [], tools: [1], facts: { pr: { n: 1 } } });
    expect(boundViewData({ ...d, tools: [big] })).toMatchObject({ visit: [], tools: [] });
  });
});
