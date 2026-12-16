import { describe, expect, test } from "bun:test";
import { HIDDEN_PREFIX, makeRunContext } from "../src/plugin-run-context";

describe("papi6 ctx.run in the plugin process", () => {
  test("papi6_ctx_run_calls_the_node_and_never_names_the_run", async () => {
    const calls: [string, Record<string, unknown>][] = [];
    const answers: Record<string, unknown> = {
      "host.run.read": "text",
      "host.run.diff": { diff: "diff --git a/x b/x\n", hidden: ["src/a.ts", "b.ts"] },
      "host.run.exec": { code: 0, stdout: "o", stderr: "", truncated: ["stdout"] },
    };
    const run = makeRunContext(
      { id: "r-1", attempt: 2, repos: [{ name: "app", head: "abc" }] },
      async (method, params) => {
        calls.push([method, params]);
        return answers[method] ?? {};
      },
    );
    expect(run.id).toBe("r-1");
    expect(Object.isFrozen(run.repos[0])).toBe(true);
    expect(await run.read("src/a.ts", { repo: "app" })).toBe("text");
    expect(await run.diff()).toBe(`${HIDDEN_PREFIX}src/a.ts, b.ts\ndiff --git a/x b/x\n`);
    expect(await run.exec(["semgrep", "scan"], { timeout_s: 30 })).toEqual({
      code: 0,
      stdout: "o",
      stderr: "",
    });
    await run.write("docs/a.md", "x");
    expect(calls).toEqual([
      ["host.run.read", { path: "src/a.ts", repo: "app" }],
      ["host.run.diff", {}],
      ["host.run.exec", { command: ["semgrep", "scan"], timeout_s: 30 }],
      ["host.run.write", { path: "docs/a.md", text: "x" }],
    ]);
    for (const [, params] of calls) expect("run" in params).toBe(false);
  });
});
