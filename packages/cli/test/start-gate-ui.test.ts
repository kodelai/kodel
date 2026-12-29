/** The e2e of the GitHub plugin (F5): one Start of a task at a time on a page, from the click to the node's answer. */
import { expect, test } from "bun:test";
import { startGate, startId } from "../../ui/src/start-model";

test("e2e_github_f5_a_second_start_of_a_task_in_hand_is_not_made", () => {
  const gate = startGate();
  const changes: boolean[] = [];
  const id = startId("GH-1", "e2e-project");
  const stop = gate.listen(() => changes.push(gate.has(id)));
  expect(gate.begin(id)).toBe(true);
  // The second click, from the same button or from the card's menu, while the node checks the first.
  expect(gate.begin(id)).toBe(false);
  // Another task, or the same key in another project, is its own start.
  expect(gate.begin(startId("GH-2", "e2e-project"))).toBe(true);
  expect(gate.begin(startId("GH-1", "other"))).toBe(true);
  gate.end(id);
  gate.end(id);
  expect(gate.has(id)).toBe(false);
  expect(gate.begin(id)).toBe(true);
  stop();
  gate.end(id);
  // Every Start of the task heard it begin and end; none after it stopped listening.
  expect(changes).toEqual([true, true, true, false, true]);
});

test("g08_a_start_that_waits_for_the_answer_is_not_starting", () => {
  const gate = startGate();
  const id = startId("TASK-1", "p");
  // Nothing in hand: there is no question of it.
  gate.ask(id, true);
  expect(gate.asks(id)).toBe(false);
  gate.begin(id);
  expect(gate.asks(id)).toBe(false);
  gate.ask(id, true);
  // The sheet is open: a second start is still refused, but nothing starts yet.
  expect([gate.has(id), gate.asks(id)]).toEqual([true, true]);
  gate.ask(id, false);
  expect([gate.has(id), gate.asks(id)]).toEqual([true, false]);
  gate.ask(id, true);
  gate.end(id);
  expect([gate.has(id), gate.asks(id)]).toEqual([false, false]);
});
