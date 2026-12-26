/**
 * A start the node refuses for a connector (`packages/ui/src/start.tsx`, F33 of the GitHub e2e): the window says which
 * connector and links to where it is fixed, in a sheet that stays, instead of a toast with a command.
 */
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, expect, test } from "bun:test";
import type { NodeClient } from "@kodel-ai/node-client";
import { h, render } from "preact";
import { ClientContext } from "../../../packages/ui/src/context.ts";
import { StartButton } from "../../../packages/ui/src/start.tsx";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 20));
};

afterEach(() => {
  render(null, body as unknown as Element);
});

test("e2e_github_f33_a_start_refused_for_a_connector_links_to_node_connectors", async () => {
  const said: string[] = [];
  const client = {
    startTask: async () => ({
      ok: true,
      step: "done",
      result: {
        status: "refused",
        why: "connectors",
        reason:
          "the pipeline needs connectors that are not available: github is not trusted (the person approves it: kodel connector approve github)",
        connectors: [{ name: "github", status: "untrusted" }],
      },
    }),
  } as unknown as NodeClient;
  render(
    h(
      ClientContext.Provider,
      { value: client },
      h(StartButton, { taskKey: "GH-7", project: "p", notify: (text: string) => said.push(text) }),
    ),
    body as unknown as Element,
  );
  await settle();
  body.all((e) => e.getAttribute("data-start") === "GH-7")[0]?.fire("click");
  await settle();
  const link = body.find("#ws-start-connectors");
  expect(link?.getAttribute("href")).toBe("#/node/connectors");
  expect(link?.textContent).toBe("Review connectors");
  expect(body.textContent).toContain("GH-7 cannot start: github needs approval");
  expect(body.textContent).not.toContain("kodel connector approve");
  // No toast: the sheet says it.
  expect(said).toEqual([]);
});

test("e2e_github_f33_any_other_refusal_is_still_a_toast", async () => {
  const said: string[] = [];
  const client = {
    startTask: async () => ({
      ok: true,
      step: "done",
      result: { status: "refused", why: "has_run", reason: "GH-7 is already started: run r_1" },
    }),
  } as unknown as NodeClient;
  render(
    h(
      ClientContext.Provider,
      { value: client },
      h(StartButton, { taskKey: "GH-7", project: "p", notify: (text: string) => said.push(text) }),
    ),
    body as unknown as Element,
  );
  await settle();
  body.all((e) => e.getAttribute("data-start") === "GH-7")[0]?.fire("click");
  await settle();
  expect(body.find("#ws-start-connectors")).toBeUndefined();
  expect(said).toEqual(["GH-7 is already started: run r_1"]);
});
