/**
 * The web UI's chat with the agent of a run (TASK-FHXB, D-9): the stream of its latest session of `worker: sdk`, an
 * interrupt and a message. It acts on the session's holder through the session adapter, as `kodel agent` does, and
 * decides nothing: a message is text for the agent, never a decision about the run (principle 6).
 *
 * What leaves here was released by the holder (completed text redacted whole, streamed text cut only where no secret
 * can be split, native events only of the kinds the engine's adapter calls whole); every string is redacted once more
 * with the project's rules before it goes to the page.
 */
import type { AgentView } from "@kodel-ai/node-client";
import {
  type AttachStream,
  createFrameDecoder,
  encodeScreenIn,
  encodeSdkHello,
  FRAME,
  parseScreenOutFrame,
  type ScreenIn,
  type ScreenOut,
  type SdkCapabilities,
  type SessionAdapter,
  type SessionAttachment,
  SessionError,
  type SessionEvent,
  type SessionEventOf,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";
import { BUILD_TEXT } from "../build-info";
import type { WorkerStatus } from "../worker-launcher";

export type { AgentView } from "@kodel-ai/node-client";

/** The longest message a page may send the agent, in characters. */
export const AGENT_TEXT_LIMIT = 16_000;

/** Where a page's stream left off: `<session>:<seq>`. */
export interface AgentCursor {
  session: string;
  seq: number;
}

/** One stream of the agent's events; it ends when the holder closes it, or at once for a session that is over. */
export interface AgentStream {
  agent: AgentView;
  /** `session`: the session an event is of, when not `agent.id` (an earlier session of a continued conversation). */
  onEvent(listener: (event: SessionEvent, session?: string) => void): void;
  onEnd(listener: () => void): void;
  close(): void;
}

export type AgentAct = { ok: true } | { ok: false; reason: string };

export interface AgentLink {
  /** The launcher's reading of the records (`WorkerLauncher.statuses`): the latest record of a run. */
  statuses(runIds: readonly string[]): Promise<Map<string, WorkerStatus>>;
  adapter: Pick<SessionAdapter, "subscribe" | "interrupt" | "send" | "feed" | "sdkStream"> & {
    /** The feed's `session.started` event alone, read without the rest of the feed; `feed` is read without it. */
    started?(id: string): Promise<SessionEventOf<"session.started"> | undefined>;
  };
  /** The project's redaction (its own rules included). */
  redact: (text: string) => string;
}

/** `<session>:<seq>`, as the stream's `id:` lines carry it; anything else is no cursor. */
export function parseCursor(text: string | null | undefined): AgentCursor | undefined {
  if (text === null || text === undefined) return undefined;
  const at = text.lastIndexOf(":");
  if (at <= 0) return undefined;
  const session = text.slice(0, at);
  const seq = Number(text.slice(at + 1));
  if (!Number.isSafeInteger(seq) || seq < 0 || session.length > 200) return undefined;
  return { session, seq };
}

/** Every string of a value, redacted; keys and other values as they are. */
export function redactDeep(value: unknown, redact: (text: string) => string): unknown {
  if (typeof value === "string") return redact(value);
  if (Array.isArray(value)) return value.map((v) => redactDeep(v, redact));
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, redactDeep(v, redact)] as const),
    );
  }
  return value;
}

const capabilitiesOf = (events: readonly SessionEvent[]): SdkCapabilities | undefined => {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (e?.type === "session.started") return e.capabilities;
  }
  return undefined;
};

/** Whether an error of the adapter means only that the session does not run (any more). */
const notRunning = (error: unknown): boolean =>
  error instanceof SessionError &&
  (error.code === "NOT_RUNNING" || error.code === "NOT_FOUND" || error.code === "NOT_ATTACHABLE");

/**
 * The session an agent call is about, as the stream and the actions need it: the record and what a person reads of its
 * state. A run's agent is its latest `kw-` record; a session started by hand is its `kx-` record.
 */
export type AgentTarget = Pick<
  WorkerStatus,
  "id" | "name" | "state" | "label" | "engine" | "build"
>;

export interface WebAgent {
  agentSession(runId: string): Promise<AgentView | undefined>;
  agentEvents(
    runId: string,
    opts: { from?: AgentCursor; native: boolean },
  ): Promise<AgentStream | undefined>;
  agentInterrupt(runId: string): Promise<AgentAct>;
  agentSend(
    runId: string,
    text: string,
    opts?: { attachments?: SessionAttachment[] },
  ): Promise<AgentAct>;
  /** The screen of a plugin's sidecar in the agent's live session; nothing for a session that is not running. */
  agentScreen(key: string, plugin: string): Promise<ScreenLink | undefined>;
}

/**
 * One window's link to the screen of a plugin's sidecar: through the session's holder, which passes it to the worker's
 * server. What the window sends is checked there; what comes back is the screen's (a frame's JPEG as base64).
 */
export interface ScreenLink {
  send(msg: ScreenIn): void;
  onMessage(listener: (msg: ScreenOut) => void): void;
  /** Called once, when the session ends or the link is closed. */
  onEnd(listener: () => void): void;
  close(): void;
}

/** The chat with the agent of a run (`kw-<run>`): its latest record, found by the run's id. */
export function webAgent(link: AgentLink): WebAgent {
  return agentOver(link, async (runId) => {
    const found = (await link.statuses([runId])).get(runId);
    return found?.mode === "sdk" ? found : undefined;
  });
}

/**
 * The stream, the interrupt and the messages of an sdk session, over whatever finds the session a key names (a run's id,
 * or the `wid` of a session started by hand). `missing` is what an action says when the key names none.
 */
export function agentOver(
  link: Pick<AgentLink, "adapter" | "redact">,
  latest: (key: string) => Promise<AgentTarget | undefined>,
  missing: (key: string) => string = (key) =>
    `run ${key} has no agent driven over its engine's protocol`,
): WebAgent {
  /** What the feed kept; nothing for a feed that cannot be read (the page shows an empty chat). */
  const feedOf = async (id: string, from = 0): Promise<SessionEvent[]> => {
    if (link.adapter.feed === undefined) return [];
    try {
      return await link.adapter.feed(id, from);
    } catch {
      return [];
    }
  };

  /** What the session said it can do when it started, as `capabilitiesOf` finds it in the whole feed. */
  const startedCapabilities = async (id: string): Promise<SdkCapabilities | undefined> => {
    const started = link.adapter.started;
    if (started === undefined || link.adapter.feed === undefined) {
      return capabilitiesOf(await feedOf(id));
    }
    try {
      return (await started.call(link.adapter, id))?.capabilities;
    } catch {
      return undefined;
    }
  };

  const viewOf = (s: AgentTarget, capabilities: SdkCapabilities | undefined): AgentView => ({
    id: s.id,
    name: s.name,
    mode: "sdk",
    ...(s.engine === undefined ? {} : { engine: s.engine }),
    state: s.state,
    // A session that names none shows no control: what is not declared is off.
    capabilities: capabilities ?? sdkCapabilities(),
    // A live agent started by another kodel runs that one, kodel's tools included, until it is restarted (F35).
    ...(s.build !== undefined &&
    s.build !== BUILD_TEXT &&
    (s.state === "running" || s.state === "starting")
      ? { outdated: s.build }
      : {}),
  });

  const clean = (event: SessionEvent): SessionEvent =>
    redactDeep(event, link.redact) as SessionEvent;

  const act = async (runId: string, what: (id: string) => Promise<unknown>): Promise<AgentAct> => {
    const s = await latest(runId);
    if (s === undefined) return { ok: false, reason: missing(runId) };
    if (s.state !== "running") return { ok: false, reason: `${s.name} is ${s.label}` };
    try {
      await what(s.id);
      return { ok: true };
    } catch (error) {
      if (notRunning(error)) return { ok: false, reason: `${s.name} is not running` };
      throw error;
    }
  };

  return {
    async agentSession(runId) {
      const s = await latest(runId);
      if (s === undefined) return undefined;
      return viewOf(s, await startedCapabilities(s.id));
    },

    async agentEvents(runId, opts) {
      const s = await latest(runId);
      if (s === undefined) return undefined;
      // A cursor of another session (an older record, another run) starts the feed from its beginning.
      const from = opts.from?.session === s.id ? opts.from.seq : 0;
      const keep = (e: SessionEvent) => opts.native || e.type !== "native";
      if (s.state === "running" && link.adapter.subscribe !== undefined) {
        try {
          const sub = await link.adapter.subscribe(s.id, {
            from,
            ...(opts.native ? { native: true } : {}),
          });
          return {
            agent: viewOf(s, sub.welcome.capabilities),
            onEvent: (listener) => sub.onEvent((e) => keep(e) && listener(clean(e))),
            onEnd: (listener) => sub.onEnd(() => listener()),
            close: () => sub.close(),
          };
        } catch (error) {
          if (!notRunning(error)) throw error;
          // The holder is gone since the records were read: what its feed kept, as for a session that is over.
        }
      }
      const all = await feedOf(s.id);
      const events = all.filter((e) => e.seq > from);
      let closed = false;
      const listeners: ((event: SessionEvent) => void)[] = [];
      const enders: (() => void)[] = [];
      // Once the caller has taken its listeners: every kept event, then the end.
      setTimeout(() => {
        if (closed) return;
        for (const e of events) if (keep(e)) for (const l of listeners) l(clean(e));
        for (const end of enders) end();
      }, 0);
      return {
        agent: viewOf(s, capabilitiesOf(all)),
        onEvent: (listener) => void listeners.push(listener),
        onEnd: (listener) => void enders.push(listener),
        close() {
          closed = true;
        },
      };
    },

    async agentScreen(key, plugin) {
      const s = await latest(key);
      if (s === undefined || s.state !== "running" || link.adapter.sdkStream === undefined) {
        return undefined;
      }
      let stream: AttachStream;
      try {
        stream = await link.adapter.sdkStream(s.id);
      } catch (error) {
        if (notRunning(error)) return undefined;
        throw error;
      }
      return screenLinkOver(stream, plugin);
    },

    agentInterrupt: (runId) =>
      act(runId, async (id) => {
        if (link.adapter.interrupt === undefined) {
          throw new SessionError("NOT_RUNNING", "this build cannot interrupt the agent");
        }
        await link.adapter.interrupt(id);
      }),

    agentSend: (runId, text, opts) =>
      act(runId, async (id) => {
        if (link.adapter.send === undefined) {
          throw new SessionError("NOT_RUNNING", "this build cannot send to the agent");
        }
        await link.adapter.send(
          id,
          text,
          opts?.attachments === undefined ? undefined : { attachments: opts.attachments },
        );
      }),
  };
}

/**
 * A screen over the attach stream of an sdk session: a hello that asks for no feed, then the screen's frames both ways;
 * every other frame of the holder is passed over. The holder's bye ends it.
 */
export function screenLinkOver(stream: AttachStream, plugin: string): ScreenLink {
  const listeners: ((msg: ScreenOut) => void)[] = [];
  const enders: (() => void)[] = [];
  let ended = false;
  const end = () => {
    if (ended) return;
    ended = true;
    for (const fn of enders.splice(0)) fn();
  };
  const decoder = createFrameDecoder();
  stream.onData((data) => {
    const { frames, problem } = decoder.push(data);
    for (const frame of frames) {
      if (frame.type === FRAME.BYE) {
        end();
        stream.close();
        return;
      }
      if (frame.type !== FRAME.SCREEN_OUT) continue;
      const out = parseScreenOutFrame(frame.payload);
      if (out === undefined || out.plugin !== plugin) continue;
      for (const fn of listeners) fn(out.msg);
    }
    if (problem !== undefined) {
      end();
      stream.close();
    }
  });
  stream.onClose(() => end());
  // The feed is not this link's: it starts past every event the session can have.
  stream.write(encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }));
  return {
    send(msg) {
      if (ended) return;
      try {
        stream.write(encodeScreenIn(plugin, msg));
      } catch {
        end();
      }
    },
    onMessage: (fn) => void listeners.push(fn),
    onEnd: (fn) => {
      if (ended) fn();
      else enders.push(fn);
    },
    close() {
      if (ended) return;
      try {
        stream.write(encodeScreenIn(plugin, { t: "watch", profile: "off" }));
      } catch {
        // gone
      }
      end();
      stream.close();
    },
  };
}
