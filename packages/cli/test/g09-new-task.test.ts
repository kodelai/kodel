/** G-09: what the form of a new task says follows the project's Autostart, and names no command. */
import { expect, test } from "bun:test";
import type { AutostartView } from "@kodel-ai/node-client";
import { newTaskWords } from "../../ui/src/board-model";

const STARTS = "Autostart is on: it starts on its own.";
const WAITS = "It waits until you start it.";
const auto = { enabled: true, size: 3, min: 1, hold_new: false };
const view = (over: Partial<AutostartView> = {}): AutostartView => ({
  on: true,
  setting: true,
  autostart: auto,
  ...over,
});

test("g09_the_new_task_form_says_whether_the_task_starts_by_itself", () => {
  expect(newTaskWords(view())).toBe(STARTS);
  expect(newTaskWords(view({ autostart: { ...auto, enabled: false } }))).toBe(WAITS);
  expect(newTaskWords(view({ autostart: { ...auto, hold_new: true } }))).toBe(WAITS);
  expect(newTaskWords(view({ on: false, setting: false, why: "off" }))).toBe(WAITS);
  const paused = { by: "local", at: 1 };
  expect(newTaskWords(view({ on: false, paused, why: "paused" }))).toBe(WAITS);
  expect(newTaskWords(view({ on: false, node_paused: paused, why: "paused" }))).toBe(WAITS);
  // Stopped for now by a problem, or a node that does not say: no promise either way.
  for (const v of [view({ on: false, why: "no pipeline loads" }), undefined])
    expect(newTaskWords(v)).toBe("It waits on the board until it is started.");
});
