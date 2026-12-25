/**
 * The host of a workspace's sidecar (`sidecar.scope: "workspace"`, docs/plugins.md, "A workspace's sidecar"): one
 * process per plugin and workspace, apart from any session, that runs the plugin's sidecar (a browser) for every
 * session and run of the workspace and for the person's window.
 *
 * - It is a process of its own (`kodel sidecar-host`), started by the first session that needs it and left running by
 *   the sessions that go: a session's end, the node's restart and a new session do not take the browser away. It
 *   stops by the plugin's `lifetime`: once nothing keeps it (a session connected, a window watching, the person
 *   driving, a request waiting) for `idle_stop_s`, or when the person stops it.
 * - Its record (`<state base>/run/<uid>/sidecars/<key>.json`, mode 0600) names its socket and a token; the folder is
 *   closed to every sandbox, so only kodel's own processes (a session's server in its holder, the node) reach it.
 * - The wire is one JSON object a line. A session sends its calls with the run and step its server bound them to; the
 *   host asks it back for what only that session can do (keep a file with its step, ask its run's question). A window
 *   (through the node) sends what the screen takes and is sent what it shows.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdir, open, readFile, rm, writeFile } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import {
  decodeSidecarHostRecord,
  encodeSidecarHostRecord,
  KodelError,
  type ScreenIn,
  type ScreenOut,
  type SidecarHostRecord,
  screenInSchema,
} from "@kodel-ai/pipeline-core";
import type { CallCtxWire, CallEffects, SidecarKeep } from "@kodel-ai/pipeline-core/plugins";
import type { CallRun, PluginNotice } from "./process";
import type { Screen } from "./screen-hub";
import type { SidecarCall, SidecarFile, SidecarLike } from "./sidecar";

/** One line of the wire at most: a frame of the screen is the largest thing on it. */
/** A line of the wire: a file a sidecar shows (20 MB, in base64) fits in one. */
const MAX_LINE = 32 * 1024 * 1024;
/** How long a session waits for a host it started to listen. */
const START_WAIT_MS = 60_000;
/** How often the host looks whether anything still keeps it. */
const KEEP_TICK_MS = 5_000;
/** A link that says nothing this long is closed; at most this many links at once. */
const HELLO_MS = 10_000;
const MAX_LINKS = 64;
/** How long a host waits for the one before it (stopping) to let go of the workspace. */
const TAKE_OVER_MS = 30_000;

/** The token a link presents, compared in constant time. */
const sameToken = (given: unknown, token: string): boolean => {
  if (typeof given !== "string") return false;
  const a = Buffer.from(given);
  const b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** The one host of a key holds this file (its pid): a second waits for it or goes. */
const pidPath = (base: string, key: string) => join(sidecarHostDir(base), `${key}.pid`);

/**
 * Takes the key for this process: `false` when another host that runs holds it past `TAKE_OVER_MS` (it is not
 * stopping), so this one goes.
 */
async function holdKey(base: string, key: string): Promise<boolean> {
  const file = pidPath(base, key);
  const end = Date.now() + TAKE_OVER_MS;
  while (true) {
    try {
      const h = await open(file, "wx", 0o600);
      await h.writeFile(String(process.pid));
      await h.close();
      return true;
    } catch {
      const held = Number(await readFile(file, "utf8").catch(() => ""));
      if (!Number.isInteger(held) || held <= 0 || !alive(held)) {
        await rm(file, { force: true });
        continue;
      }
      // One that runs and serves keeps it; one that stops (its record gone) lets go soon.
      if ((await readSidecarHost(base, key)) !== undefined || Date.now() > end) return false;
      await new Promise((r) => setTimeout(r, 200));
    }
  }
}

/**
 * Starts the host of a key once: whoever takes `<key>.lock` spawns it, the others wait for its record. A session's
 * first call and the person's Start go through here alike.
 */
export async function startSidecarHostOnce(o: {
  base: string;
  key: string;
  spawn: () => void;
  waitMs?: number;
}): Promise<boolean> {
  const dir = sidecarHostDir(o.base);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const running = async () => {
    const record = await readSidecarHost(o.base, o.key);
    return record !== undefined && alive(record.pid);
  };
  if (await running()) return true;
  const lock = join(dir, `${o.key}.lock`);
  const mine = await open(lock, "wx", 0o600)
    .then(async (h) => {
      await h.close();
      return true;
    })
    .catch(() => false);
  if (mine) o.spawn();
  try {
    const end = Date.now() + (o.waitMs ?? START_WAIT_MS);
    while (Date.now() < end) {
      if (await running()) return true;
      await new Promise((r) => setTimeout(r, 200));
    }
    return false;
  } finally {
    // Ours goes; one left by a process that died while starting goes too, so the next try starts the host itself.
    await rm(lock, { force: true });
  }
}

const currentUid = (): number => (typeof process.getuid === "function" ? process.getuid() : 0);

/** Where the hosts of a state base keep their records and sockets. */
export const sidecarHostDir = (base: string): string =>
  join(base, "run", String(currentUid()), "sidecars");

/** One host per connector, project and workspace. */
export const sidecarHostKey = (project: string, workspace: string, connector: string): string =>
  createHash("sha256")
    .update(`${project}\u0000${workspace}\u0000${connector}`)
    .digest("hex")
    .slice(0, 16);

const recordPath = (base: string, key: string) => join(sidecarHostDir(base), `${key}.json`);

/** The record of a host, if one is written and readable. */
export async function readSidecarHost(
  base: string,
  key: string,
): Promise<SidecarHostRecord | undefined> {
  try {
    const decoded = decodeSidecarHostRecord(
      JSON.parse(await readFile(recordPath(base, key), "utf8")),
    );
    return decoded.ok ? decoded.record : undefined;
  } catch {
    return undefined;
  }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

// ── the wire ────────────────────────────────────────────────────────────────────────────────────────────────────

type Wire = Record<string, unknown> & { id?: number; m?: string };

/** A socket that sends and reads one JSON object a line. */
class Line {
  private buffer = "";
  constructor(
    readonly socket: Socket,
    onMessage: (msg: Wire) => void,
    onClose: () => void,
  ) {
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      this.buffer += chunk;
      if (this.buffer.length > MAX_LINE && !this.buffer.includes("\n")) {
        socket.destroy();
        return;
      }
      let at = this.buffer.indexOf("\n");
      while (at >= 0) {
        const line = this.buffer.slice(0, at);
        this.buffer = this.buffer.slice(at + 1);
        if (line.trim() !== "") {
          try {
            const msg = JSON.parse(line) as Wire;
            if (msg !== null && typeof msg === "object" && !Array.isArray(msg)) onMessage(msg);
          } catch {
            socket.destroy();
            return;
          }
        }
        at = this.buffer.indexOf("\n");
      }
    });
    socket.on("close", onClose);
    socket.on("error", () => socket.destroy());
  }

  send(msg: Wire): void {
    if (this.socket.destroyed) return;
    this.socket.write(`${JSON.stringify(msg)}\n`);
  }

  get pending(): number {
    return this.socket.writableLength;
  }
}

const errorOf = (e: unknown): { code: string; message: string } => {
  const code = (e as { code?: unknown })?.code;
  return {
    code:
      typeof code === "string" && /^[A-Z][A-Z0-9_]+$/.test(code) ? code : "CONNECTOR_UNAVAILABLE",
    message: e instanceof Error ? e.message : String(e),
  };
};

const failure = (error: { code?: unknown; message?: unknown } | undefined): KodelError =>
  new KodelError(
    (typeof error?.code === "string" ? error.code : "CONNECTOR_UNAVAILABLE") as never,
    typeof error?.message === "string" ? error.message : "the workspace's sidecar failed",
  );

const runOf = (raw: unknown): CallRun | undefined => {
  const r = raw as { id?: unknown; attempt?: unknown; step?: unknown } | undefined;
  if (typeof r?.id !== "string" || typeof r.attempt !== "number") return undefined;
  return { id: r.id, attempt: r.attempt, ...(typeof r.step === "string" ? { step: r.step } : {}) };
};

// ── the host ────────────────────────────────────────────────────────────────────────────────────────────────────

/** A session connected to the host: what it is asked back for during its calls. */
interface SessionClient {
  session: string;
  line: Line;
  /** Requests of the host to the session that wait for its answer. */
  asked: Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>;
  seq: number;
}

export interface SidecarHostServerOptions {
  base: string;
  key: string;
  connector: string;
  project: string;
  workspace: string;
  build: string;
  /** The workspace's sidecar, made once a session connects. */
  sidecar: () => Promise<
    SidecarLike & {
      endSession(session: string): Promise<void>;
      warm(): Promise<void>;
      readonly calling: number;
    }
  >;
  screen?: Screen;
  lifetime: { idle_stop_s: number; keep_while: readonly SidecarKeep[] };
  onLog?: (line: string) => void;
  /** Time, for tests. */
  now?: () => number;
}

export class SidecarHostServer {
  private server: Server | undefined;
  private readonly token = randomBytes(24).toString("base64url");
  private readonly sessions = new Map<string, SessionClient>();
  private readonly viewers = new Map<string, Line>();
  private tick: ReturnType<typeof setInterval> | undefined;
  private idleSince: number;
  private stopping: Promise<void> | undefined;
  private made: ReturnType<SidecarHostServerOptions["sidecar"]> | undefined;
  /** Resolved when the host has stopped. */
  readonly stopped: Promise<void>;
  private resolveStopped: () => void = () => {};

  constructor(private readonly o: SidecarHostServerOptions) {
    this.idleSince = (o.now ?? Date.now)();
    this.stopped = new Promise((resolve) => {
      this.resolveStopped = resolve;
    });
  }

  /** What a session asks back routes here: `attach` and `ask` of a call made by `from`. */
  async askSession(from: string | undefined, method: string, params: Wire): Promise<unknown> {
    const client = from === undefined ? undefined : this.sessions.get(from);
    if (client === undefined) {
      throw new KodelError(
        "PLUGIN_UNSUPPORTED",
        `the session the call came from is gone: ${method} is not made`,
      );
    }
    client.seq += 1;
    const id = client.seq;
    return new Promise((resolve, reject) => {
      client.asked.set(id, { resolve, reject });
      client.line.send({ id, m: method, ...params });
    });
  }

  /** The screen's messages to the windows that watch (the node's links). */
  screenSink(msg: ScreenOut, to?: string): void {
    for (const [viewer, line] of this.viewers) {
      if (to !== undefined && viewer !== to) continue;
      // A frame a slow link cannot take is skipped, never queued: the next one shows the screen as it is.
      if (msg.t === "frame" && line.pending > 2 * 1024 * 1024) continue;
      line.send({ m: "screen-out", msg, ...(to === undefined ? {} : { to }) });
    }
  }

  /** Starts serving; `false` when another host of the key serves it (this one should go). */
  async start(): Promise<boolean> {
    const dir = sidecarHostDir(this.o.base);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (!(await holdKey(this.o.base, this.o.key))) {
      this.resolveStopped();
      return false;
    }
    const socket = join(dir, `${this.o.key}.sock`);
    await rm(socket, { force: true });
    this.server = createServer((s) => this.accept(s));
    await new Promise<void>((resolve, reject) => {
      this.server?.once("error", reject);
      this.server?.listen(socket, () => resolve());
    });
    const record: SidecarHostRecord = {
      v: 1,
      pid: process.pid,
      started: (this.o.now ?? Date.now)(),
      connector: this.o.connector,
      project: this.o.project,
      workspace: this.o.workspace,
      socket,
      token: this.token,
      build: this.o.build,
    };
    await writeFile(recordPath(this.o.base, this.o.key), encodeSidecarHostRecord(record), {
      mode: 0o600,
    });
    this.tick = setInterval(() => void this.look(), KEEP_TICK_MS);
    this.tick.unref?.();
    return true;
  }

  /** Whether anything keeps it now, by the plugin's lifetime. */
  keeps(): boolean {
    const keep = new Set(this.o.lifetime.keep_while);
    if (keep.has("session") && this.sessions.size > 0) return true;
    const screen = this.o.screen?.keeps();
    if (screen !== undefined) {
      if (keep.has("watched") && screen.watched) return true;
      if (keep.has("held") && screen.held) return true;
      if (keep.has("asked") && screen.asked) return true;
    }
    return false;
  }

  /** Looks whether it may go: nothing kept it for its idle time. */
  async look(): Promise<void> {
    const now = (this.o.now ?? Date.now)();
    if (this.keeps()) {
      this.idleSince = now;
      return;
    }
    if (now - this.idleSince >= this.o.lifetime.idle_stop_s * 1000) await this.stop("idle");
  }

  /** It stops: the sidecar's `onStop`, the socket and the record go. */
  stop(why: string): Promise<void> {
    this.stopping ??= (async () => {
      this.o.onLog?.(`the workspace's sidecar stops: ${why}`);
      if (this.tick !== undefined) clearInterval(this.tick);
      // No new link comes to a host that stops: its record goes first, and the next host waits for the key.
      const mine = await readSidecarHost(this.o.base, this.o.key);
      if (mine?.token === this.token)
        await rm(recordPath(this.o.base, this.o.key), { force: true });
      const made = await this.made?.catch(() => undefined);
      await made?.stop().catch(() => undefined);
      for (const c of this.sessions.values()) c.line.socket.destroy();
      for (const l of this.viewers.values()) l.socket.destroy();
      await new Promise<void>((resolve) =>
        this.server ? this.server.close(() => resolve()) : resolve(),
      );
      const held = await readFile(pidPath(this.o.base, this.o.key), "utf8").catch(() => "");
      if (held === String(process.pid)) await rm(pidPath(this.o.base, this.o.key), { force: true });
      this.resolveStopped();
    })();
    return this.stopping;
  }

  private sidecar() {
    this.made ??= this.o.sidecar();
    this.made.catch(() => {
      this.made = undefined;
    });
    return this.made;
  }

  private links = 0;

  private accept(socket: Socket): void {
    if (this.links >= MAX_LINKS) {
      socket.destroy();
      return;
    }
    this.links += 1;
    socket.once("close", () => {
      this.links -= 1;
    });
    const hello = setTimeout(() => {
      if (who === undefined) socket.destroy();
    }, HELLO_MS);
    hello.unref?.();
    let who:
      | { kind: "session"; client: SessionClient }
      | { kind: "viewer"; viewer: string }
      | undefined;
    const calls = new Map<number, AbortController>();
    const line = new Line(
      socket,
      (msg) => {
        if (who === undefined) {
          if (msg.m !== "hello" || !sameToken(msg.token, this.token)) {
            socket.destroy();
            return;
          }
          if (msg.kind === "session" && typeof msg.session === "string" && msg.session !== "") {
            const client: SessionClient = { session: msg.session, line, asked: new Map(), seq: 0 };
            // A session that connects again replaces its old link.
            this.sessions.get(msg.session)?.line.socket.destroy();
            this.sessions.set(msg.session, client);
            who = { kind: "session", client };
          } else if (msg.kind === "viewer" && typeof msg.viewer === "string" && msg.viewer !== "") {
            // A window that links again replaces its old link, which goes quietly: it is still watching.
            const old = this.viewers.get(msg.viewer);
            this.viewers.set(msg.viewer, line);
            old?.socket.destroy();
            who = { kind: "viewer", viewer: msg.viewer };
          } else {
            socket.destroy();
            return;
          }
          line.send({ id: msg.id, ok: true });
          return;
        }
        if (who.kind === "viewer") {
          if (msg.m === "screen-in") {
            const checked = screenInSchema.safeParse(msg.msg);
            if (!checked.success) {
              socket.destroy();
              return;
            }
            this.o.screen?.fromWindow(who.viewer, checked.data as ScreenIn);
          } else if (msg.m === "stop") {
            line.send({ id: msg.id, ok: true });
            void this.stop("the person stopped it");
          } else if (msg.m === "start") {
            // A person starts the browser from the window, with no session: its process starts now. One that cannot
            // start (not installed, say) says why, and a host nobody else uses goes: the window shows it stopped.
            const id = msg.id;
            void this.sidecar()
              .then((s) => s.warm())
              .then(
                () => line.send({ id, ok: true }),
                (e) => {
                  const error = errorOf(e);
                  this.o.onLog?.(`the sidecar did not start: ${error.message}`);
                  line.send({ id, ok: false, error });
                  if (this.sessions.size === 0) void this.stop("its sidecar did not start");
                },
              );
          }
          return;
        }
        const client = who.client;
        // An answer of the session to what the host asked it.
        if (msg.m === undefined && typeof msg.id === "number") {
          const asked = client.asked.get(msg.id);
          client.asked.delete(msg.id);
          if (asked === undefined) return;
          if (msg.ok === true) asked.resolve(msg.result);
          else asked.reject(failure(msg.error as never));
          return;
        }
        if (msg.m === "cancel" && typeof msg.of === "number") {
          calls.get(msg.of)?.abort(new KodelError("CONNECTOR_UNAVAILABLE" as never, "cancelled"));
          return;
        }
        if (msg.m === "call" && typeof msg.id === "number") {
          const id = msg.id;
          const abort = new AbortController();
          calls.set(id, abort);
          void this.call(client, msg, abort.signal)
            .then(
              (r) => line.send({ id, ok: true, result: r.result, effects: r.effects }),
              (e) => line.send({ id, ok: false, error: errorOf(e) }),
            )
            .finally(() => calls.delete(id));
          return;
        }
        if (msg.m === "endStep" && typeof msg.id === "number") {
          const id = msg.id;
          void this.sidecar()
            .then((s) => s.endStep(String(msg.run), String(msg.slug), Number(msg.attempt)))
            .then(
              () => line.send({ id, ok: true }),
              (e) => line.send({ id, ok: false, error: errorOf(e) }),
            );
          return;
        }
        if (msg.m === "bye") socket.destroy();
      },
      () => {
        for (const c of calls.values()) c.abort();
        if (who?.kind === "viewer") {
          if (this.viewers.get(who.viewer) !== line) return;
          this.viewers.delete(who.viewer);
          this.o.screen?.fromWindow(who.viewer, { t: "watch", profile: "off" });
        } else if (who?.kind === "session") {
          const client = who.client;
          for (const a of client.asked.values()) a.reject(new Error("the session left"));
          if (this.sessions.get(client.session) === client) {
            this.sessions.delete(client.session);
            void this.made?.then((s) => s.endSession(client.session)).catch(() => undefined);
          }
        }
      },
    );
  }

  private async call(
    client: SessionClient,
    msg: Wire,
    signal: AbortSignal,
  ): Promise<{ result: unknown; effects?: CallEffects }> {
    const sidecar = await this.sidecar();
    const effects: CallEffects = { methods: [], wrote: false, pushed: false };
    const run = runOf(msg.run);
    const c: SidecarCall = {
      screen: msg.screen !== false,
      timeoutMs: Number(msg.timeoutMs) || 60_000,
      signal,
      session: client.session,
      inRun: msg.inRun === true,
      effects,
      ...(run === undefined ? {} : { run }),
      ...(msg.ctx !== null && typeof msg.ctx === "object" ? { ctx: msg.ctx as CallCtxWire } : {}),
      onNotice: (notice: PluginNotice) => client.line.send({ m: "notice", of: msg.id, notice }),
    };
    const result = await sidecar.call(
      String(msg.tool),
      (msg.args ?? {}) as Record<string, unknown>,
      c,
    );
    return { result, effects };
  }
}

// ── a session's side ────────────────────────────────────────────────────────────────────────────────────────────

export interface WorkspaceSidecarClientOptions {
  base: string;
  key: string;
  /** The session that calls (`kx-…`, `kw-…`) and whether it serves a run. */
  session: string;
  inRun: boolean;
  /** Starts the host when none runs (detached: it outlives the session). */
  spawn: () => void;
  /** What only this session can do for its calls. */
  attach?: (run: CallRun | undefined, file: SidecarFile) => Promise<{ id: string }>;
  ask?: (run: CallRun, request: { plugin: string; reason: string }) => Promise<void>;
  plugin: string;
  /** Told each time the session links to the host (the first time, and after the host came back). */
  onLinked?: () => void;
}

/** The workspace's sidecar as a session's connection calls it: through its host, which it starts when none runs. */
export class WorkspaceSidecarClient implements SidecarLike {
  private link: Promise<Line> | undefined;
  private seq = 0;
  private readonly waiting = new Map<
    number,
    { resolve(v: Wire): void; reject(e: unknown): void; onNotice?: (n: PluginNotice) => void }
  >();
  private closed = false;

  constructor(private readonly o: WorkspaceSidecarClientOptions) {}

  async call(tool: string, args: Record<string, unknown>, c: SidecarCall): Promise<unknown> {
    const line = await this.connected();
    this.seq += 1;
    const id = this.seq;
    const answer = new Promise<Wire>((resolve, reject) => {
      this.waiting.set(id, {
        resolve,
        reject,
        ...(c.onNotice === undefined ? {} : { onNotice: c.onNotice }),
      });
    });
    const onAbort = () => {
      line.send({ m: "cancel", of: id });
      const w = this.waiting.get(id);
      this.waiting.delete(id);
      w?.reject(c.signal.reason ?? new KodelError("CONNECTOR_UNAVAILABLE" as never, "cancelled"));
    };
    c.signal.addEventListener("abort", onAbort, { once: true });
    line.send({
      id,
      m: "call",
      tool,
      args,
      screen: c.screen !== false,
      timeoutMs: c.timeoutMs,
      inRun: c.inRun ?? this.o.inRun,
      ...(c.run === undefined ? {} : { run: c.run }),
      ...(c.ctx === undefined ? {} : { ctx: c.ctx }),
    });
    try {
      const msg = await answer;
      if (msg.ok !== true) throw failure(msg.error as never);
      const effects = msg.effects as CallEffects | undefined;
      if (effects !== undefined && c.effects !== undefined) {
        for (const m of effects.methods ?? [])
          if (!c.effects.methods.includes(m)) c.effects.methods.push(m);
        c.effects.wrote ||= effects.wrote === true;
        c.effects.pushed ||= effects.pushed === true;
      }
      return msg.result;
    } finally {
      c.signal.removeEventListener("abort", onAbort);
    }
  }

  async endStep(runId: string, slug: string, attempt: number): Promise<void> {
    if (this.link === undefined) return;
    const line = await this.link.catch(() => undefined);
    if (line === undefined) return;
    this.seq += 1;
    const id = this.seq;
    const answer = new Promise<Wire>((resolve, reject) =>
      this.waiting.set(id, { resolve, reject }),
    );
    line.send({ id, m: "endStep", run: runId, slug, attempt });
    // A host that does not answer never holds the step's checks for longer than this.
    await Promise.race([
      answer.catch(() => undefined),
      new Promise((r) => setTimeout(r, 30_000).unref?.()),
    ]);
  }

  /** The session goes: it leaves the host, which keeps the browser for the workspace. */
  async stop(): Promise<void> {
    this.closed = true;
    const line = await this.link?.catch(() => undefined);
    if (line !== undefined) {
      line.send({ m: "bye" });
      line.socket.end();
    }
  }

  private connected(): Promise<Line> {
    if (this.closed)
      return Promise.reject(
        new KodelError("CONNECTOR_UNAVAILABLE" as never, "the session stopped"),
      );
    this.link ??= this.open().then(
      (line) => {
        this.o.onLinked?.();
        return line;
      },
      (e) => {
        this.link = undefined;
        throw e;
      },
    );
    return this.link;
  }

  private async open(): Promise<Line> {
    const first = await this.tryRecord();
    if (first !== undefined) return first;
    // None runs: this session starts it, unless another one (a session, the person's Start) is starting it now.
    await startSidecarHostOnce({ base: this.o.base, key: this.o.key, spawn: this.o.spawn });
    const line = await this.tryRecord();
    if (line !== undefined) return line;
    throw new KodelError(
      "CONNECTOR_UNAVAILABLE",
      `connector "${this.o.plugin}": the workspace's sidecar did not start`,
    );
  }

  /** A link to the host its record names, if it runs and takes this session. */
  private async tryRecord(): Promise<Line | undefined> {
    const record = await readSidecarHost(this.o.base, this.o.key);
    if (record === undefined || !alive(record.pid)) return undefined;
    return new Promise((resolve) => {
      const socket = connect(record.socket);
      let done = false;
      const settle = (line: Line | undefined) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(line);
      };
      const timer = setTimeout(() => {
        socket.destroy();
        settle(undefined);
      }, HELLO_MS);
      socket.once("error", () => settle(undefined));
      socket.once("connect", () => {
        const line = new Line(
          socket,
          (msg) => {
            if (!done) {
              if (msg.ok === true) settle(line);
              else {
                socket.destroy();
                settle(undefined);
              }
              return;
            }
            void this.fromHost(line, msg);
          },
          () => {
            settle(undefined);
            this.link = undefined;
            for (const w of this.waiting.values())
              w.reject(
                new KodelError(
                  "CONNECTOR_UNAVAILABLE" as never,
                  "the workspace's sidecar went away",
                ),
              );
            this.waiting.clear();
          },
        );
        line.send({
          id: 0,
          m: "hello",
          token: record.token,
          kind: "session",
          session: this.o.session,
        });
      });
    });
  }

  private async fromHost(line: Line, msg: Wire): Promise<void> {
    if (msg.m === "notice") {
      this.waiting.get(Number(msg.of))?.onNotice?.(msg.notice as PluginNotice);
      return;
    }
    if (msg.m === undefined && typeof msg.id === "number") {
      const w = this.waiting.get(msg.id);
      this.waiting.delete(msg.id);
      w?.resolve(msg);
      return;
    }
    // The host asks this session for what only it can do in its call.
    const id = msg.id;
    try {
      let result: unknown = null;
      if (msg.m === "attach") {
        if (this.o.attach === undefined)
          throw new KodelError("PLUGIN_UNSUPPORTED", "this session keeps no file");
        const f = msg.file as
          | { name?: unknown; mime?: unknown; bytes?: unknown; plugin?: unknown }
          | undefined;
        result = await this.o.attach(runOf(msg.run), {
          name: String(f?.name ?? ""),
          mime: String(f?.mime ?? ""),
          bytes: Buffer.from(String(f?.bytes ?? ""), "base64"),
          ...(typeof f?.plugin === "string" ? { plugin: f.plugin } : {}),
        });
      } else if (msg.m === "ask") {
        const run = runOf(msg.run);
        if (this.o.ask === undefined || run === undefined)
          throw new KodelError("PLUGIN_UNSUPPORTED", "this session has no question to ask");
        const r = msg.request as { plugin?: unknown; reason?: unknown } | undefined;
        await this.o.ask(run, { plugin: String(r?.plugin ?? ""), reason: String(r?.reason ?? "") });
      } else
        throw new KodelError("PLUGIN_UNSUPPORTED", `${String(msg.m)} is not asked of a session`);
      line.send({ id, ok: true, result });
    } catch (e) {
      line.send({ id, ok: false, error: errorOf(e) });
    }
  }
}

// ── the node's side: a window's link to the screen ─────────────────────────────────────────────────────────────

/** A window's link to a workspace's screen, through the node; `undefined` when no host runs. */
export async function connectSidecarHostScreen(o: {
  base: string;
  key: string;
  viewer: string;
  onMessage: (msg: ScreenOut) => void;
  onClose: () => void;
}): Promise<
  | {
      send(msg: ScreenIn): void;
      /** Starts the sidecar: whether it did, and why not. */
      start(): Promise<{ ok: true } | { ok: false; message: string }>;
      stop(): void;
      close(): void;
    }
  | undefined
> {
  const record = await readSidecarHost(o.base, o.key);
  if (record === undefined || !alive(record.pid)) return undefined;
  return new Promise((resolve) => {
    const socket = connect(record.socket);
    let ready = false;
    socket.once("error", () => {
      if (!ready) resolve(undefined);
    });
    socket.once("connect", () => {
      let started: ((r: { ok: true } | { ok: false; message: string }) => void) | undefined;
      const line = new Line(
        socket,
        (msg) => {
          if (!ready) {
            ready = msg.ok === true;
            resolve(
              ready
                ? {
                    send: (m) => line.send({ m: "screen-in", msg: m }),
                    start: () =>
                      new Promise((done) => {
                        started = done;
                        line.send({ id: 2, m: "start" });
                      }),
                    stop: () => line.send({ id: 1, m: "stop" }),
                    close: () => socket.end(),
                  }
                : undefined,
            );
            return;
          }
          if (msg.m === "screen-out") o.onMessage(msg.msg as ScreenOut);
          else if (msg.m === undefined && msg.id === 2) {
            const error = msg.error as { message?: unknown } | undefined;
            started?.(
              msg.ok === true
                ? { ok: true }
                : {
                    ok: false,
                    message:
                      typeof error?.message === "string" ? error.message : "it did not start",
                  },
            );
            started = undefined;
          }
        },
        () => {
          started?.({ ok: false, message: "the workspace's sidecar stopped" });
          started = undefined;
          if (!ready) resolve(undefined);
          else o.onClose();
        },
      );
      line.send({ id: 0, m: "hello", token: record.token, kind: "viewer", viewer: o.viewer });
    });
  });
}
