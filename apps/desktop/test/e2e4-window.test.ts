/**
 * The window after the fourth GitHub e2e: a Start that autostart beat is not an error and opens the run that is
 * there (F34), and a stop or a restart of a run's agent is shown as soon as the node answered it, with no second
 * Restart offered meanwhile (F36).
 */
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { afterEach, expect, test } from "bun:test";
import type { NodeClient, Session } from "@kodel-ai/node-client";
import { h, render } from "preact";
import { AGENT_CHANGED_EVENT, onAgentChanged } from "../../../packages/ui/src/agent-events.ts";
import { ClientContext } from "../../../packages/ui/src/context.ts";
import { RestartButton, StartButton, startText } from "../../../packages/ui/src/start.tsx";
import { TaskPanel } from "../../../packages/ui/src/task-panel.tsx";
import { withStreamedRuns } from "../../../packages/ui/src/workspace-model.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 20));
};

afterEach(() => {
  render(null, body as unknown as Element);
});

const hasRun = {
  ok: true,
  step: "done",
  result: {
    status: "refused",
    why: "has_run",
    reason: "GH-11 is already started: run r_1",
    run_id: "r_1",
  },
};

const session = (id: string, status: Session["status"], taskKey?: string): Session =>
  ({
    id,
    title: id,
    pipeline: "dev",
    status,
    step: "build",
    since: 0,
    steps: [],
    log: [],
    ...(taskKey === undefined ? {} : { taskKey }),
  }) as Session;

test("e2e_github_f34_a_start_autostart_beat_is_a_neutral_notice", async () => {
  const said: { text: string; ok: boolean }[] = [];
  const client = { startTask: async () => hasRun } as unknown as NodeClient;
  render(
    h(
      ClientContext.Provider,
      { value: client },
      h(StartButton, {
        taskKey: "GH-11",
        project: "p",
        notify: (text: string, ok: boolean) => said.push({ text, ok }),
      }),
    ),
    body as unknown as Element,
  );
  await settle();
  body.all((e) => e.getAttribute("data-start") === "GH-11")[0]?.fire("click");
  await settle();
  expect(said).toEqual([{ text: "GH-11 is already running: run r_1", ok: true }]);
  // Any other refusal stays an error, in the node's words.
  expect(
    startText("GH-11", { status: "refused", why: "done", reason: "the task is closed" }),
  ).toEqual({ text: "the task is closed", ok: false });
});

test("e2e_github_f34_the_task_panel_opens_the_run_autostart_began", async () => {
  const opened: string[] = [];
  const said: { text: string; ok: boolean }[] = [];
  const client = {
    task: async () => ({
      status: "ready",
      card: {
        key: "GH-11",
        title: "Add reverse(text)",
        state: "todo",
        status: "Todo",
        runs: [],
        comments: [],
        subtasks: [],
      },
    }),
    startTask: async () => hasRun,
    analysisOf: async () => undefined,
  } as unknown as NodeClient;
  const panel = (sessions: Session[]) =>
    render(
      h(
        ClientContext.Provider,
        { value: client },
        h(TaskPanel, {
          taskKey: "GH-11",
          project: "p",
          sessions,
          now: 0,
          onOpenRun: (run: string) => opened.push(run),
          notify: (text: string, ok: boolean) => said.push({ text, ok }),
        }),
      ),
      body as unknown as Element,
    );
  panel([]);
  await settle();
  body.all((e) => e.getAttribute("data-start") === "GH-11")[0]?.fire("click");
  await settle();
  expect(opened).toEqual(["r_1"]);
  expect(said).toEqual([{ text: "GH-11 is already running: run r_1", ok: true }]);
  // The node's stream knows the run before the tracker lists it: the card offers Open, not Start.
  panel([session("r_1", "running", "GH-11")]);
  await settle();
  expect(body.all((e) => e.getAttribute("data-start") === "GH-11")).toEqual([]);
  expect(body.find("#ws-tp-open")?.getAttribute("data-open-run")).toBe("r_1");
});

test("e2e_github_f34_the_streamed_runs_of_a_task_follow_its_own_open_last", () => {
  const sessions = [
    session("r_open", "running", "GH-11"),
    session("r_old", "failed", "GH-11"),
    session("r_listed", "done", "GH-11"),
    session("r_other", "running", "GH-12"),
  ];
  expect(withStreamedRuns(["r_listed"], "GH-11", sessions)).toEqual([
    "r_listed",
    "r_old",
    "r_open",
  ]);
  expect(withStreamedRuns(["r_a"], "GH-11", undefined)).toEqual(["r_a"]);
  // A finished run the tracker missed never comes after the open one it lists.
  expect(
    withStreamedRuns(["r_open"], "GH-11", [
      session("r_open", "running", "GH-11"),
      session("r_missed", "failed", "GH-11"),
    ]),
  ).toEqual(["r_missed", "r_open"]);
});

test("e2e_github_f36_a_restart_is_said_at_once_and_not_offered_twice", async () => {
  const heard: string[] = [];
  const stop = onAgentChanged("r_1", () => heard.push("r_1"));
  let calls = 0;
  const client = {
    restartAgent: async (_run: string, flow?: number) => {
      calls++;
      return flow === undefined
        ? { ok: true, step: "confirm", flow: 7 }
        : {
            ok: true,
            step: "done",
            result: { status: "restarted", run_id: "r_1", agent: "kw-r_1" },
          };
    },
  } as unknown as NodeClient;
  render(
    h(
      ClientContext.Provider,
      { value: client },
      h(RestartButton, { runId: "r_1", project: "p", notify: () => undefined }),
    ),
    body as unknown as Element,
  );
  await settle();
  const button = () => body.all((e) => e.getAttribute("data-restart") === "r_1")[0];
  button()?.fire("click");
  await settle();
  body.all((e) => e.textContent === "Restart agent" && e !== button())[0]?.fire("click");
  await settle();
  expect(calls).toBe(2);
  // Every view of the agent reads it again now, not at its next poll.
  expect(heard).toEqual(["r_1"]);
  // While the page still shows the old agent, the button is off: a second click asks nothing.
  expect(button()?.hasAttribute("disabled")).toBe(true);
  expect(button()?.textContent).toBe("Restarting…");
  button()?.fire("click");
  await settle();
  expect(calls).toBe(2);
  stop();
});

test("e2e_github_f36_a_change_of_another_runs_agent_is_not_heard", async () => {
  const heard: string[] = [];
  const stop = onAgentChanged("r_1", () => heard.push("look"));
  window.dispatchEvent(new CustomEvent(AGENT_CHANGED_EVENT, { detail: { runId: "r_2" } }));
  await settle();
  expect(heard).toEqual([]);
  stop();
  window.dispatchEvent(new CustomEvent(AGENT_CHANGED_EVENT, { detail: { runId: "r_1" } }));
  await settle();
  expect(heard).toEqual([]);
});
