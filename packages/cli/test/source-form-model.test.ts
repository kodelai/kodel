/** TASK-NXKZ: the models of the window's task source form and of the empty board (pure, no DOM). */
import { describe, expect, test } from "bun:test";
import type { SourceQueryFieldsView } from "@kodel-ai/node-client";
import { boardIsEmpty, boardProject } from "../../ui/src/board-model";
import {
  countWords,
  defaultForm,
  formChanged,
  formOf,
  formProblems,
  githubRepoOf,
  storedOf,
  toggleValue,
  trackerTiles,
  valueWords,
} from "../../ui/src/source-form-model";

const FIELDS: SourceQueryFieldsView = {
  groups: [
    { id: "issue", name: "Issue" },
    { id: "fields", name: "Issue fields of acme" },
  ],
  fields: [
    {
      id: "assignee",
      name: "Assignee",
      group: "issue",
      kind: "user",
      multi: true,
      ops: ["is", "any_of", "none_of"],
      search_values: true,
      native: { filter: true, sort: false },
    },
    {
      id: "priority",
      name: "Priority",
      group: "fields",
      kind: "option",
      multi: false,
      ops: ["is", "any_of", "none_of"],
      values: [
        { id: "Urgent", name: "Urgent" },
        { id: "High", name: "High" },
      ],
      sort: [
        { dir: "desc", label: "Urgent first" },
        { dir: "asc", label: "High first" },
      ],
      native: { filter: false, sort: false },
    },
    {
      id: "updated",
      name: "Updated",
      group: "issue",
      kind: "date",
      multi: false,
      ops: [],
      sort: [{ dir: "desc", label: "Newest first" }],
      native: { filter: false, sort: true },
    },
  ],
  me: { id: "octodev", name: "octodev" },
};

describe("nxkz the empty board", () => {
  test("nxkz_board_is_empty_only_with_local_source_and_no_tasks", () => {
    const base = { all: false, tasks: [], sessions: 0, sources: [{ kind: "local" }] };
    expect(boardIsEmpty(base)).toBe(true);
    expect(boardIsEmpty({ ...base, tasks: [{}] })).toBe(false);
    expect(boardIsEmpty({ ...base, sessions: 1 })).toBe(false);
    expect(boardIsEmpty({ ...base, sources: [{ kind: "local" }, { kind: "plugin:github" }] })).toBe(
      false,
    );
    // Not read yet: the columns, not a card that would flash.
    expect(boardIsEmpty({ ...base, tasks: undefined })).toBe(false);
    expect(boardIsEmpty({ ...base, sources: undefined })).toBe(false);
  });

  test("nxkz_board_start_hidden_on_all_projects_board", () => {
    expect(boardIsEmpty({ all: true, tasks: [], sessions: 0, sources: [{ kind: "local" }] })).toBe(
      false,
    );
  });

  test("g06_the_only_project_of_the_node_starts_on_the_board_of_all_projects_too", () => {
    expect(boardProject({ all: true }, ["locin-cli"])).toBe("locin-cli");
    expect(boardProject({ all: true }, ["locin-cli", "api"])).toBeUndefined();
    expect(boardProject({ all: true }, [])).toBeUndefined();
    expect(boardProject({ all: false, project: "api" }, ["api"])).toBe("api");
  });

  test("nxkz_tracker_picker_github_disabled_without_github_remote", () => {
    const none = trackerTiles({ repo: undefined, signedIn: true, hasGithub: false });
    expect(none[0]?.off).toBe("The project has no GitHub repository.");
    const ready = trackerTiles({ repo: "kodelai/kodel", signedIn: true, hasGithub: false });
    expect(ready[0]).toEqual({
      id: "github",
      title: "GitHub",
      text: "The issues of kodelai/kodel. The node is signed in to GitHub.",
    });
    expect(trackerTiles({ repo: "a/b", signedIn: false, hasGithub: false })[0]?.text).toContain(
      "Connect GitHub first",
    );
    expect(trackerTiles({ repo: "a/b", signedIn: true, hasGithub: true })[0]?.off).toBeDefined();
    // The others are a promise of the window, never chosen.
    expect(ready.slice(1).every((t) => t.off === "Coming later.")).toBe(true);
    expect(githubRepoOf([{ clone_url: "git@github.com:kodelai/kodel.git", primary: true }])).toBe(
      "kodelai/kodel",
    );
    expect(githubRepoOf([{ clone_url: "https://gitlab.com/a/b.git" }])).toBeUndefined();
  });
});

describe("nxkz the form of a source's selection", () => {
  test("nxkz_source_form_save_enabled_only_when_changed", () => {
    const saved = {
      where: [{ field: "priority", op: "any_of" as const, values: ["High", "Urgent"] }],
      order: [{ field: "updated", dir: "desc" as const }],
    };
    const was = formOf(saved);
    // The same values in another order are the same form.
    const same = { ...was, filters: [{ ...was.filters[0], values: ["Urgent", "High"] }] };
    expect(formChanged(same as typeof was, was)).toBe(false);
    const more = {
      ...was,
      filters: [toggleValue(was.filters[0] as (typeof was.filters)[0], { id: "Low", name: "Low" })],
    };
    expect(formChanged(more, was)).toBe(true);
    // The order of the sort lines counts.
    expect(
      formChanged(
        { ...was, order: [...was.order, { field: "priority", dir: "desc" }] },
        { ...was, order: [{ field: "priority", dir: "desc" }, ...was.order] },
      ),
    ).toBe(true);
  });

  test("nxkz_source_form_errors_next_to_control", () => {
    const form = {
      filters: [
        { field: "priority", op: "is" as const, values: [], labels: {} },
        { field: "effort", op: "is" as const, values: ["S"], labels: {} },
      ],
      order: [
        { field: "updated", dir: "desc" as const },
        { field: "updated", dir: "asc" as const },
        { field: "assignee", dir: "asc" as const },
      ],
    };
    expect(formProblems(form, FIELDS)).toEqual({
      "filter:0": "Pick at least one value",
      "filter:1": "The tracker no longer has this field: remove the filter",
      "order:1": "Already sorted by this above",
      "order:2": "The tracker cannot sort by this field",
    });
    const noSignIn = { ...FIELDS };
    delete noSignIn.me;
    expect(
      formProblems(
        { filters: [{ field: "assignee", op: "is", values: ["@me"], labels: {} }], order: [] },
        noSignIn,
      )["filter:0"],
    ).toContain("Nobody is signed in");
  });

  test("nxkz_source_form_defaults_and_stored_names", () => {
    const form = defaultForm(FIELDS);
    expect(form).toEqual({
      filters: [{ field: "assignee", op: "is", values: ["@me"], labels: {} }],
      order: [{ field: "updated", dir: "desc" }],
    });
    expect(valueWords(form.filters[0] as (typeof form.filters)[0], "@me", FIELDS)).toBe(
      "@octodev (you)",
    );
    const stored = storedOf(
      {
        ...form,
        filters: [
          ...form.filters,
          { field: "priority", op: "any_of", values: ["Urgent"], labels: {} },
        ],
      },
      FIELDS,
    );
    expect(stored.where?.[1]).toEqual({
      field: "priority",
      op: "any_of",
      values: ["Urgent"],
      name: "Priority",
    });
    expect(stored.order).toEqual([{ field: "updated", dir: "desc", name: "Updated" }]);
    expect(countWords({ matched: 38, total: 1240, exact: true }, "issues")).toBe(
      "38 of 1,240 issues",
    );
    expect(countWords({ matched: 38, total: 1240, exact: false }, "issues")).toBe(
      "at least 38 of 1,240 issues",
    );
  });
});
