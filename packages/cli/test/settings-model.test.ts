/** The settings screen of a project works out what changed without drawing (`packages/ui`). */
import { describe, expect, test } from "bun:test";
import type { ProjectSettings } from "@kodel-ai/node-client";
import { changeOf, draftOf, policyText, sameDraft } from "../../ui/src/settings-model";

const saved: ProjectSettings = {
  tasks: {
    store: "home",
    sources: [{ kind: "local", name: "local", options: {}, create: "agent", transition: "agent" }],
    default_create: "local",
  },
  agents: { max_runs: 1, max_parallel: 8 },
  pipelines: { store: "home" as const, chosen: false },
};

describe("9w9e the settings screen sends each value with what it showed", () => {
  test("9w9e_the_screen_sends_only_the_values_that_changed", () => {
    const draft = draftOf(saved);
    expect(changeOf(saved, draft)).toEqual({ values: [], bring: false });
    expect(changeOf(saved, { ...draft, store: "project" }).values).toEqual([
      { setting: "project.tasks.store", from: "home", to: "project" },
    ]);
    expect(sameDraft(draft, { ...draft, store: "project" })).toBe(false);
  });
});

describe("task_8hwk the task sources on the settings screen", () => {
  const two: ProjectSettings = {
    ...saved,
    tasks: {
      store: "home",
      sources: [
        { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
        {
          kind: "plugin:tracker",
          name: "tracker",
          prefix: "MDA",
          options: { space: "MDA" },
          create: "person",
          transition: "person",
        },
      ],
      default_create: "local",
    },
  };

  test("task_8hwk_the_screen_sends_the_sources_back_with_the_new_prefix_and_the_default", () => {
    const draft = draftOf(two);
    expect(draft).toMatchObject({ prefix: "", defaultCreate: "local" });
    expect(changeOf(two, { ...draft, defaultCreate: "tracker" })).toEqual({
      values: [{ setting: "project.tasks.default_create", from: "local", to: "tracker" }],
      bring: false,
    });
    // A new prefix of the local source keeps the other sources as they were.
    expect(changeOf(two, { ...draft, prefix: "KDL" })).toEqual({
      values: [],
      bring: false,
      sources: [
        {
          kind: "local",
          name: "local",
          options: {},
          create: "agent",
          transition: "agent",
          prefix: "KDL",
        },
        {
          kind: "plugin:tracker",
          name: "tracker",
          prefix: "MDA",
          options: { space: "MDA" },
          create: "person",
          transition: "person",
        },
      ],
    });
  });
});

describe("task_v6xe the policies of a source on the settings screen", () => {
  test("task_v6xe_the_screen_says_who_may_create_and_move", () => {
    expect(policyText({ kind: "local", create: "agent", transition: "agent" })).toBe(
      "create and status: you and the agent",
    );
    expect(policyText({ kind: "plugin:t", create: "person", transition: "off" })).toBe(
      "create: you · status: nobody",
    );
  });
});
