/** A pairing code with no time limit, for an isolated stand (`kodel daemon run --pairing-ttl never`). */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { printPairing } from "../src/web/command";
import { DeviceStore, PAIRING_NO_LIMIT_MS } from "../src/web/devices";

describe("jvar the pairing code of a stand", () => {
  test("jvar_pairing_code_with_no_time_limit_still_pairs_a_year_later_once", async () => {
    let now = Date.parse("2026-12-13T10:00:00.000Z");
    const dir = mkdtempSync(join(tmpdir(), "jvar-pair-"));
    const devices = new DeviceStore(dir, { clock: () => now });
    let out = "";
    await printPairing(
      { out: (t: string) => (out += t), err: () => undefined, interactive: false },
      devices,
      undefined,
      PAIRING_NO_LIMIT_MS,
    );
    expect(out).toContain("one use, no time limit");
    const code = /Pairing code \([^)]*\): (\S+)/.exec(out)?.[1] ?? "";
    now += 365 * 24 * 60 * 60_000;
    expect(await devices.redeemPairing(code, "Mac")).toBeDefined();
    expect(await devices.redeemPairing(code, "Mac")).toBe(undefined);
  });

  test("jvar_pairing_code_keeps_five_minutes_by_default", async () => {
    let now = 0;
    const devices = new DeviceStore(mkdtempSync(join(tmpdir(), "jvar-pair-")), {
      clock: () => now,
    });
    let out = "";
    await printPairing(
      { out: (t: string) => (out += t), err: () => undefined, interactive: false },
      devices,
      undefined,
    );
    expect(out).toContain("one use, 5 minutes");
    const code = /Pairing code \([^)]*\): (\S+)/.exec(out)?.[1] ?? "";
    now += 6 * 60_000;
    expect(await devices.redeemPairing(code, "Mac")).toBe(undefined);
  });
});
