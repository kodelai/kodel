/** TASK-PC62: `kodel plugin …`, the person's commands and the reads. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NODE25, test25 } from "../../local/test/helpers/node25";
import { trackerSource, writePlugin } from "../../local/test/helpers/plugins";
import { runCli } from "../src/cli";
import { readHiddenLine } from "../src/secret-prompt";

let dir: string;
let state: string;
let plugin: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "kodel-cliplug-"));
  state = await mkdtemp(join(tmpdir(), "kodel-cliplug-state-"));
  await mkdir(join(dir, ".kodel"), { recursive: true });
  await writeFile(join(dir, ".kodel", "config.yaml"), "");
  plugin = writePlugin(
    join(state, "plugins", "local", "acme"),
    "acme",
    trackerSource("return { tasks: [], truncated: false, problems: [] };"),
    {
      options: { type: "object", properties: { token: { type: "string", secret: true } } },
    },
  );
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
  await rm(state, { recursive: true, force: true });
});

async function cli(
  args: string[],
  o: {
    interactive?: boolean;
    stdin?: string;
    env?: Record<string, string>;
    /** What the person types at the terminal's question; set when stdin is a terminal. */
    typed?: (question: string) => string | undefined;
  } = {},
) {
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
    interactive: o.interactive ?? false,
    environment: {
      KODEL_STATE_DIR: state,
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...(NODE25 === undefined ? {} : { KODEL_NODE: NODE25 }),
      ...o.env,
    },
    confirm: async () => true,
    select: async () => [],
    readStdin: async () => o.stdin ?? "",
    ...(o.typed === undefined
      ? {}
      : { readSecretLine: async (question: string) => o.typed?.(question) }),
  });
  return { code, out, err };
}

describe("kodel plugin", () => {
  test("pc62_trust_refuses_without_terminal", async () => {
    for (const args of [
      ["plugin", "add", plugin, "--prefix", "ACM"],
      ["plugin", "trust", "acme"],
      ["secret", "set", "ACME_TOKEN"],
      ["secret", "rm", "ACME_TOKEN"],
      ["plugin", "rm", "acme"],
    ]) {
      const r = await cli(args);
      expect(r.code).not.toBe(0);
      expect(r.err).toContain("for a person at a terminal");
    }
  });

  test("e2e_secret_set_asks_one_line_at_a_terminal_and_reads_a_pipe_to_its_end", async () => {
    const asked: string[] = [];
    const typed = await cli(["secret", "set", "ACME_TOKEN"], {
      interactive: true,
      stdin: "never read",
      typed: (question) => {
        asked.push(question);
        return "tok-typed";
      },
    });
    expect(typed.code).toBe(0);
    expect(asked).toEqual(["Value of ACME_TOKEN (not shown): "]);
    expect(typed.out).not.toContain("tok-typed");
    // Gave up at the question: nothing is set.
    const quit = await cli(["secret", "set", "OTHER"], {
      interactive: true,
      typed: () => undefined,
    });
    expect(quit.code).not.toBe(0);
    expect(quit.err).toContain("no value was given");
    expect((await cli(["secret", "ls"])).out).not.toContain("OTHER");
    // Piped: the whole input, its last newline dropped.
    const piped = await cli(["secret", "set", "PIPED"], { interactive: true, stdin: "a b\n" });
    expect(piped.code).toBe(0);
  });

  test("e2e_secret_prompt_reads_one_line_without_echo", async () => {
    const input = Object.assign(new EventEmitter(), {
      raw: [] as boolean[],
      setRawMode(raw: boolean) {
        this.raw.push(raw);
      },
      resume() {},
      pause() {},
    });
    let shown = "";
    const output = { write: (t: string) => (shown += t) };
    const line = readHiddenLine(input, output, "Value: ");
    input.emit("data", Buffer.from("abx"));
    input.emit("data", Buffer.from("\u007fc\rleft over"));
    expect(await line).toBe("abc");
    expect(shown).toBe("Value: \n");
    expect(input.raw).toEqual([true, false]);
    expect(input.listenerCount("data")).toBe(0);
    const quit = readHiddenLine(input, output, "Value: ");
    input.emit("data", "\u0003");
    expect(await quit).toBeUndefined();
  });

  test("pc62_trust_refuses_under_kodel_engine", async () => {
    const r = await cli(["plugin", "trust", "acme"], {
      interactive: true,
      env: { KODEL_ENGINE: "1" },
    });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("for a person");
  });

  test25("pc62_add_secret_trust_ls_as_the_person", async () => {
    const added = await cli(["plugin", "add", plugin, "--prefix", "ACM"], { interactive: true });
    expect(added.code).toBe(0);
    expect(added.out).toContain("kodel plugin trust acme");
    const listed = await cli(["plugin", "ls"]);
    expect(listed.out).toContain("acme  0.1.0  untrusted\n");
    expect(
      (
        await cli(["secret", "set", "ACME_TOKEN", "--agents", "--expires", "2099-01-31"], {
          interactive: true,
          stdin: "tok-value-1\n",
        })
      ).code,
    ).toBe(0);
    const trusted = await cli(["plugin", "trust", "acme"], { interactive: true });
    expect(trusted.code).toBe(0);
    expect((await cli(["plugin", "ls"])).out).toContain("acme  0.1.0  trusted\n");
    const doctor = await cli(["plugin", "doctor"]);
    expect(doctor.out).toContain("verify: ok");
    // psbc: the secret is the project's; ls names it, never its value.
    const secrets = await cli(["secret", "ls"]);
    expect(secrets.out).toMatch(
      /^ACME_TOKEN {2}set by local on \d{4}-\d{2}-\d{2} {2}expires 2099-01-31 {2}agents\n$/,
    );
    expect(secrets.out).not.toContain("tok-value-1");
    expect((await cli(["secret", "rm", "ACME_TOKEN"], { interactive: true })).out).toContain(
      "ACME_TOKEN is removed",
    );
  });
});

describe("y5r7 kodel plugin migrate", () => {
  test("y5r7_migrate_refused_without_terminal_and_moves_at_one", async () => {
    const refused = await cli(["plugin", "migrate"]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("for a person at a terminal");
    expect(
      (await cli(["plugin", "add", plugin, "--prefix", "ACM"], { interactive: true })).code,
    ).toBe(0);
    const moved = await cli(["plugin", "migrate"], { interactive: true });
    expect(moved.code, moved.err).toBe(0);
    expect(moved.out).toContain("records:  acme");
    expect(moved.out).toContain("(version 4)");
    expect((await cli(["plugin", "migrate"], { interactive: true })).out).toContain(
      "nothing to move",
    );
    // the person trusts it in the project: the record's trust, its source on here
    expect((await cli(["plugin", "trust", "acme"], { interactive: true })).code).toBe(0);
    expect((await cli(["plugin", "ls"])).out).toContain("acme  0.1.0  trusted");
    const record = JSON.parse(
      await readFile(join(state, "plugins", "installed", "acme.json"), "utf8"),
    ) as { trust?: unknown };
    expect(record.trust).toBeDefined();
  });

  test("y5r7_no_mcp_tool_writes_record", async () => {
    // What writes a record: the node at its start and the person's commands; no server of tools reaches it.
    const src = join(import.meta.dir, "..", "src");
    const core = join(import.meta.dir, "..", "..", "pipeline-core", "src", "mcp");
    const { readdirSync, readFileSync } = await import("node:fs");
    const files = [
      ...readdirSync(src)
        .filter((f) => /^(mcp-|manager-)/.test(f))
        .map((f) => join(src, f)),
      ...readdirSync(core).map((f) => join(core, f)),
    ];
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      expect(readFileSync(file, "utf8"), file).not.toMatch(
        /writeMigration|InstalledPlugins|forgetOldTrust|moveIntoRecords/,
      );
    }
  });
});

describe("y5r7 kodel plugin install, enable, disable", () => {
  test("y5r7_enable_refused_without_terminal", async () => {
    for (const args of [
      ["plugin", "install", plugin],
      ["plugin", "enable", "acme"],
      ["plugin", "disable", "acme"],
    ]) {
      const refused = await cli(args);
      expect(refused.code, args.join(" ")).not.toBe(0);
      expect(refused.err).toContain("for a person at a terminal");
    }
    // the records as JSON hold options and permissions: the person's to read; the list itself is anyone's
    const json = await cli(["plugin", "installed", "--json"]);
    expect(json.code).not.toBe(0);
    expect(json.err).toContain("for a person at a terminal");
    expect((await cli(["plugin", "installed"])).out).toContain("no plugin is installed");
    expect(
      JSON.parse((await cli(["plugin", "installed", "--json"], { interactive: true })).out),
    ).toEqual([]);
  });

  test("y5r7_install_trust_enable_disable_at_the_terminal", async () => {
    const installed = await cli(["plugin", "install", plugin], { interactive: true });
    expect(installed.code, installed.err).toBe(0);
    expect(installed.out).toContain("installed, not trusted");
    const early = await cli(["plugin", "enable", "acme"], { interactive: true });
    expect(early.code).not.toBe(0);
    expect(early.err).toContain("not trusted");
    // no task source of it here: its trust is the node's
    const trusted = await cli(["plugin", "trust", "acme"], { interactive: true });
    expect(trusted.code, trusted.err).toBe(0);
    expect(trusted.out).toContain("trusted on this node");
    const on = await cli(["plugin", "enable", "acme", "--parts", "tasks"], { interactive: true });
    expect(on.code, on.err).toBe(0);
    expect((await cli(["plugin", "ls"])).out).toContain("acme  0.1.0  trusted");
    const listed = await cli(["plugin", "installed"]);
    expect(listed.out).toMatch(/acme {2}0\.1\.0 {2}trusted/);
    expect(listed.out).toContain(": tasks");
    const off = await cli(["plugin", "disable", "acme"], { interactive: true });
    expect(off.code, off.err).toBe(0);
    expect((await cli(["plugin", "ls"])).out).toContain("no plugin source in this project");
  });

  test("y5r7_approve_refused_for_record_connector", async () => {
    expect((await cli(["plugin", "install", plugin], { interactive: true })).code).toBe(0);
    const approve = await cli(["connector", "approve", "acme"], { interactive: true });
    expect(approve.code).not.toBe(0);
    expect(approve.err).toContain("kodel plugin trust acme");
  });
});

describe("y5r7 kodel plugin update and uninstall of the node's plugins", () => {
  test("y5r7_cli_update_says_no_catalog_copy", async () => {
    const { InstalledPlugins } = await import("@kodel-ai/local");
    const { PLUGIN_RECORD_VERSION } = await import("@kodel-ai/pipeline-core/plugins");
    await new InstalledPlugins(state).change("jira", () => ({
      v: PLUGIN_RECORD_VERSION,
      plugin: "jira",
      source: {
        from: `git:https://github.com/kodelai/kodel-jira#${"a".repeat(40)}`,
        ref: "catalog:kodel",
      },
      projects: {},
    }));
    // A plugin of the catalog follows the catalog: never a git ref, and never without a copy of it.
    const ref = await cli(["plugin", "update", "jira", "--ref", "main"], { interactive: true });
    expect(ref.code).not.toBe(0);
    expect(ref.err).toContain("follows the catalog's versions, not a git ref");
    const r = await cli(["plugin", "update", "jira"], { interactive: true });
    expect(r.code).not.toBe(0);
    expect(r.err).toContain("No copy of the plugin catalog on this node");
    // The list says where it comes from.
    expect((await cli(["plugin", "installed"])).out).toContain("from the plugin catalog");
  });

  test("y5r7_uninstall_removes_the_record_at_the_terminal_only", async () => {
    expect((await cli(["plugin", "install", plugin], { interactive: true })).code).toBe(0);
    const refused = await cli(["plugin", "uninstall", "acme"]);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("for a person at a terminal");
    const done = await cli(["plugin", "uninstall", "acme"], { interactive: true });
    expect(done.code, done.err).toBe(0);
    expect(done.out).toContain("removed acme from this node");
    expect((await cli(["plugin", "installed"])).out).toContain("no plugin is installed");
  });
});
