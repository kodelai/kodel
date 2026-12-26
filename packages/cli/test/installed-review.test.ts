/**
 * The fixes of the review of the one plugin record (TASK-Y5R7, task 6, part 4): a command that takes access away is
 * made even when the plugins of the node cannot be moved into their records.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { moveIntoRecords } from "../src/plugin-commands";

let dir: string;
let state: string;

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-y5r7c-")));
  state = join(dir, "state");
  // the folder of the records is a file: every move fails
  mkdirSync(join(state, "plugins"), { recursive: true });
  writeFileSync(join(state, "plugins", "installed"), "not a folder");
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("y5r7 review: a move that fails", () => {
  test("y5r7_reducing_command_goes_on_when_the_move_fails", async () => {
    const environment = { ...process.env, KODEL_STATE_DIR: state };
    const fail = (message: string): never => {
      throw new Error(`failed: ${message}`);
    };
    await expect(moveIntoRecords(environment, fail)).rejects.toThrow(/failed: the plugins/);
    const said: string[] = [];
    await moveIntoRecords(environment, fail, { warn: (m) => said.push(m) });
    expect(said.join("")).toContain("this change is made all the same");
  });
});
