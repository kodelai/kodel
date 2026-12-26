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
