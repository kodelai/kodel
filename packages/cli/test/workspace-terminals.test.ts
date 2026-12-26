import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildExecArgs } from "@kodel-ai/local";
import type {
  AttachStream,
  SessionListEntry,
  SessionSpec,
  SessionState,
} from "@kodel-ai/pipeline-core";
import { validateSpec } from "@kodel-ai/pipeline-core";
import { terminalOf } from "@kodel-ai/pipeline-core/node";
import {
  EXTRA_KEYS,
  extraKeyBytes,
  shellStateWords,
  shellTitle,
  terminalErrorWords,
  withCtrl,
} from "../../ui/src/terminal-model";
import {
  MAX_TERMINALS,
  shellArgv,
  TERMINAL_NAME,
  type WorkspaceTerminalsDeps,
  withUtf8,
  workspaceTerminals,
} from "../src/web/workspace-terminals";

let root: string;
let folder: string;
let other: string;
let checkout: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "kodel-7gge-"));
  folder = join(root, "ws-a");
  other = join(root, "ws-b");
  checkout = join(root, "proj");
  mkdirSync(folder);
  mkdirSync(other);
  mkdirSync(checkout);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A session adapter that keeps its sessions in a list and says what was asked of it. */
const fakeSessions = () => {
  const rows: SessionListEntry[] = [];
  const asked: string[] = [];
  const specs: SessionSpec[] = [];
  let n = 0;
  return {
    rows,
    asked,
    specs,
    add(row: {
      id: string;
      name?: string;
      cwd?: string;
      state?: SessionState;
      mode?: "pty" | "sdk";
    }) {
      rows.push({
        id: row.id,
        ...(row.name === undefined ? {} : { name: row.name }),
        mode: row.mode ?? "pty",
        ...(row.cwd === undefined ? {} : { cwd: row.cwd }),
        status: { state: row.state ?? "running", since: rows.length },
      });
    },
    adapter: {
      async start(spec: SessionSpec) {
        specs.push(spec);
        const id = `a_0000000${++n}a_abcd`;
        rows.push({
          id,
          ...(spec.name === undefined ? {} : { name: spec.name }),
          mode: "pty",
          cwd: spec.cwd,
          status: { state: "running", since: 100 + n },
        });
        return { id };
      },
      async list() {
        return rows.map((r) => ({ ...r }));
      },
      async stop(id: string, o: { by: "person"; via: "web" | "local" }) {
        asked.push(`stop ${id} ${o.by} ${o.via}`);
        const row = rows.find((r) => r.id === id);
        if (row) row.status = { state: "killed", reason: "stopped" };
      },
      async remove(id: string) {
        asked.push(`remove ${id}`);
        const at = rows.findIndex((r) => r.id === id);
        if (at >= 0) rows.splice(at, 1);
      },
      async attach(id: string): Promise<AttachStream> {
        asked.push(`attach ${id}`);
        return { id } as unknown as AttachStream;
      },
    },
  };
};

const service = (
  sessions: ReturnType<typeof fakeSessions>,
  over: Partial<WorkspaceTerminalsDeps> = {},
) =>
  workspaceTerminals({
    sessions: sessions.adapter,
    folder: async (ws) => {
      if (ws === "run:r_0mx6bhhdd_2nvi") return folder;
      if (ws === "session:w1") return other;
      // The project's checkout, as itself and as a run that works in it with no worktree of its own.
      if (ws === "main" || ws === "run:r_in_checkout") return checkout;
      throw new Error("unknown_workspace");
    },
    checkout,
    sandbox: async (area) => ({
      settings: { mode: "docker", read_paths: [], write_paths: [] },
      stateBase: join(root, "state"),
      area,
    }),
    enabled: async () => true,
    environment: () => ({ PATH: "/usr/bin:/bin", LANG: "C.UTF-8" }),
    platform: "linux",
    random: () => "00000000000000ff",
    ...over,
  });

const by = { by: "person" as const, via: "web" as const };

describe("t7gge a person's shell in a workspace", () => {
  test("t7gge_the_phone_s_key_bar_sends_what_a_keyboard_would", () => {
    const normal = { applicationCursor: false };
    expect(extraKeyBytes("esc", normal)).toBe("\x1b");
    expect(extraKeyBytes("tab", normal)).toBe("\t");
    expect(extraKeyBytes("ctrl", normal)).toBe("");
    expect(extraKeyBytes("up", normal)).toBe("\x1b[A");
    expect(extraKeyBytes("left", normal)).toBe("\x1b[D");
    // vim and less ask for application cursor keys: the arrows follow.
    expect(extraKeyBytes("down", { applicationCursor: true })).toBe("\x1bOB");
    expect(extraKeyBytes("|", normal)).toBe("|");
    expect(withCtrl("c")).toBe("\x03");
    expect(withCtrl("C")).toBe("\x03");
    expect(withCtrl("[")).toBe("\x1b");
    expect(withCtrl(" ")).toBe("\x00");
    expect(withCtrl("1")).toBe("1");
    expect(withCtrl("ab")).toBe("ab");
    expect(new Set(EXTRA_KEYS.map((k) => k.key)).size).toBe(EXTRA_KEYS.length);
  });

  test("t7gge_a_shell_gets_a_utf8_locale_where_the_node_has_none", async () => {
    expect(withUtf8({ PATH: "/bin" }, "darwin")).toEqual({ PATH: "/bin", LC_CTYPE: "UTF-8" });
    expect(withUtf8({ PATH: "/bin" }, "linux")).toEqual({ PATH: "/bin", LANG: "C.UTF-8" });
    expect(withUtf8({ LANG: "ru_RU.UTF-8" }, "darwin")).toEqual({ LANG: "ru_RU.UTF-8" });
    expect(withUtf8({ LC_ALL: "C" }, "linux")).toEqual({ LC_ALL: "C" });
    // A container is Linux whatever the node runs on.
    const s = fakeSessions();
    await service(s, { environment: () => ({ PATH: "/bin" }), platform: "darwin" }).open(
      "run:r_0mx6bhhdd_2nvi",
      { by },
    );
    expect(s.specs[0]?.env?.LANG).toBe("C.UTF-8");
  });

  test("t7gge_no_shell_opens_in_the_project_s_own_checkout_whatever_names_it", async () => {
    const s = fakeSessions();
    const terminals = service(s);
    for (const ws of ["main", "run:r_in_checkout"]) {
      const refused = await terminals.open(ws, { by });
      expect(refused.ok).toBe(false);
      if (!refused.ok) expect(refused.code).toBe("not_here");
      expect(await terminals.list(ws)).toEqual([]);
    }
    expect(s.specs).toEqual([]);
    // A shell a node of an older build left there is neither listed nor reached.
    s.rows.push({
      id: "a_old",
      name: "kt-0000abcd",
      mode: "pty",
      origin: "cli",
      cwd: checkout,
      status: { state: "running" },
    } as SessionListEntry);
    expect(await terminals.list("main")).toEqual([]);
    expect(await terminals.link("main", "a_old")).toBeUndefined();
  });

  test("t7gge_a_shell_is_a_terminal_session_of_the_person_in_the_workspace_s_folder_and_sandbox", async () => {
    const s = fakeSessions();
    const opened = await service(s).open("run:r_0mx6bhhdd_2nvi", {
      by,
      size: { cols: 120, rows: 40 },
    });
    expect(opened.ok).toBe(true);
    if (!opened.ok) return;
    expect(opened.sandbox).toBe("docker");
    expect(opened.terminal.name).toMatch(TERMINAL_NAME);
    const spec = s.specs[0] as SessionSpec;
    expect(spec).toMatchObject({
      mode: "pty",
      cwd: folder,
      name: opened.terminal.name,
      origin: "cli",
      lifetime: "detached",
      inheritEnv: false,
      startedBy: by,
      size: { cols: 120, rows: 40 },
      sandbox: { area: folder, settings: { mode: "docker" } },
    });
    // the node's environment cut to what a command needs, never the node's own
    expect(spec.env?.PATH).toBe("/usr/bin:/bin");
    expect(spec.timeoutMs).toBeGreaterThan(0);
    // the session adapter takes it as it is: a sandbox goes with a terminal
    expect(validateSpec(spec)).toBeUndefined();
  });

  test("t7gge_the_list_is_the_workspace_s_shells_only_in_the_order_they_were_opened", async () => {
    const s = fakeSessions();
    s.add({ id: "a_000000001_aaaa", name: "kt-00000001", cwd: folder, state: "exited" });
    s.add({ id: "a_000000002_aaaa", name: "kt-00000002", cwd: folder });
    s.add({ id: "a_000000003_aaaa", name: "kt-00000003", cwd: other });
    // an agent in the same folder, and a terminal session that is no shell of the window's
    s.add({ id: "a_000000004_aaaa", name: "kx-w12345678", cwd: folder, mode: "sdk" });
    s.add({ id: "a_000000005_aaaa", name: "mine", cwd: folder });
    const list = await service(s).list("run:r_0mx6bhhdd_2nvi");
    expect(list.map((t) => t.id)).toEqual(["a_000000001_aaaa", "a_000000002_aaaa"]);
    expect(await service(s).list("ws:nope")).toEqual([]);
  });

  test("t7gge_refusals_off_unknown_and_too_many_start_nothing", async () => {
    const s = fakeSessions();
    const off = await service(s, { enabled: async () => false }).open("run:r_0mx6bhhdd_2nvi", {
      by,
    });
    expect(off).toMatchObject({ ok: false, code: "terminal_off" });
    const unknown = await service(s).open("ws:nope", { by });
    expect(unknown).toMatchObject({ ok: false, code: "unknown_workspace" });
    for (let i = 0; i < MAX_TERMINALS; i++) {
      s.add({ id: `a_00000001${i}_aaaa`, name: `kt-0000001${i}`, cwd: folder });
    }
    const many = await service(s).open("run:r_0mx6bhhdd_2nvi", { by });
    expect(many).toMatchObject({ ok: false, code: "too_many" });
    expect(s.specs).toEqual([]);
  });

  test("t7gge_close_stops_and_forgets_only_a_shell_of_that_workspace", async () => {
    const s = fakeSessions();
    s.add({ id: "a_000000001_aaaa", name: "kt-00000001", cwd: folder });
    s.add({ id: "a_000000002_aaaa", name: "kt-00000002", cwd: other });
    const t = service(s);
    // a shell of another workspace is not closed by this one's address
    expect(await t.close("run:r_0mx6bhhdd_2nvi", "a_000000002_aaaa", "web")).toMatchObject({
      ok: false,
      code: "unknown_terminal",
    });
    expect(await t.close("run:r_0mx6bhhdd_2nvi", "a_000000001_aaaa", "local")).toEqual({
      ok: true,
    });
    expect(s.asked).toEqual(["stop a_000000001_aaaa person local", "remove a_000000001_aaaa"]);
  });

  test("t7gge_a_link_is_only_to_a_live_shell_of_that_workspace", async () => {
    const s = fakeSessions();
    s.add({ id: "a_000000001_aaaa", name: "kt-00000001", cwd: folder });
    s.add({ id: "a_000000002_aaaa", name: "kt-00000002", cwd: folder, state: "exited" });
    s.add({ id: "a_000000003_aaaa", name: "kt-00000003", cwd: other });
    const t = service(s);
    expect(await t.link("run:r_0mx6bhhdd_2nvi", "a_000000001_aaaa")).toBeDefined();
    expect(await t.link("run:r_0mx6bhhdd_2nvi", "a_000000002_aaaa")).toBeUndefined();
    expect(await t.link("run:r_0mx6bhhdd_2nvi", "a_000000003_aaaa")).toBeUndefined();
    expect(s.asked).toEqual(["attach a_000000001_aaaa"]);
  });

  test("t7gge_a_removed_workspace_takes_its_shells_with_it", async () => {
    const s = fakeSessions();
    s.add({ id: "a_000000001_aaaa", name: "kt-00000001", cwd: join(folder, "api") });
    s.add({ id: "a_000000002_aaaa", name: "kt-00000002", cwd: folder, state: "exited" });
    s.add({ id: "a_000000003_aaaa", name: "kt-00000003", cwd: other });
    s.add({ id: "a_000000004_aaaa", name: "kt-00000004", cwd: `${folder}-other` });
    expect(await service(s).closeUnder(folder, "web")).toBe(2);
    expect(s.asked).toEqual([
      "stop a_000000001_aaaa person web",
      "remove a_000000001_aaaa",
      "remove a_000000002_aaaa",
    ]);
  });

  test("t7gge_the_shell_of_each_sandbox", () => {
    // none: the person's own shell, in their home
    expect(shellArgv({ mode: "none", platform: "darwin", loginShell: "/bin/sh" })).toEqual([
      "/bin/sh",
      "-l",
    ]);
    expect(shellArgv({ mode: "none", platform: "darwin", loginShell: "/no/such/shell" })[0]).toBe(
      "/bin/sh",
    );
    // a sandbox: bash else sh; on Linux's disk a terminal of its own inside (bubblewrap's new session)
    const docker = shellArgv({ mode: "docker", platform: "linux" });
    expect(docker.slice(0, 2)).toEqual(["/bin/sh", "-c"]);
    expect(docker[2]).toContain("exec bash -l");
    expect(docker[2]).not.toContain("script");
    expect(shellArgv({ mode: "disk", platform: "darwin" })[2]).not.toContain("script");
    expect(shellArgv({ mode: "disk", platform: "linux" })[2]).toContain("script -qfc");
  });
});

describe("t7gge the pieces under it", () => {
  test("t7gge_docker_gives_a_shell_a_terminal_of_its_own", () => {
    const plain = buildExecArgs({ name: "c", cwd: "/w", envFile: "/e", command: ["sh"] });
    expect(plain.slice(0, 2)).toEqual(["exec", "-i"]);
    const tty = buildExecArgs({ name: "c", cwd: "/w", envFile: "/e", command: ["sh"], tty: true });
    expect(tty.slice(0, 2)).toEqual(["exec", "-it"]);
    expect(tty.at(-1)).toBe("sh");
  });

  test("t7gge_a_sandbox_goes_with_a_terminal_or_an_engine_only", () => {
    const sandbox = {
      settings: { mode: "disk" as const, read_paths: [], write_paths: [] },
      stateBase: "/s",
      area: "/w",
    };
    expect(validateSpec({ argv: ["sh"], cwd: "/w", mode: "pty", sandbox })).toBeUndefined();
    expect(validateSpec({ argv: ["sh"], cwd: "/w", mode: "pipes", sandbox })).toBe(
      "a sandbox needs mode sdk or pty",
    );
  });

  test("t7gge_the_node_s_switch_is_on_unless_the_registry_turns_it_off", () => {
    expect(terminalOf({})).toBe(true);
    expect(terminalOf({ terminal: true })).toBe(true);
    expect(terminalOf({ terminal: false })).toBe(false);
  });

  test("t7gge_the_window_s_words", () => {
    expect(shellTitle(0)).toBe("Shell 1");
    expect(shellStateWords({ state: "running" })).toBeUndefined();
    expect(shellStateWords({ state: "exited", exit_code: 0 })).toBe("Exited");
    expect(shellStateWords({ state: "exited", exit_code: 2 })).toBe("Exited 2");
    expect(shellStateWords({ state: "killed" })).toBe("Ended");
    expect(terminalErrorWords({ code: "terminal_off" })).toContain("Settings › Sandbox");
    expect(terminalErrorWords({ code: "x", message: "why" })).toBe("why");
  });
});

describe("t7gge what the review found", () => {
  test("t7gge_a_manager_never_lists_or_reads_a_person_s_shell", async () => {
    const { managerPorts } = await import("../src/manager-ports");
    const { pipesAdapter } = await import("../src/agent-commands");
    const { realpath } = await import("node:fs/promises");
    const state = await realpath(mkdtempSync(join(tmpdir(), "kodel-7gge-state-")));
    const project = await realpath(folder);
    const environment = { KODEL_STATE_DIR: state };
    const launcher = { exec: process.execPath, args: [join(import.meta.dir, "../src/main.ts")] };
    try {
      const adapter = pipesAdapter({ root: project, environment, launcher });
      const shell = await adapter.start({
        argv: ["sh", "-c", "echo typed-secret-words"],
        cwd: project,
        name: "kt-0000abcd",
        origin: "cli",
      });
      const other = await adapter.start({
        argv: ["sh", "-c", "echo an-agent-said"],
        cwd: project,
        name: "plain",
        origin: "cli",
      });
      await adapter.wait(shell.id, { timeoutMs: 15_000 });
      await adapter.wait(other.id, { timeoutMs: 15_000 });
      const ports = managerPorts({
        root: project,
        environment,
        launcher,
        platform: process.platform,
      });
      const { agents, agentLog } = ports;
      if (agents === undefined || agentLog === undefined) throw new Error("no agent ports");
      const listed = await agents();
      expect(listed.agents.map((a) => a.name)).toEqual(["plain"]);
      expect(await agentLog(shell.id, 20)).toBeUndefined();
      expect(await agentLog("kt-0000abcd", 20)).toBeUndefined();
      expect((await agentLog("plain", 20))?.lines.join("\n")).toContain("an-agent-said");
    } finally {
      rmSync(state, { recursive: true, force: true });
    }
  }, 30_000);

  test("t7gge_script_runs_its_line_with_sh_whatever_the_person_s_shell", () => {
    const line = shellArgv({ mode: "disk", platform: "linux" })[2] ?? "";
    expect(line).toContain("SHELL=/bin/sh exec script -qfc");
  });

  test("t7gge_off_lets_no_window_reach_a_shell_that_runs", async () => {
    const s = fakeSessions();
    s.add({ id: "a_000000001_aaaa", name: "kt-00000001", cwd: folder });
    const off = service(s, { enabled: async () => false });
    expect(await off.link("run:r_0mx6bhhdd_2nvi", "a_000000001_aaaa")).toBeUndefined();
    expect(s.asked).toEqual([]);
  });

  test("t7gge_opens_at_once_keep_the_limit", async () => {
    const s = fakeSessions();
    for (let i = 0; i < MAX_TERMINALS - 1; i++) {
      s.add({ id: `a_00000002${i}_aaaa`, name: `kt-0000002${i}`, cwd: folder });
    }
    const t = service(s, {
      random: (() => {
        let n = 0;
        return () => (++n).toString(16).padStart(16, "0");
      })(),
    });
    const both = await Promise.all([
      t.open("run:r_0mx6bhhdd_2nvi", { by }),
      t.open("run:r_0mx6bhhdd_2nvi", { by }),
    ]);
    expect(both.map((r) => r.ok)).toEqual([true, false]);
    expect(both[1]).toMatchObject({ code: "too_many" });
  });

  test("t7gge_a_close_waits_for_the_end_before_the_records_go", async () => {
    const s = fakeSessions();
    s.add({ id: "a_000000001_aaaa", name: "kt-00000001", cwd: folder });
    // the holder writes its end a moment after the stop
    s.adapter.stop = async (id, o) => {
      s.asked.push(`stop ${id} ${o.by} ${o.via}`);
      setTimeout(() => {
        const row = s.rows.find((r) => r.id === id);
        if (row) row.status = { state: "killed", reason: "stopped" };
      }, 250);
    };
    const remove = s.adapter.remove;
    let stateAtRemove: string | undefined;
    s.adapter.remove = async (id) => {
      stateAtRemove = s.rows.find((r) => r.id === id)?.status.state;
      return remove(id);
    };
    expect(await service(s).close("run:r_0mx6bhhdd_2nvi", "a_000000001_aaaa", "web")).toEqual({
      ok: true,
    });
    expect(stateAtRemove).toBe("killed");
    expect(s.rows).toEqual([]);
  });
});
