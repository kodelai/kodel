/**
 * The memory of the host's drive (decision V13): machine-local state with one codec. A known `v` ignores unknown
 * optional fields, a newer `v` says "upgrade kodel", `encode` is strict.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  DRIVE_MEMORY_CAPABILITIES,
  DRIVE_MEMORY_VERSION,
  decodeDriveMemory,
  encodeDriveMemory,
} from "../src/serve";

const FIXTURES = new URL("../../../fixtures/drive-formats/", import.meta.url).pathname;

describe("psjr the drive's memory", () => {
  test("psjr_drive_memory_fixtures_are_read_and_written_back_as_they_were", () => {
    const dirs = readdirSync(FIXTURES).filter((d) => d.startsWith("v"));
    expect(dirs.sort()).toEqual(Object.keys(DRIVE_MEMORY_CAPABILITIES).map((v) => `v${v}`));
    for (const dir of dirs) {
      for (const name of readdirSync(join(FIXTURES, dir))) {
        const text = readFileSync(join(FIXTURES, dir, name), "utf8");
        const read = decodeDriveMemory(JSON.parse(text));
        if (!read.ok) throw new Error(`${dir}/${name}: ${read.why}`);
        expect(encodeDriveMemory(read.memory)).toBe(text);
      }
    }
  });

  test("psjr_drive_memory_ignores_unknown_fields_and_refuses_a_newer_v", () => {
    expect(decodeDriveMemory({ v: 1, given: { "r:a#1": 2 }, later: true })).toEqual({
      ok: true,
      memory: { v: 1, given: { "r:a#1": 2 } },
    });
    const newer = decodeDriveMemory({ v: DRIVE_MEMORY_VERSION + 1, given: {} });
    expect(newer.ok).toBe(false);
    if (!newer.ok) {
      expect(newer.code).toBe("NEWER_FORMAT");
      expect(newer.why).toContain("upgrade kodel");
    }
    const broken = decodeDriveMemory({ v: 1, given: { "r:a#1": "two" } });
    expect(broken.ok ? undefined : broken.code).toBe("CANNOT_READ");
    expect(() =>
      encodeDriveMemory({ v: 1, given: {}, later: 1 } as unknown as Parameters<
        typeof encodeDriveMemory
      >[0]),
    ).toThrow();
  });
});
