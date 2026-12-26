/**
 * The editor of a project's `serve.start` rules (`packages/ui/src/serve-rules.tsx`, F19 of the GitHub e2e), drawn
 * against a fake node: changes not saved yet outlive a save of another section, rules changed elsewhere are not
 * written over, rules kept in the checkout are shown and not offered, and the node's refusals go where they belong.
 */
import { installMiniDom, type MiniElement } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, expect, test } from "bun:test";
import {
  ApiError,
  type NodeClient,
  type ProjectSettingsView,
  type ServeStartRule,
} from "@kodel-ai/node-client";
import { h, render } from "preact";
import { ClientContext } from "../../../packages/ui/src/context.ts";
import { ServeRulesSection } from "../../../packages/ui/src/serve-rules.tsx";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 20));
};

function viewOf(
  start: ServeStartRule[] | undefined,
  hash: string,
  extra: { in_checkout?: string } = {},
): ProjectSettingsView {
  return {
    settings: {
      tasks: {
        store: "home",
        sources: [
          { kind: "local", name: "local", options: {}, create: "agent", transition: "agent" },
        ],
      },
      agents: { max_open: 3, max_parallel: 2 },
      pipelines: { store: "home", chosen: true },
      serve: { ...(start === undefined ? {} : { start }), hash, ...extra },
    },
    folder: "~/p",
    tasks_folder: "~/.kodel/projects/p/tasks",
    pipelines: {
      folder: "~/.kodel/projects/p/pipelines",
      in_project: [],
      on_machine: ["dev", "triage"],
    },
    adapters: ["local"],
  } as unknown as ProjectSettingsView;
}

interface Sent {
  start: readonly ServeStartRule[] | null;
  base: string | undefined;
}

function fakeClient(answer: (sent: Sent) => Promise<ProjectSettingsView>) {
  const sent: Sent[] = [];
  const client = {
    setServeStart: (_id: string, start: readonly ServeStartRule[] | null, base?: string) => {
      sent.push({ start, base });
      return answer({ start, base });
    },
    projectSettings: async () => viewOf([{ pipeline: "triage" }], "h-reloaded"),
  } as unknown as NodeClient;
  return { client, sent };
}

function draw(
  client: NodeClient,
  view: ProjectSettingsView,
  onSaved = (_v: ProjectSettingsView) => {},
) {
  render(
    h(
      ClientContext.Provider,
      { value: client },
      h(ServeRulesSection, { project: "p", view, onSaved }),
    ),
    body as unknown as Element,
  );
}

const mode = (m: string) =>
  body.all((e) => e.getAttribute("data-rules-mode") === m)[0] as MiniElement;
const pressed = () =>
  body
    .all((e) => e.getAttribute("aria-pressed") === "true")
    .map((e) => e.getAttribute("data-rules-mode"));
const save = () => body.find("#ws-set-rules")?.fire("submit");

afterEach(() => {
  render(null, body as unknown as Element);
});

test("e2e_github_f19_changes_not_saved_outlive_a_save_of_another_section", async () => {
  const node = fakeClient(async () => viewOf([], "h2"));
  const first = viewOf([{ pipeline: "dev" }], "h1");
  draw(node.client, first);
  await settle();
  mode("none").fire("click");
  await settle();
  // The pipelines' place was saved: the screen reads the settings again, the rules the same.
  draw(node.client, viewOf([{ pipeline: "dev" }], "h1"));
  await settle();
  expect(pressed()).toEqual(["none"]);
  expect(body.find("#ws-rules-error")).toBeUndefined();
  // A save sends the rules this page read.
  save();
  await settle();
  expect(node.sent).toEqual([{ start: [], base: "h1" }]);
});

test("e2e_github_f19_rules_changed_elsewhere_are_said_and_not_written_over", async () => {
  const node = fakeClient(async () => {
    throw new ApiError(409, "serve_changed", "the serve.start rules changed since they were read");
  });
  draw(node.client, viewOf([{ pipeline: "dev" }], "h1"));
  await settle();
  mode("none").fire("click");
  await settle();
  // Read again with other rules while this draft is not saved: the draft stays, the card says so.
  draw(node.client, viewOf([{ pipeline: "triage" }], "h9"));
  await settle();
  expect(pressed()).toEqual(["none"]);
  expect(body.find("#ws-rules-error")?.textContent).toContain("changed elsewhere");
  expect(body.find("#ws-rules-save")?.hasAttribute("disabled")).toBe(true);
  // Reload takes the node's rules, and the Save is the person's again.
  body.find("#ws-rules-reload")?.fire("click");
  await settle();
  expect(pressed()).toEqual(["rules"]);
  expect(body.find("#ws-rules-error")).toBeUndefined();
  // The node's own refusal of a stale save says the same.
  mode("none").fire("click");
  await settle();
  save();
  await settle();
  expect(node.sent.at(-1)?.base).toBe("h-reloaded");
  expect(body.find("#ws-rules-error")?.textContent).toContain("changed elsewhere");
  expect(body.find("#ws-rules-reload")).toBeDefined();
});

test("e2e_github_f19_rules_in_the_checkout_are_shown_and_not_offered", async () => {
  const node = fakeClient(async () => viewOf([], "h2"));
  draw(
    node.client,
    viewOf([{ pipeline: "dev" }], "h1", { in_checkout: "~/code/p/.kodel/config.yaml" }),
  );
  await settle();
  expect(body.find("#ws-rules-in-checkout")?.textContent).toContain("~/code/p/.kodel/config.yaml");
  expect(body.find("ws-rules-body")?.hasAttribute("disabled")).toBe(true);
  expect(body.find("#ws-rules-save")?.getAttribute("title")).toContain("checkout");
  save();
  await settle();
  expect(node.sent).toEqual([]);
});

test("e2e_github_f19_a_refusal_of_a_rule_is_on_its_card", async () => {
  const node = fakeClient(async () => {
    throw new ApiError(
      422,
      "settings_invalid",
      'serve.start.1: the project has no pipeline "gone"',
    );
  });
  draw(node.client, viewOf([{ pipeline: "dev" }, { pipeline: "gone" }], "h1"));
  await settle();
  body.find("#ws-rules-add")?.fire("click");
  await settle();
  save();
  await settle();
  expect(node.sent.at(-1)?.start).toEqual([
    { pipeline: "dev" },
    { pipeline: "gone" },
    { pipeline: "dev" },
  ]);
  const onCard = body.all((e) => e.getAttribute("data-rule-error") === "1")[0];
  expect(onCard?.textContent).toBe('This project has no pipeline "gone".');
  // Not over the list, and on no other card.
  expect(body.find("#ws-rules-error")).toBeUndefined();
  expect(body.all((e) => e.hasAttribute("data-rule-error"))).toHaveLength(1);
});

test("e2e_github_f19_a_comma_in_a_status_ends_it_and_a_name_read_with_one_stays_whole", async () => {
  const node = fakeClient(async () => viewOf([], "h2"));
  draw(node.client, viewOf([{ pipeline: "dev", match: { status: ["Done, archived"] } }], "h1"));
  await settle();
  const field = body.all((e) => e.getAttribute("data-rule-statuses") === "0")[0] as MiniElement;
  (field as unknown as { value: string }).value = "todo,ready,in";
  field.fire("input");
  await settle();
  const chips = body.all((e) => (e.getAttribute("class") ?? "") === "ws-rule-chip");
  expect(chips.map((c) => c.textContent.replace(/×$/, ""))).toEqual([
    "Done, archived",
    "todo",
    "ready",
  ]);
  save();
  await settle();
  expect(node.sent.at(-1)?.start).toEqual([
    { pipeline: "dev", match: { status: ["Done, archived", "todo", "ready"] } },
  ]);
});
