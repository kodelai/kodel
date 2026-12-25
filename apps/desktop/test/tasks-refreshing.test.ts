/** The window says the tracker is being read, but not for a moment's read, and asks again while it is (`refreshing.tsx`). */
import { installMiniDom } from "./mini-dom.ts";

const { body } = installMiniDom("#/");

import { expect, test } from "bun:test";
import { h, render } from "preact";
import { useState } from "preact/hooks";
import { Refreshing, useAgainWhile } from "../../../packages/ui/src/refreshing.tsx";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test("gh181_tasks_screen_shows_refreshing_indicator_then_updates", async () => {
  const root = body as unknown as Element;
  let setOn: (on: boolean) => void = () => undefined;
  let asked = 0;
  function Screen() {
    const [on, set] = useState(false);
    setOn = set;
    useAgainWhile(
      on,
      () => {
        asked += 1;
        set(false);
      },
      on,
    );
    return h("div", null, h(Refreshing, { on }));
  }
  render(h(Screen, null), root);
  await wait(20);
  expect(body.find("ws-refreshing")).toBeUndefined();

  // A read that ends at once leaves no flicker.
  setOn(true);
  await wait(50);
  setOn(false);
  await wait(400);
  expect(body.find("ws-refreshing")).toBeUndefined();

  setOn(true);
  await wait(450);
  expect(body.find("ws-refreshing")).toBeDefined();
  expect(asked).toBe(0);

  // The node's second answer comes and the indicator goes without anyone's action.
  await wait(1_300);
  expect(asked).toBe(1);
  expect(body.find("ws-refreshing")).toBeUndefined();
  render(null, root);
});

test("gh181_tasks_screen_asks_again_while_every_answer_says_refreshing", async () => {
  const root = body as unknown as Element;
  let answer: (a: { refreshing: boolean }) => void = () => undefined;
  let asked = 0;
  function Screen() {
    const [a, set] = useState({ refreshing: true });
    answer = set;
    useAgainWhile(
      a.refreshing,
      () => {
        asked += 1;
        // The node's answer still says refreshing: a new answer, the same flag.
        if (asked < 3) set({ refreshing: true });
      },
      a,
    );
    return h("div", null, h(Refreshing, { on: a.refreshing }));
  }
  render(h(Screen, null), root);
  await wait(1_700);
  expect(asked).toBe(1);
  await wait(1_600);
  expect(asked).toBe(2);
  await wait(1_600);
  expect(asked).toBe(3);
  answer({ refreshing: false });
  await wait(1_700);
  expect(asked).toBe(3);
  render(null, root);
}, 15_000);

test("gh181_tasks_board_stops_waiting_for_a_project_it_no_longer_shows_and_for_a_failed_ask", async () => {
  const { ClientContext } = await import("../../../packages/ui/src/context.ts");
  const { useTasks } = await import("../../../packages/ui/src/home.tsx");
  const root = body as unknown as Element;
  const asks: string[] = [];
  const answer = (id: string) => {
    asks.push(id);
    if (id === "bad") return Promise.reject(new Error("down"));
    return Promise.resolve({
      status: "ready",
      rows: [],
      more: false,
      problems: 0,
      todo: [],
      todoCut: false,
      refreshing: true,
    });
  };
  const client = { tasks: answer } as never;
  let show: (p: string[]) => void = () => undefined;
  let flag = false;
  function Board() {
    const [projects, set] = useState(["a"]);
    show = set;
    const [, , refreshing] = useTasks({ runs: [], projects: [] } as never, projects);
    flag = refreshing;
    return h("div", null);
  }
  render(h(ClientContext.Provider, { value: client }, h(Board, null)), root);
  await wait(100);
  expect(flag).toBe(true);
  // The board is narrowed to a project whose ask fails: nothing is waited for any more.
  show(["bad"]);
  await wait(1_800);
  expect(flag).toBe(false);
  render(null, root);
}, 15_000);
