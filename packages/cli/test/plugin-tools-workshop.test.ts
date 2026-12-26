/** TASK-YX58 phase 8b: a plugin of tools from scratch: kodel plugin new --tools, then kodel plugin test --tool. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe25, NODE25 } from "../../local/test/helpers/node25";
import { runCli } from "../src/cli";

let dir: string;
let state: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-ptools-"));
  state = await mkdtemp(join(tmpdir(), "kodel-ptools-state-"));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "");
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(args: string[], extra: Record<string, string> = {}) {
  let out = "";
  let err = "";
  const code = await runCli(args, {
    cwd: dir,
    out: (t) => {
      out += t;
    },
    err: (t) => {
      err += t;
    },
    interactive: false,
    environment: {
      KODEL_STATE_DIR: state,
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...(NODE25 === undefined ? {} : { KODEL_NODE: NODE25 }),
      ...extra,
    },
    confirm: async () => true,
    select: async () => [],
  });
  return { code, out, err };
}

describe25("yx58 writing your own tools", () => {
  test("yx58_test_says_what_is_wrong", async () => {
    expect((await cli(["plugin", "new", "mytools", "--tools"])).code).toBe(0);
    const folder = join(dir, "mytools");
    const noTool = await cli(["plugin", "test", folder, "--tool", "nope", "--option", "token=t"]);
    expect(noTool.code).not.toBe(0);
    expect(noTool.err).toContain('has no tool "nope"');
    const badArgs = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "hello",
      "--args",
      "{}",
      "--option",
      "token=t",
    ]);
    expect(badArgs.code).not.toBe(0);
    expect(badArgs.err).toContain("do not fit the input of hello");
    await writeFile(join(folder, "plugin.ts"), "export default { setup(host) {} };\n");
    const unhandled = await cli([
      "plugin",
      "test",
      folder,
      "--tool",
      "hello",
      "--args",
      '{"name":"x"}',
      "--option",
      "token=t",
    ]);
    expect(unhandled.code).not.toBe(0);
    expect(unhandled.err).toContain(`tool "hello" has no handler`);
    // A folder that has files already is not written over.
    const again = await cli(["plugin", "new", "mytools", "--tools"]);
    expect(again.code).not.toBe(0);
    expect(again.err).toContain("is not empty");
    expect((await cli(["plugin", "new", "Bad", "--tools"])).code).not.toBe(0);
  });
});
