/**
 * A person's shells in a workspace (TASK-7GGE, `docs/workspaces.md`, "Terminal"): terminal sessions of the node
 * (`kt-<id>`, `mode: pty`) that run in the workspace's folder and in its sandbox, as its agents do. The window reaches
 * one over a WebSocket of the node (`server.ts`), which is relayed to the session's holder like `kodel agent attach`.
 * The output is the holder's (its ring and its redacted tail); nothing of it is written into a run's history. The
 * node's audit names who opened and closed each shell (`handler.ts`), never what was typed.
 */
import { randomBytes } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { isAbsolute } from "node:path";
import type {
  AttachStream,
  SandboxMode,
  SessionListEntry,
  SessionSpec,
  Started,
  TerminalSize,
} from "@kodel-ai/pipeline-core";

/** The name of a shell's session: `kt-` and eight characters, chosen by the node. */
export const TERMINAL_NAME = /^kt-[0-9a-z]{8}$/;
/**
 * Whether a session is a person's shell: never an agent's, so no manager lists it, reads its output or stops it. Any
 * `kt-` name is taken for one, a name of another form too: a prefix is cheaper to keep out than to argue about.
 */
export const isPersonShell = (name: string | undefined): boolean =>
  name !== undefined && name.toLowerCase().startsWith("kt-");
/** A shell lives at most this long; the person closes it sooner, or it ends with its folder. */
export const TERMINAL_TIMEOUT_MS = 7 * 24 * 3_600_000;
/** The shells one workspace may have open at once. */
export const MAX_TERMINALS = 8;
/** The shells the node keeps open at once, every workspace of the project together. */
export const MAX_NODE_TERMINALS = 32;
/** How long a close waits for a stopped shell to end before its records are taken away. */
const END_WAIT_MS = 3_000;

export type TerminalState = "starting" | "running" | "exited" | "killed" | "lost";

/** A shell as the window lists it. */
export interface WorkspaceTerminal {
  /** The session's id (`a_…`): the address of its socket. */
  id: string;
  /** `kt-<id>`, as `kodel agent ls` shows it. */
  name: string;
  state: TerminalState;
  /** When it got the state it has (milliseconds). */
  since?: number;
  exit_code?: number;
}

export type TerminalRefusal = {
  ok: false;
  code:
    | "unknown_workspace"
    | "not_here"
    | "terminal_off"
    | "too_many"
    | "not_started"
    | "unknown_terminal";
  message: string;
};

export interface WorkspaceTerminals {
  /** The workspace's shells, in the order they were opened. */
  list(ws: string): Promise<WorkspaceTerminal[]>;
  /** Starts a shell in the workspace's folder, in its sandbox. */
  open(
    ws: string,
    o: { size?: TerminalSize; by: Started },
  ): Promise<{ ok: true; terminal: WorkspaceTerminal; sandbox: SandboxMode } | TerminalRefusal>;
  /** Stops a shell that runs and forgets it (its folder of records goes). */
  close(ws: string, id: string, via: "web" | "local"): Promise<{ ok: true } | TerminalRefusal>;
  /** The holder's stream of a live shell of this workspace; `undefined` for any other. */
  link(ws: string, id: string): Promise<AttachStream | undefined>;
  /** Stops every shell under a folder (a workspace taken away): what was there to stop. */
  closeUnder(folder: string, via: "web" | "local"): Promise<number>;
}

/** What the service needs of the node: a session adapter, the workspace's folder, its sandbox, the switch. */
export interface WorkspaceTerminalsDeps {
  sessions: {
    start(spec: SessionSpec): Promise<{ id: string }>;
    list(): Promise<SessionListEntry[]>;
    stop(id: string, o: { by: "person"; via: "web" | "local" }): Promise<unknown>;
    remove(id: string): Promise<void>;
    attach(id: string): Promise<AttachStream>;
  };
  /** The folder of a workspace (`run:<id>`, `session:<wid>`, `ws:<uuid>`); throws for one the node has not. */
  folder(ws: string): Promise<string>;
  /**
   * The project's own checkout: no shell opens there, whatever names it (`main`, a run or a session working in it).
   * It is the person's working copy, which they reach on the node's machine; a shell from another device would commit,
   * switch branches or reset under them, and with no sandbox reach the whole machine.
   */
  checkout: string;
  /** The sandbox the workspace's agents get, with the node's override applied (`KODEL_SANDBOX`). */
  sandbox(area: string): Promise<NonNullable<SessionSpec["sandbox"]>>;
  /** The node's switch (`terminal` of the registry): off, no shell opens. */
  enabled(): Promise<boolean>;
  /** The environment a shell starts with: the node's, cut to what a command needs (`commandEnvironment`). */
  environment(): Record<string, string>;
  platform: NodeJS.Platform;
  /** The person's shell for `none` (their own home and rc files); absent: bash, else sh. */
  loginShell?: string;
  random?: () => string;
}

const realOr = (path: string): string => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

/**
 * The environment of a shell, with a UTF-8 locale where the node has none (a node started by launchd or by the
 * desktop app has no `LANG`): the window sends and shows UTF-8, and a shell in the C locale garbles what is not
 * ASCII and breaks prompts. `C.UTF-8` where the shell runs on Linux (a container too); on macOS `LC_CTYPE=UTF-8`, as
 * Terminal.app sets it. A locale the node has is kept as it is.
 */
export function withUtf8(
  env: Record<string, string>,
  platform: NodeJS.Platform,
): Record<string, string> {
  const set = (name: string) => (env[name] ?? "") !== "";
  if (set("LC_ALL") || set("LC_CTYPE") || set("LANG")) return env;
  return platform === "darwin" ? { ...env, LC_CTYPE: "UTF-8" } : { ...env, LANG: "C.UTF-8" };
}

/** Inside a container or a sandbox the shell is whichever the image or the system has, bash first. */
const ANY_SHELL = "if command -v bash >/dev/null 2>&1; then exec bash -l; else exec sh -l; fi";

/**
 * The argv of a shell. `none` runs the person's own shell in their home. A sandbox runs bash or sh with a home of its
 * own. On Linux the `disk` sandbox starts its process in a session of its own with no terminal to control (bubblewrap's
 * `--new-session`, against `TIOCSTI`), which leaves a shell without Ctrl+C and job control: `script` gives it a
 * terminal of its own inside the sandbox where the system has it.
 */
export function shellArgv(o: {
  mode: SandboxMode;
  platform: NodeJS.Platform;
  loginShell?: string;
}): string[] {
  if (o.mode === "none") {
    const own = o.loginShell;
    if (own !== undefined && isAbsolute(own) && existsSync(own)) return [own, "-l"];
    return ["/bin/sh", "-c", ANY_SHELL];
  }
  if (o.mode === "disk" && o.platform === "linux") {
    return [
      "/bin/sh",
      "-c",
      // `script` runs its command with `$SHELL -c`: the person's fish would not read this line.
      `if command -v script >/dev/null 2>&1; then SHELL=/bin/sh exec script -qfc '${ANY_SHELL.replace(/'/g, "'\\''")}' /dev/null; else ${ANY_SHELL}; fi`,
    ];
  }
  return ["/bin/sh", "-c", ANY_SHELL];
}

const stateOf = (entry: SessionListEntry): TerminalState => entry.status.state;

const viewOf = (entry: SessionListEntry): WorkspaceTerminal => ({
  id: entry.id,
  name: entry.name ?? "",
  state: stateOf(entry),
  ...(entry.status.since === undefined ? {} : { since: entry.status.since }),
  ...(entry.status.exitCode === undefined ? {} : { exit_code: entry.status.exitCode }),
});

const isShell = (entry: SessionListEntry): boolean =>
  entry.problem === undefined &&
  entry.mode === "pty" &&
  entry.name !== undefined &&
  TERMINAL_NAME.test(entry.name);

const inside = (folder: string, path: string): boolean =>
  path === folder || path.startsWith(folder.endsWith("/") ? folder : `${folder}/`);

export function workspaceTerminals(deps: WorkspaceTerminalsDeps): WorkspaceTerminals {
  const random = deps.random ?? (() => randomBytes(8).toString("hex"));
  const nameOf = (): string => {
    const digits = BigInt(`0x${random()}`).toString(36).padStart(8, "0").slice(-8);
    return `kt-${digits}`;
  };
  /** The shells whose folder is this one. */
  const shellsIn = async (folder: string): Promise<SessionListEntry[]> => {
    const real = realOr(folder);
    return (await deps.sessions.list()).filter(
      (e) => isShell(e) && e.cwd !== undefined && realOr(e.cwd) === real,
    );
  };
  const folderOf = async (ws: string): Promise<string | undefined> => {
    try {
      return await deps.folder(ws);
    } catch {
      return undefined;
    }
  };
  const checkout = realOr(deps.checkout);
  const isCheckout = (folder: string): boolean => realOr(folder) === checkout;
  const unknownWorkspace = (ws: string): TerminalRefusal => ({
    ok: false,
    code: "unknown_workspace",
    message: `There is no workspace ${ws} here, or its folder is gone.`,
  });
  /** The open being made now: the next one waits for it (`open`). */
  let opening: Promise<unknown> = Promise.resolve();
  return {
    async list(ws) {
      const folder = await folderOf(ws);
      if (folder === undefined || isCheckout(folder)) return [];
      // In the order they were opened (a session's id begins with its start), so a tab keeps its place and its name.
      return (await shellsIn(folder))
        .map(viewOf)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    },
    open(ws, o) {
      // One open at a time: two presses at once would both count seven shells and both start one.
      const next = opening.then(() => openNow(ws, o));
      opening = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    async close(ws, id, via) {
      const folder = await folderOf(ws);
      const found =
        folder === undefined ? undefined : (await shellsIn(folder)).find((e) => e.id === id);
      if (found === undefined) {
        return { ok: false, code: "unknown_terminal", message: "There is no such shell here." };
      }
      await shutDown(found, via);
      return { ok: true };
    },
    async link(ws, id) {
      // Off is off for the shells that run too: no window reaches one until the person turns it on again.
      if (!(await deps.enabled())) return undefined;
      const folder = await folderOf(ws);
      if (folder === undefined || isCheckout(folder)) return undefined;
      const found = (await shellsIn(folder)).find((e) => e.id === id);
      if (found === undefined || found.status.state !== "running") return undefined;
      return deps.sessions.attach(id).catch(() => undefined);
    },
    async closeUnder(folder, via) {
      // Called once the folder is gone, when no path of it resolves any more: as given and as it resolved, both.
      const folders = [...new Set([folder, realOr(folder)])];
      const under = (await deps.sessions.list()).filter((e) => {
        const cwd = e.cwd;
        if (!isShell(e) || cwd === undefined) return false;
        return [cwd, realOr(cwd)].some((path) => folders.some((f) => inside(f, path)));
      });
      for (const entry of under) await shutDown(entry, via);
      return under.length;
    },
  };

  async function openNow(
    ws: string,
    o: { size?: TerminalSize; by: Started },
  ): Promise<{ ok: true; terminal: WorkspaceTerminal; sandbox: SandboxMode } | TerminalRefusal> {
    if (!(await deps.enabled())) {
      return {
        ok: false,
        code: "terminal_off",
        message:
          "The terminal is turned off on this node (Settings › Sandbox › Terminal in workspaces).",
      };
    }
    const folder = await folderOf(ws);
    if (folder === undefined || !existsSync(folder)) return unknownWorkspace(ws);
    if (isCheckout(folder)) {
      return {
        ok: false,
        code: "not_here",
        message:
          "A shell opens in a workspace, not in the project's own checkout: open a terminal there on the node's machine.",
      };
    }
    const live = (await shellsIn(folder)).filter(
      (e) => e.status.state === "running" || e.status.state === "starting",
    );
    const everywhere = (await deps.sessions.list()).filter(
      (e) => isShell(e) && (e.status.state === "running" || e.status.state === "starting"),
    );
    if (everywhere.length >= MAX_NODE_TERMINALS) {
      return {
        ok: false,
        code: "too_many",
        message: `This node has ${MAX_NODE_TERMINALS} shells open: close one first.`,
      };
    }
    if (live.length >= MAX_TERMINALS) {
      return {
        ok: false,
        code: "too_many",
        message: `This workspace has ${MAX_TERMINALS} shells open: close one first.`,
      };
    }
    let sandbox: NonNullable<SessionSpec["sandbox"]>;
    try {
      sandbox = await deps.sandbox(folder);
    } catch (error) {
      return {
        ok: false,
        code: "not_started",
        message: `The workspace's sandbox cannot be read: ${(error as Error).message}`,
      };
    }
    const mode = sandbox.settings.mode;
    const name = nameOf();
    try {
      const started = await deps.sessions.start({
        argv: shellArgv({
          mode,
          platform: deps.platform,
          ...(deps.loginShell === undefined ? {} : { loginShell: deps.loginShell }),
        }),
        cwd: folder,
        env: {
          ...withUtf8(deps.environment(), mode === "docker" ? "linux" : deps.platform),
          // The banner of macOS's own bash, which a sandbox starts where it has no other.
          BASH_SILENCE_DEPRECATION_WARNING: "1",
        },
        inheritEnv: false,
        name,
        mode: "pty",
        // The person's, at the command line or in the window: its name goes with its folder (`remove`).
        origin: "cli",
        lifetime: "detached",
        timeoutMs: TERMINAL_TIMEOUT_MS,
        startedBy: o.by,
        ...(o.size === undefined ? {} : { size: o.size }),
        sandbox,
      });
      return {
        ok: true,
        sandbox: mode,
        terminal: { id: started.id, name, state: "running" },
      };
    } catch (error) {
      return {
        ok: false,
        code: "not_started",
        message: `The shell did not start: ${(error as Error).message}`,
      };
    }
  }

  async function shutDown(entry: SessionListEntry, via: "web" | "local"): Promise<void> {
    if (entry.status.state === "running" || entry.status.state === "starting") {
      await deps.sessions.stop(entry.id, { by: "person", via }).catch(() => undefined);
      // The holder writes its end a moment after the stop: its records go only once they are final.
      const until = Date.now() + END_WAIT_MS;
      while (Date.now() < until) {
        const now = (await deps.sessions.list().catch(() => [])).find((e) => e.id === entry.id);
        if (
          now === undefined ||
          (now.status.state !== "running" && now.status.state !== "starting")
        )
          break;
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    // A holder that has still not written its end keeps the folder: the next close, or `agent prune`, takes it.
    await deps.sessions.remove(entry.id).catch(() => undefined);
  }
}
