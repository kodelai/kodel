/** G-09: what the form of a new task says follows the project's Autostart, and names no command. */
import { expect, test } from "bun:test";
import type { AutostartView } from "@kodel-ai/node-client";
import { newTaskWords } from "../../ui/src/board-model";

const STARTS = "Starts automatically.";
const WAITS = "Starts when you start it.";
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
  // The task goes to a tracker whose own autostart is off: nothing takes it.
  expect(newTaskWords(view({ autostart: { ...auto, new_off: true } }))).toBe(WAITS);
  expect(newTaskWords(view({ on: false, setting: false, why: "off" }))).toBe(WAITS);
  // Stopped for now by a pause or a problem, or a node that does not say: no promise either way.
  const paused = { by: "local", at: 1 };
  for (const v of [
    view({ on: false, paused, why: "paused" }),
    view({ on: false, node_paused: paused, why: "paused" }),
    view({ on: false, why: "no pipeline loads" }),
    undefined,
  ])
    expect(newTaskWords(v)).toBe("Waits on the board.");
});
