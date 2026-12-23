/**
 * What `import "@kodel-ai/plugin-api"` gives a real plugin process (TASK-RDET): the host script answers the import with
 * its own copy of the package's helpers (`html`, `escape`, `TOOL_ICONS`, written into it by
 * `scripts/plugin-host-api.mjs`) and its `toolResult`. The same cases run through the package and through a process on
 * Node 25, so the two copies cannot drift apart unseen.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { escape as escapeText, html, TOOL_ICONS } from "@kodel-ai/plugin-api";
import { currentBlock, expectedBlock } from "../../../scripts/plugin-host-api.mjs";
import { describe25, NODE25 } from "./helpers/node25";
import { HOST_SCRIPT } from "./helpers/plugins";

/** Calls of `html`, as source (`#{` stands for `${`): each runs in the test against the package and in the process. */
const CASES = [
  "html`<b>#{'a<b'}</b> and <i>it</i>`",
  'html`<span class="k-badge k-badge--ok">#{"passed"}</span> <span class="k-muted">m</span> <span class="k-mono">x</span>`',
  'html`<span class="k-badge">no tone</span><span class="evil k-mono">z</span><span class="#{"k-muted"}">v</span>`',
  'html`<a href="#{"https://github.com/kodelai/kodel/pull/1"}" title="PR #{1}">#1</a>`',
  'html`<a href="https://x.test/#{"p"}">pieces</a> <a href="https://x.test/a?b=1&amp;c=2">static</a> <a>none</a>`',
  "html`<script>alert(1)</script><u>kept</u> &lt;b&gt; &#x41;&#66; &#0; &bogus; &nbsp;`",
  "html`#{[html`<b>x</b>`, ' and ', 2, 3n]} #{null}#{false}#{undefined}#{true}`",
  "html`<!-- a comment --><code>a<br>b</code><img src=x><style>b{}</style>`",
  "html`unclosed <b>bold <i>both</b> after`",
  "html`a < b > c`",
  "html`<#{'b'}>x</b>`",
  "html`<b #{'x'}>x</b>`",
  "html`#{{}}`",
].map((c) => c.replaceAll("#{", "$" + "{"));
const ESCAPES = [`<a href="x">'&'</a>`, "plain", "&amp;"];

type Outcome = { value: unknown } | { error: string };
const outcome = (f: () => unknown): Outcome => {
  try {
    return { value: JSON.parse(JSON.stringify(f())) };
  } catch (e) {
    return { error: e instanceof Error ? `${e.name}: ${e.message}` : String(e) };
  }
};

const PLUGIN = `
import {
  agentStep, escape, html, isPluginError, isToolResult, PluginError, TOOL_ICONS, toolResult,
} from "@kodel-ai/plugin-api";
const CASES = [
${CASES.map((c) => `  () => ${c},`).join("\n")}
];
const ESCAPES = ${JSON.stringify(ESCAPES)};
const outcome = ${outcome.toString()};
export default {
  setup(host) {
    host.tools.handle("cases", async () => ({
      html: CASES.map(outcome),
      escape: ESCAPES.map((s) => escape(s)),
      icons: TOOL_ICONS,
      frozen: Object.isFrozen(html\`x\`),
    }));
    host.tools.handle("result", async () =>
      toolResult({
        content: [{ type: "text", text: "done" }],
        data: { n: 1 },
        display: html\`<b>\${"done"}</b>\`,
        icon: "check",
        isError: true,
      }),
    );
    // What a copy of the package bundled into a plugin makes: the same mark.
    host.tools.handle("bundled", async () => ({
      [Symbol.for("kodel.plugin.toolResult")]: true,
      content: [{ type: "text", text: "from a bundled copy" }],
    }));
    host.tools.handle("marks", async () => ({
      made: isToolResult(toolResult({ content: [] })),
      byHost: isToolResult(host.tools.result({ content: [] })),
      plain: isToolResult({ content: [] }),
      step: typeof agentStep({}),
      error: isPluginError(new PluginError("X_Y", "m"), "X_Y"),
    }));
  },
};
`;

const dirs: string[] = [];
const children: ChildProcess[] = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function start(source: string) {
  const dir = mkdtempSync(join(tmpdir(), "kodel-rdet-api-"));
  dirs.push(dir);
  writeFileSync(join(dir, "plugin.mjs"), source);
  const child = spawn(NODE25 as string, [HOST_SCRIPT, join(dir, "plugin.mjs"), dir], {
    stdio: ["pipe", "pipe", "pipe"],
  });
  children.push(child);
  let stderr = "";
  child.stderr?.on("data", (d) => {
    stderr += String(d);
  });
  const waiting = new Map<number, (m: Record<string, unknown>) => void>();
  createInterface({ input: child.stdout as NodeJS.ReadableStream }).on("line", (line) => {
    const m = JSON.parse(line) as Record<string, unknown>;
    if (typeof m.id === "number") waiting.get(m.id)?.(m);
  });
  child.on("exit", (code) => {
    for (const resolve of waiting.values())
      resolve({ error: { message: `exited ${code}: ${stderr}` } });
  });
  let next = 1;
  return (method: string, params: Record<string, unknown>) =>
    new Promise<Record<string, unknown>>((resolve) => {
      const id = next++;
      waiting.set(id, resolve);
      child.stdin?.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    });
}

const TOOLS = ["cases", "result", "bundled", "marks"];
const init = {
  protocol: 2,
  api: 1,
  kodel: "0.0.0",
  features: [],
  limits: {},
  options: {},
  surfaces: ["tools"],
  serve: ["tools"],
  tools: TOOLS,
  project: { id: "p", repos: [] },
};

describe("rdet the plugin api's helpers in the host script", () => {
  test("rdet_the_hosts_copy_of_the_helpers_is_the_packages_source", () => {
    expect(currentBlock()).toBe(expectedBlock());
  });
});

describe25("rdet a plugin process imports the plugin api's helpers", () => {
  test("rdet_html_escape_and_tool_icons_answer_as_the_package_does", async () => {
    const rpc = start(PLUGIN);
    expect((await rpc("initialize", init)).result).toMatchObject({ provides: { tools: TOOLS } });
    const r = (await rpc("tools.call", { call: "c_1", name: "cases", args: {} })) as {
      result?: { content: { text: string }[] };
      error?: unknown;
    };
    expect(r.error).toBeUndefined();
    const seen = JSON.parse(r.result?.content[0]?.text ?? "null");
    const run = (c: string) => new Function("html", `return ${c};`)(html) as unknown;
    expect(seen).toEqual({
      html: CASES.map((c) => outcome(() => run(c))),
      escape: ESCAPES.map((s) => escapeText(s)),
      icons: [...TOOL_ICONS],
      frozen: true,
    });
    // The cases mean something: a tree, a refusal, and a value that is never markup.
    expect(seen.html[0]).toEqual({
      value: { v: 1, nodes: [{ k: "b", c: ["a<b"] }, " and ", { k: "i", c: ["it"] }] },
    });
    expect(seen.html[10]).toEqual({
      error: "TypeError: html: a value cannot stand in a tag's name",
    });
  }, 20_000);

  test("rdet_tool_result_and_its_mark_reach_kodel_as_mcp_content", async () => {
    const rpc = start(PLUGIN);
    await rpc("initialize", init);
    expect((await rpc("tools.call", { call: "c_1", name: "result", args: {} })).result).toEqual({
      content: [{ type: "text", text: "done" }],
      isError: true,
      data: { n: 1 },
      display: { v: 1, nodes: [{ k: "b", c: ["done"] }] },
      icon: "check",
    });
    expect((await rpc("tools.call", { call: "c_2", name: "bundled", args: {} })).result).toEqual({
      content: [{ type: "text", text: "from a bundled copy" }],
    });
    const marks = (await rpc("tools.call", { call: "c_3", name: "marks", args: {} })) as {
      result: { content: { text: string }[] };
    };
    expect(JSON.parse(marks.result.content[0]?.text ?? "null")).toEqual({
      made: true,
      byHost: true,
      plain: false,
      step: "object",
      error: true,
    });
  }, 20_000);
});
