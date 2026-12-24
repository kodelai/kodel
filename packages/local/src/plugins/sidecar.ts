/**
 * The sidecar of a plugin (`sidecar` in the manifest, docs/plugins.md, "A sidecar"): the process that runs a plugin's
 * tools beside an agent's session (a browser), instead of in the node.
 *
 * - One process per plugin and agent session, started at the first call of one of its tools and kept until the session
 *   stops: the worker's MCP server, which the session's holder runs outside the sandbox and stops with the session,
 *   stops it (`stopSidecars`), `onStop` first.
 * - It serves one step of a run at a time. A call is made on the one step an agent works now (the gateway names it);
 *   when that is another step (or another attempt) than the one the sidecar serves, the old step ends (`onStepEnd`)
 *   and the new one begins (`onStepStart`) before the call: the plugin starts each step clean. With several steps open
 *   at once (a fork) the gateway names none, and the call is refused (`SIDECAR_IN_OTHER_STEP`).
 * - A process that dies is started again once in a step; a second death leaves the step without it
 *   (`CONNECTOR_UNAVAILABLE`) until the next step.
 */
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  type CallCtxWire,
  type CallEffects,
  SIDECAR_LIMITS,
} from "@kodel-ai/pipeline-core/plugins";
import type { CallRun, PluginNotice, PluginProcess } from "./process";
import type { Screen } from "./screen-hub";

/** The agent's session a worker's server serves, as the session's holder told it (`KODEL_SIDECAR_SESSION`). */
export interface SidecarSession {
  /** The session's name (`kw-…`, `kx-…`); a workspace's sidecar is named for its workspace (`ws:<id>`). */
  session: string;
  /** The agent's working copy. */
  workspace: string;
  /** The server serves a run: every call of a sidecar's tool is made on one of its steps. */
  inRun: boolean;
  /**
   * Keeps a file a sidecar gives (`ctx.attach`) with the step its call is made on (the run's attachments), or, in a
   * session with no run, shows it the person in the chat. Absent: the server keeps none, and `attach` is refused.
   * `from`: the session the call came from (a workspace's sidecar serves several).
   */
  attach?: (run: CallRun | undefined, file: SidecarFile, from?: string) => Promise<{ id: string }>;
  /**
   * Opens the question that asks the person for the screen (`ctx.screen.handoff`) on the call's step: the step waits
   * for them as on any question. Absent: a session with no run, which has no question to wait on.
   */
  ask?: (run: CallRun, request: { plugin: string; reason: string }, from?: string) => Promise<void>;
  /**
   * This process is the host of the workspace's sidecar (`scope: "workspace"`): it runs it for the sessions of the
   * workspace, with a screen of its own that they share. Absent: a session's server, which reaches a workspace's
   * sidecar through its host.
   */
  host?: { screen?: Screen; key: string };
  /**
   * Starts the host of a workspace's sidecar (detached: it outlives the session), for the connector of `key`. Absent: a
   * workspace's sidecar is unavailable here.
   */
  spawnHost?: (
    connector: string,
    key: string,
    lifetime?: { idle_stop_s: number; keep_while: readonly string[] },
  ) => void;
}

/** A file a sidecar keeps, as its `ctx.attach` gave it. */
export interface SidecarFile {
  name: string;
  mime: string;
  bytes: Uint8Array;
  /** The plugin it is of: the chat shows whose it is. */
  plugin?: string;
}

/** A call of a sidecar's tool, as the connection makes it. */
export interface SidecarCall {
  /** The tool touches the screen (`screen` of the manifest, true by default): refused while a person drives it. */
  screen?: boolean;
  timeoutMs: number;
  signal: AbortSignal;
  run?: CallRun;
  ctx?: CallCtxWire;
  effects?: CallEffects;
  onNotice?: (notice: PluginNotice) => void;
  /** The agent's session that calls (a workspace's sidecar serves several); the sidecar's own when absent. */
  session?: string;
  /** That session serves a run (each of its calls is made on a step); the sidecar's own `inRun` when absent. */
  inRun?: boolean;
}

/** What a connection calls: a session's own sidecar, or a workspace's through its host. */
export interface SidecarLike {
  call(tool: string, args: Record<string, unknown>, c: SidecarCall): Promise<unknown>;
  endStep(runId: string, slug: string, attempt: number): Promise<void>;
  /** The session this process serves stops: its own sidecar stops; a workspace's is told the session left. */
  stop(): Promise<void>;
}

/** The step a sidecar serves: a run's step at one attempt. */
const stepKey = (run: CallRun | undefined): string | undefined =>
  run?.step === undefined ? undefined : `${run.id}\u0000${run.step}\u0000${run.attempt}`;

/** The step a session works in the sidecar now, with the context its hooks are given. */
interface SessionStep {
  key: string;
  run: CallRun;
  ctx?: CallCtxWire;
  /** The process `onStepStart` ran in; another (or none) begins it again. */
  begun?: PluginProcess;
}

export class Sidecar implements SidecarLike {
  private proc: PluginProcess | undefined;
  private starting: Promise<PluginProcess> | undefined;
  /** The step each session works now. One session for a session's own sidecar; several for a workspace's. */
  private readonly steps = new Map<string, SessionStep>();
  /** Starts since the last call that worked: the first and one more. */
  private starts = 0;
  /** Step changes and starts one at a time. */
  private lock: Promise<unknown> = Promise.resolve();
  /** Tool calls going now, by the step they were made on: a step ends only once its calls are done. */
  private readonly going = new Map<string, number>();
  private readonly drained = new Map<string, (() => void)[]>();
  /** The sessions that called and have not left: a workspace's sidecar tells each one's end. */
  private readonly sessions = new Set<string>();
  private stopped = false;

  constructor(
    private readonly o: {
      plugin: string;
      session: SidecarSession;
      /** The process of the sidecar, given its egress proxy (`place.proxy`) when it has one. */
      make: (proxy: { http: string; https: string } | null) => PluginProcess;
      /** Starts the egress proxy of a process: its address, and its close when the process ends. */
      proxy?: () => Promise<{ place: { http: string; https: string }; close(): Promise<void> }>;
      onLog?: (line: string) => void;
      /** Its screen (the permission `screen`): told of each process, and of the person taking it. */
      screen?: Screen;
      /**
       * The sign-ins the person keeps for the project (absent in `none`: none are kept there): saved from the screen,
       * given to each step as it begins.
       */
      logins?: {
        save(domain: string, bytes: Uint8Array): Promise<void>;
        all(): Promise<Record<string, string>>;
      };
      /** A workspace's sidecar: several sessions call it, and a session that leaves is told to it. */
      shared?: boolean;
    },
  ) {
    const screen = o.screen;
    if (screen !== undefined) {
      screen.onTaken = (owner) => this.cancelScreenCalls(owner);
      const logins = o.logins;
      if (logins !== undefined) {
        screen.onLogin = async (domain) => {
          const proc = this.process;
          if (proc === undefined) throw new Error("the screen's process does not run");
          const answer = (await proc.call(
            "screen.login.save",
            { domain },
            { timeoutMs: SIDECAR_LIMITS.stop_s * 1000 },
          )) as { bytes?: unknown };
          if (typeof answer?.bytes !== "string") throw new Error("the sidecar gave no sign-in");
          const bytes = Buffer.from(answer.bytes, "base64");
          const problem = loginProblem(domain, bytes);
          if (problem !== undefined) throw new Error(problem);
          await logins.save(domain, bytes);
        };
      }
    }
  }

  /** The calls that touch the screen, going now, by their session: cancelled when a person takes its page. */
  private readonly onScreen = new Map<AbortController, string>();

  private cancelScreenCalls(owner?: string): void {
    // In a workspace's browser the person took one page: only its session's calls touch it (a free page: none's).
    if (this.o.shared === true && owner === undefined) return;
    for (const [c, session] of this.onScreen) {
      if (this.o.shared === true && session !== owner) continue;
      c.abort(new KodelError("SCREEN_HELD_BY_PERSON", "taken"));
    }
  }

  /** The process serving now, if any (tests). */
  get process(): PluginProcess | undefined {
    return this.proc?.alive === true ? this.proc : undefined;
  }

  /** The sessions that work in it now (a workspace's sidecar keeps running while one does). */
  get calling(): number {
    return this.sessions.size;
  }

  /** A tool of the sidecar: on its session's step, in its process. */
  async call(tool: string, args: Record<string, unknown>, c: SidecarCall): Promise<unknown> {
    if (this.stopped) throw this.unavailable("the agent's session stopped");
    const session = c.session ?? this.o.session.session;
    if ((c.inRun ?? this.o.session.inRun) && c.run?.step === undefined) {
      throw new KodelError(
        "SIDECAR_IN_OTHER_STEP",
        `the tools of plugin "${this.o.plugin}" run beside the agent and serve one step of a run at a time: call them while one step is being worked, not while several are`,
        undefined,
        { plugin: this.o.plugin, tool },
      );
    }
    this.sessions.add(session);
    const key = `${session}\u0000${stepKey(c.run) ?? ""}`;
    const screen = this.o.screen;
    const touches = c.screen !== false && screen !== undefined;
    if (touches) screen.assertAgentDrives(tool, session);
    // A call that touches the screen ends when a person takes it, and what it answers then never reaches the agent:
    // the action may have happened, and the page is theirs now. Counted from here: a take while the process starts
    // cancels it too.
    const taken = new AbortController();
    if (touches) this.onScreen.set(taken, session);
    let proc: PluginProcess;
    try {
      proc = await this.serialized(() => this.ready(c, session));
    } catch (e) {
      this.onScreen.delete(taken);
      throw e;
    }
    if (touches && (taken.signal.aborted || screen.heldFrom(session))) {
      this.onScreen.delete(taken);
      screen.assertAgentDrives(tool, session);
    }
    this.going.set(key, (this.going.get(key) ?? 0) + 1);
    // The plugin is told whose call it is: a workspace's sidecar gives each session pages of its own.
    const ctx: CallCtxWire = { ...(c.ctx ?? {}), agent_session: session };
    try {
      const answer = await proc.call(
        "tools.call",
        { name: tool, args },
        {
          ...c,
          ctx,
          agentSession: session,
          ...(touches ? { signal: AbortSignal.any([c.signal, taken.signal]) } : {}),
        },
      );
      if (taken.signal.aborted) screen?.assertAgentDrives(tool, session);
      // A session with no run has no next step to start it again in: a call that works gives it its starts back.
      if (c.run?.step === undefined) this.starts = 1;
      return answer;
    } catch (e) {
      if (taken.signal.aborted && screen !== undefined) screen.assertAgentDrives(tool, session);
      throw e;
    } finally {
      this.onScreen.delete(taken);
      const left = (this.going.get(key) ?? 1) - 1;
      if (left > 0) this.going.set(key, left);
      else {
        this.going.delete(key);
        for (const done of this.drained.get(key)?.splice(0) ?? []) done();
      }
    }
  }

  /**
   * The step is handed in: the session that works it in this sidecar finishes its calls and ends it (`onStepEnd`)
   * before the step's checks run. A call on it after that begins it again.
   */
  async endStep(runId: string, slug: string, attempt: number): Promise<void> {
    await this.serialized(async () => {
      if (this.stopped) return;
      for (const [session, step] of this.steps) {
        if (step.run.id !== runId || step.run.step !== slug || step.run.attempt !== attempt)
          continue;
        await this.drain(`${session}\u0000${step.key}`);
        const proc = this.process;
        if (proc !== undefined) await this.finishStep(proc, session);
        this.steps.delete(session);
      }
    });
  }

  /** A session of a workspace's sidecar left (its server stopped): its step ends, and the plugin is told. */
  async endSession(session: string): Promise<void> {
    await this.serialized(async () => {
      if (this.stopped || !this.sessions.delete(session)) return;
      const step = this.steps.get(session);
      if (step !== undefined) await this.drain(`${session}\u0000${step.key}`);
      const proc = this.process;
      if (proc === undefined) {
        this.steps.delete(session);
        return;
      }
      await this.finishStep(proc, session);
      this.steps.delete(session);
      await proc
        .call("sidecar.session.end", { session }, { timeoutMs: SIDECAR_LIMITS.stop_s * 1000 })
        .catch((e) => this.log(`onSessionEnd failed: ${messageOf(e)}`));
    });
  }

  /** Its process starts now (a person starts a workspace's browser from the window, before any agent calls it). */
  async warm(): Promise<void> {
    if (this.stopped) throw this.unavailable("it stopped");
    await this.serialized(async () => {
      if (this.process === undefined) await this.start();
    });
  }

  /** The calls of a step done, or `stop_s` passed: a call that outlives it fails when its step's state goes. */
  private async drain(key: string): Promise<void> {
    if ((this.going.get(key) ?? 0) === 0) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(done, SIDECAR_LIMITS.stop_s * 1000);
      const list = this.drained.get(key) ?? [];
      list.push(() => {
        clearTimeout(timer);
        done();
      });
      this.drained.set(key, list);
    });
  }

  /** It stops: every step it serves ends, then `onStop`; past `stop_s` each, its process group is killed. */
  async stop(): Promise<void> {
    if (this.stopped) return;
    this.stopped = true;
    await this.serialized(async () => {
      const proc = this.process;
      if (proc === undefined) return;
      for (const [session, step] of this.steps) {
        await this.drain(`${session}\u0000${step.key}`);
        await this.finishStep(proc, session);
      }
      this.steps.clear();
      await proc
        .call("sidecar.stop", {}, { timeoutMs: SIDECAR_LIMITS.stop_s * 1000 })
        .catch((e) => this.log(`onStop failed: ${messageOf(e)}`));
      await proc.stop(1_000);
    });
  }

  private serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.lock.then(fn, fn);
    this.lock = next.catch(() => undefined);
    return next;
  }

  /** The process, started if it must be, with the call's step begun in it for its session. */
  private async ready(c: SidecarCall, session: string): Promise<PluginProcess> {
    const key = stepKey(c.run);
    const current = this.steps.get(session);
    if (key !== current?.key) {
      if (current !== undefined) {
        await this.drain(`${session}\u0000${current.key}`);
        const old = this.process;
        if (old !== undefined) await this.finishStep(old, session);
      }
      // Another step: its process may be started again, once more.
      this.starts = 0;
      if (key === undefined) this.steps.delete(session);
      else
        this.steps.set(session, {
          key,
          run: c.run as CallRun,
          ...(c.ctx === undefined ? {} : { ctx: c.ctx }),
        });
    }
    let proc = this.process;
    if (proc === undefined) {
      if (this.starts >= 2) {
        throw this.unavailable(
          "its process ended twice in a row; it starts again with the next step",
        );
      }
      this.starts += 1;
      proc = await this.start();
    }
    const step = this.steps.get(session);
    if (step !== undefined && step.begun !== proc) {
      try {
        // The sign-ins the person kept for the project: given only here, as the step begins.
        const logins = (await this.o.logins?.all().catch(() => ({}))) ?? {};
        await proc.call(
          "sidecar.step.start",
          { step: { slug: step.run.step, attempt: step.run.attempt }, logins, session },
          {
            timeoutMs: SIDECAR_LIMITS.step_start_s * 1000,
            run: step.run,
            agentSession: session,
            ctx: { ...(step.ctx ?? {}), agent_session: session },
            ...(c.onNotice === undefined ? {} : { onNotice: c.onNotice }),
          },
        );
      } catch (e) {
        throw this.unavailable(`its onStepStart failed: ${messageOf(e)}`);
      }
      step.begun = proc;
    }
    return proc;
  }

  private async start(): Promise<PluginProcess> {
    this.starting ??= (async () => {
      const proxy = await this.o.proxy?.().catch((e: unknown) => {
        throw this.unavailable(`its egress proxy did not start: ${messageOf(e)}`);
      });
      const proc = this.o.make(proxy?.place ?? null);
      // The proxy goes with its process, whichever way it ends.
      void proc.exited.then(() => proxy?.close().catch(() => undefined));
      try {
        await proc.start();
      } catch (e) {
        await proxy?.close().catch(() => undefined);
        throw this.unavailable(`its process did not start: ${messageOf(e)}`);
      }
      this.proc = proc;
      // A step begun in a process that went is begun again in the new one.
      for (const step of this.steps.values()) step.begun = undefined;
      this.o.screen?.attach({ notify: (method, params) => proc.screenNotify(method, params) });
      return proc;
    })().finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  /** `onStepEnd` of a session's step, in the process that began it; a failure is logged, never the next call's. */
  private async finishStep(proc: PluginProcess, session: string): Promise<void> {
    const step = this.steps.get(session);
    if (step === undefined || step.begun !== proc) return;
    step.begun = undefined;
    try {
      await proc.call(
        "sidecar.step.end",
        { step: { slug: step.run.step, attempt: step.run.attempt }, session },
        {
          timeoutMs: SIDECAR_LIMITS.stop_s * 1000,
          run: step.run,
          agentSession: session,
          ctx: { ...(step.ctx ?? {}), agent_session: session },
        },
      );
    } catch (e) {
      this.log(`onStepEnd of ${step.run.step ?? "the step"} failed: ${messageOf(e)}`);
    }
  }

  private unavailable(why: string): KodelError {
    return new KodelError(
      "CONNECTOR_UNAVAILABLE",
      `connector "${this.o.plugin}": its sidecar ${why}`,
      undefined,
      { plugin: this.o.plugin },
    );
  }

  private log(line: string): void {
    this.o.onLog?.(`sidecar: ${line}`);
  }
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

/**
 * Why a sign-in the sidecar gave is not one of `domain`, or `undefined`: a state of Playwright's shape, with cookies
 * the page of that domain sends and storage of its own origins only. kodel keeps nothing of another domain.
 */
export function loginProblem(domain: string, bytes: Uint8Array): string | undefined {
  let state: { cookies?: unknown; origins?: unknown };
  try {
    state = JSON.parse(Buffer.from(bytes).toString("utf8")) as typeof state;
  } catch {
    return "the sign-in is not JSON";
  }
  const of = (host: string) => host === domain || host.endsWith(`.${domain}`);
  const sent = (d: string) => of(d) || domain.endsWith(`.${d}`);
  if (!Array.isArray(state.cookies) || !Array.isArray(state.origins)) {
    return "the sign-in is not a state of cookies and origins";
  }
  for (const c of state.cookies as { domain?: unknown }[]) {
    if (typeof c?.domain !== "string" || !sent(c.domain.replace(/^\./, "").toLowerCase())) {
      return `the sign-in holds a cookie of another domain than ${domain}`;
    }
  }
  for (const o of state.origins as { origin?: unknown }[]) {
    let host: string;
    try {
      host = new URL(String(o?.origin)).hostname.toLowerCase();
    } catch {
      return "the sign-in holds an origin that is not an address";
    }
    if (!of(host)) return `the sign-in holds the storage of another domain than ${domain}`;
  }
  return undefined;
}

/**
 * The sidecars of this process, by plugin, project and session (`family`) and what they were started with (`key`): a
 * connection that is closed and opened again (a connector that went away) finds its session's sidecar, never a second
 * one; one started with other options (the person changed them) stops the one before, so a session has one browser.
 */
const sidecars = new Map<string, { key: string; sidecar: SidecarLike }>();
let stopping: Promise<void> | undefined;
let ended = false;

export async function sidecarOf(
  family: string,
  key: string,
  make: () => SidecarLike,
): Promise<SidecarLike> {
  if (ended || stopping !== undefined) {
    throw new KodelError(
      "CONNECTOR_UNAVAILABLE",
      "the agent's session is stopping: no sidecar starts now",
    );
  }
  const found = sidecars.get(family);
  if (found?.key === key) return found.sidecar;
  if (found !== undefined) await found.sidecar.stop().catch(() => undefined);
  const sidecar = make();
  sidecars.set(family, { key, sidecar });
  return sidecar;
}

/** A step is handed in: every sidecar of this process that serves it ends it, before the step's checks run. */
export async function endSidecarSteps(step: {
  run_id: string;
  node_slug: string;
  attempt: number;
}): Promise<void> {
  await Promise.all(
    [...sidecars.values()].map((s) =>
      s.sidecar.endStep(step.run_id, step.node_slug, step.attempt).catch(() => undefined),
    ),
  );
}

/**
 * Stops every sidecar of this process: the worker's server ends with its session. Asked again while it goes, it waits
 * for the same stop. `final`: the process ends after it, and no sidecar starts again.
 */
export function stopSidecars(o: { final?: boolean } = {}): Promise<void> {
  if (o.final === true) ended = true;
  stopping ??= (async () => {
    const all = [...sidecars.values()].map((s) => s.sidecar);
    sidecars.clear();
    await Promise.all(all.map((s) => s.stop().catch(() => undefined)));
  })().finally(() => {
    stopping = undefined;
  });
  return stopping;
}
