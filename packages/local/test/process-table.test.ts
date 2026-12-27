import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  descendantsOf,
  liveProcess,
  looksAlive,
  processIdentity,
  sameIdentity,
} from "../src/process-table";

// A sandbox may forbid `ps`; then these tests are skipped, visibly, unless the job requires the table.
const tableAvailable = processIdentity(process.pid) !== undefined;
const skipTable = !tableAvailable && process.env.KODEL_REQUIRE_PROCTABLE !== "1";
const tableTest = test.skipIf(skipTable);

describe("process table", () => {
  tableTest("tA_identity_of_self_is_stable_and_comparable", () => {
    const a = processIdentity(process.pid);
    const b = processIdentity(process.pid);
    expect(a).toBeDefined();
    if (a && b) expect(sameIdentity(a, b)).toBe(true);
  });

  test("tA_identity_methods_never_compare", () => {
    expect(
      sameIdentity({ method: "proc-ticks", value: "1" }, { method: "ps-lstart", value: "1" }),
    ).toBeUndefined();
    expect(
      sameIdentity(
        { method: "proc-ticks", value: "1", boot: "a" },
        { method: "proc-ticks", value: "1", boot: "b" },
      ),
    ).toBe(false);
  });

  test("t47_lstart_with_a_padded_day_is_the_same_start", () => {
    // `ps -o lstart= -p <pid>` keeps the padding of a day of one digit; a row of `ps -A` is joined with one space.
    expect(
      sameIdentity(
        { method: "ps-lstart", value: "Tue Dec  1 00:24:21 2026" },
        { method: "ps-lstart", value: "Tue Dec 1 00:24:21 2026" },
      ),
    ).toBe(true);
    expect(
      sameIdentity(
        { method: "ps-lstart", value: "Tue Dec  1 00:24:21 2026" },
        { method: "ps-lstart", value: "Tue Dec 1 00:24:22 2026" },
      ),
    ).toBe(false);
  });

  test("tA_live_process_and_a_gone_pid", () => {
    expect(liveProcess(process.pid)).toBe(true);
    expect(liveProcess(0)).toBe(false);
    expect(liveProcess(-5)).toBe(false);
    expect(liveProcess(2 ** 22 + 12345)).toBe(false);
  });

  test("tA_a_process_that_goes_while_it_is_looked_at_is_not_alive", () => {
    // a zombie takes the signal, is reaped, and its entry can no longer be read
    const answers = [true, false];
    expect(looksAlive(42, { signal: () => answers.shift() ?? false, state: () => undefined })).toBe(
      false,
    );
    // still there, and its entry cannot be read: it cannot be told, so it is taken for alive
    expect(looksAlive(42, { signal: () => true, state: () => undefined })).toBe(true);
    for (const [state, alive] of [
      ["S", true],
      ["R+", true],
      ["Z", false],
      ["Z+", false],
      ["X", false],
    ] as const) {
      expect(looksAlive(42, { signal: () => true, state: () => state }), state).toBe(alive);
    }
  });

  tableTest("tA_descendants_find_a_grandchild_in_another_group", async () => {
    const child = spawn("sh", ["-c", "sleep 30 & wait"], { stdio: "ignore" });
    await new Promise((r) => setTimeout(r, 300));
    const found = descendantsOf(child.pid as number);
    expect(found.length).toBeGreaterThanOrEqual(1);
    for (const pid of found) process.kill(pid, "SIGKILL");
    child.kill("SIGKILL");
  });
});
