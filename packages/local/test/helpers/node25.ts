/**
 * A Node of 25 or later for the tests that start a plugin of api 2 (the bundled GitHub plugin among them): one named
 * by `KODEL_TEST_NODE25` or `KODEL_NODE`, else `node` on `PATH`. When there is one it becomes `KODEL_NODE` of this
 * process, so the plugin processes the tests start use it; when there is none the tests skip and say why
 * (`KODEL_REQUIRE_NODE25=1` makes that a failure).
 */
import { describe, test } from "bun:test";
import { execFileSync } from "node:child_process";

function find(): string | undefined {
  for (const path of [process.env.KODEL_TEST_NODE25, process.env.KODEL_NODE, "node"]) {
    if (!path) continue;
    try {
      const version = execFileSync(path, ["--version"], { encoding: "utf8" }).trim();
      if (Number(/^v(\d+)/.exec(version)?.[1] ?? 0) >= 25) return path;
    } catch {
      // not this one
    }
  }
  return undefined;
}

export const NODE25 = find();
if (NODE25 === undefined) {
  const why = "no Node 25+ (set KODEL_TEST_NODE25): the tests of plugins of api 2 did not run";
  if (process.env.KODEL_REQUIRE_NODE25 === "1") throw new Error(why);
  console.log(`skipped: ${why}`);
} else process.env.KODEL_NODE = NODE25;

/** `test`, or `test.skip` where there is no Node 25. */
export const test25 = NODE25 === undefined ? test.skip : test;

/** `describe`, or `describe.skip` where there is no Node 25. */
export const describe25 = NODE25 === undefined ? describe.skip : describe;
