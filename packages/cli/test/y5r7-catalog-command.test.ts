/** `kodel plugin catalog build` (TASK-Y5R7, task 1.2): the command around the build of `@kodel-ai/local`. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCatalogIndex } from "@kodel-ai/pipeline-core/registry";
import { runCli } from "../src/cli";

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-y5r7-cli-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function cli(args: string[]) {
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
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      TMPDIR: process.env.TMPDIR ?? "",
    },
    confirm: async () => true,
    select: async () => [],
  });
  return { code, out, err };
}

describe("y5r7 catalog command", () => {
  test("y5r7_catalog_build_command_checks_and_writes", async () => {
    await mkdir(join(dir, "catalog", "plugins"), { recursive: true });
    expect((await cli(["plugin", "catalog", "build", "catalog"])).err).toContain("--out");
    const check = await cli(["plugin", "catalog", "build", "catalog", "--check"]);
    expect(check.code).toBe(0);
    expect(check.out).toContain("the catalog is valid: 0 plugin(s)");
    const built = await cli(["plugin", "catalog", "build", "catalog", "--out", "site"]);
    expect(built.code).toBe(0);
    const index = parseCatalogIndex(await readFile(join(dir, "site", "index.json"), "utf8"));
    expect(index.plugins).toEqual([]);

    await writeFile(
      join(dir, "catalog", "plugins", "jira.yaml"),
      "id: jira\nrepository: https://gitlab.com/a/b\n",
    );
    const bad = await cli(["plugin", "catalog", "build", "catalog", "--check"]);
    expect(bad.code).not.toBe(0);
    expect(bad.err).toContain("plugins/jira.yaml");
  });
});
