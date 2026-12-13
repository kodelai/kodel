import { describe, expect, test } from "bun:test";
import type { ProposalView } from "@kodel-ai/node-client";
import {
  acceptBody,
  acceptProblem,
  appliedCount,
  backToProposed,
  change,
  EMPTY_DRAFT,
  isEdited,
  isNeeded,
  rowsOf,
  rowWidens,
  toggleDropped,
  typeCredential,
} from "../../ui/src/card-settings-model";
import { changesOf, formProblem } from "../../ui/src/settings-form-model";

const view: ProposalView = {
  id: "sp_0123456789ab",
  title: "Isolate the runs of etude",
  scope: "project",
  project: "etude",
  state: "waits",
  by: "manager",
  proposed_at: 1,
  groups: [
    {
      scope: "project",
      owner: "etude",
      section: "runs",
      section_label: "Runs",
      rows: [
        {
          setting: "project.worktree.mode",
          label: "Own worktree for each run",
          help: "",
          effect: "next_run",
          kind: "value",
          control: {
            kind: "choice",
            as: "seg",
            options: [
              { value: "auto", label: "On" },
              { value: "off", label: "Off" },
            ],
          },
          was: "off",
          to: "auto",
        },
      ],
    },
    {
      scope: "node",
      owner: "",
      section: "sandbox",
      section_label: "Sandbox",
      rows: [
        {
          setting: "node.sandbox.mode",
          label: "Sandbox",
          help: "",
          effect: "next_agent",
          kind: "value",
          control: {
            kind: "choice",
            as: "seg",
            options: [
              { value: "none", label: "None" },
              { value: "disk", label: "Disk" },
              { value: "docker", label: "Docker" },
            ],
          },
          requires: { when: "docker", settings: ["node.sandbox.docker.image"] },
          was: "none",
          to: "disk",
        },
        {
          setting: "node.sandbox.docker.image",
          label: "Docker image",
          help: "",
          effect: "next_agent",
          kind: "value",
          control: { kind: "text" },
          optional: true,
          required: true,
          was: null,
        },
      ],
    },
    {
      scope: "project",
      owner: "etude",
      section: "secrets",
      section_label: "Secrets",
      rows: [
        {
          setting: "project.secrets.API_KEY",
          label: "Secret",
          help: "",
          effect: "now",
          kind: "stored",
          control: { kind: "stored" },
          was_stored: false,
          action: "set",
        },
      ],
    },
  ],
};

describe("TASK-9W9E the card of a settings proposal", () => {
  test("9w9e_an_edit_marks_the_row_and_back_to_proposed_clears_it", () => {
    const sandbox = rowsOf(view)[1];
    if (sandbox === undefined) throw new Error("no row");
    const edited = change(EMPTY_DRAFT, sandbox.setting, "none");
    expect(isEdited(sandbox, edited)).toBe(true);
    expect(isEdited(sandbox, change(EMPTY_DRAFT, sandbox.setting, "disk"))).toBe(false);
    expect(isEdited(sandbox, backToProposed(edited, sandbox.setting))).toBe(false);
  });

  test("9w9e_choosing_docker_adds_the_image_row_and_accept_waits_for_it", () => {
    const image = rowsOf(view)[2];
    if (image === undefined) throw new Error("no row");
    let draft = typeCredential(EMPTY_DRAFT, "project.secrets.API_KEY", "s3cr3t");
    expect(isNeeded(image, view, draft)).toBe(false);
    draft = change(draft, "node.sandbox.mode", "docker");
    expect(isNeeded(image, view, draft)).toBe(true);
    expect(acceptProblem(view, draft)).toBe("Docker image is needed: fill it in.");
    draft = change(draft, "node.sandbox.docker.image", "kodel/agent:1");
    expect(acceptProblem(view, draft)).toBeUndefined();
    expect(appliedCount(view, draft)).toBe(4);
    expect(acceptBody(view, draft, "card:x").overrides).toEqual({
      "node.sandbox.mode": "docker",
      "node.sandbox.docker.image": "kodel/agent:1",
    });
  });

  test("9w9e_accept_waits_for_every_credential_that_is_set", () => {
    expect(acceptProblem(view, EMPTY_DRAFT)).toBe("Enter the Secret, or leave that line out.");
    const left = toggleDropped(EMPTY_DRAFT, "project.secrets.API_KEY");
    expect(acceptProblem(view, left)).toBeUndefined();
  });

  test("9w9e_the_accept_body_carries_only_edits_drops_credentials_and_what_was_seen", () => {
    let draft = toggleDropped(EMPTY_DRAFT, "project.worktree.mode");
    draft = typeCredential(draft, "project.secrets.API_KEY", "s3cr3t");
    const body = acceptBody(view, draft, "card:x");
    expect(body).toEqual({
      dropped: ["project.worktree.mode"],
      credentials: { "project.secrets.API_KEY": "s3cr3t" },
      seen: { "node.sandbox.mode": "none" },
      via: "card:x",
    });
  });

  test("9w9e_every_line_left_out_cannot_be_accepted", () => {
    let draft = EMPTY_DRAFT;
    for (const setting of [
      "project.worktree.mode",
      "node.sandbox.mode",
      "project.secrets.API_KEY",
    ]) {
      draft = toggleDropped(draft, setting);
    }
    expect(acceptProblem(view, draft)).toBe("Every line is left out: discard it instead.");
  });
});

describe("TASK-9W9E the form of a settings section", () => {
  const views = [
    {
      id: "project.agents.max_runs",
      scope: "project" as const,
      section: "agents",
      label: "Runs of one task at once",
      help: "",
      effect: "next_agent" as const,
      kind: "value" as const,
      control: { kind: "number" as const, min: 1, max: 64 },
      value: 1,
      source: "default" as const,
    },
    {
      id: "project.agents.max",
      scope: "project" as const,
      section: "agents",
      label: "Agents of this project at once",
      help: "",
      effect: "next_agent" as const,
      kind: "value" as const,
      control: { kind: "number" as const },
      optional: true as const,
      source: "default" as const,
    },
  ];

  test("9w9e_the_form_sends_only_changed_keys_with_what_it_showed", () => {
    expect(changesOf(views, { "project.agents.max_runs": 1 })).toEqual([]);
    expect(changesOf(views, { "project.agents.max_runs": 3, "project.agents.max": null })).toEqual([
      { setting: "project.agents.max_runs", from: 1, to: 3 },
    ]);
    expect(formProblem(views, { "project.agents.max_runs": null })).toBe(
      "Runs of one task at once cannot be empty.",
    );
    expect(formProblem(views, { "project.agents.max": null })).toBeUndefined();
  });
});

test("9w9e_a_line_widens_only_at_the_values_that_widen", () => {
  const sandbox = {
    setting: "node.sandbox.mode",
    label: "Sandbox",
    help: "",
    effect: "next_agent" as const,
    kind: "value" as const,
    control: { kind: "switch" as const },
    widens: true as const,
    widens_with: ["none"],
    was: "none",
    to: "disk",
  };
  expect(rowWidens(sandbox, EMPTY_DRAFT)).toBe(false);
  const toNone = change(EMPTY_DRAFT, sandbox.setting, "none");
  expect(rowWidens(sandbox, toNone)).toBe(true);
  expect(rowWidens(sandbox, toggleDropped(toNone, sandbox.setting))).toBe(false);
  // a setting that widens at any value still does
  const { widens_with: _, ...any } = sandbox;
  expect(rowWidens(any, EMPTY_DRAFT)).toBe(true);
});
