/**
 * What a window records and when it sends it (`docs/telemetry.md`): the session, the queue in memory, the retries. No
 * clock, network or storage of its own, they are given. Nothing is recorded before `start` and nothing after `stop`;
 * no failure here ever reaches the person or holds back what they do.
 */
import { type Action, actionOf } from "./actions";
import { CODES } from "./codes";
import type { EventName, PropsOf, UiEventName } from "./events";
import type { Choice, Dialog, ErrorPlace, Outcome, Screen, Section } from "./lists";
import { cleanEvent, type UsageContext, type UsageEvent } from "./schema";

export const QUEUE_LIMIT = 500;
export const FLUSH_MS = 30_000;
export const FLUSH_EVENTS = 50;
export const MAX_ATTEMPTS = 5;
export const SESSION_IDLE_MS = 30 * 60_000;
export const SESSION_MAX_MS = 24 * 3_600_000;
/** A screen begins to read at once; a first read later than this is not its loading but something done in it. */
const READY_START_MS = 1000;
/** Reads that follow each other closer than this are one loading of a screen. */
export const READY_SETTLE_MS = 150;
/** A screen that takes longer than this is not measured: it waits for something, not loads. */
export const READY_MAX_MS = 60_000;
/** The same error on the same screen is told once in this long: a screen asks again every few seconds. */
export const ERROR_AGAIN_MS = 10 * 60_000;

/** `ok`: taken. `retry`: later. `drop`: refused for good. `stop`: usage data is off now, nothing more goes. */
export type SendResult = "ok" | "retry" | "drop" | "stop";

export interface TrackerDeps {
  now(): number;
  /** 122 random bits as a UUID. */
  uuid(): string;
  /** Hands the events over; `leaving`: the window closes, there is no time for an answer. */
  send(batchId: string, events: UsageEvent[], leaving: boolean): Promise<SendResult>;
  /** Calls `fn` after `ms`; answers what cancels it. */
  later(ms: number, fn: () => void): () => void;
}

/** A call to the node that ended, as the client tells it. */
export interface CallEnd {
  method: string;
  path: string;
  ms: number;
  ok: boolean;
  code?: string;
  /** How many identical calls were folded into it while it was on its way. */
  repeats?: number;
  choice?: Choice;
  settings?: readonly string[];
}

/** A UUID of version 7: the time in front, so the events of a session sort as they were made. */
export function uuidV7(now: number, random: string): string {
  const time = Math.max(0, Math.floor(now)).toString(16).padStart(12, "0").slice(-12);
  return `${time.slice(0, 8)}-${time.slice(8)}-7${random.slice(15)}`;
}

interface Batch {
  id: string;
  events: UsageEvent[];
  attempts: number;
}

export class UsageTracker {
  private context: UsageContext | undefined;
  private queue: UsageEvent[] = [];
  private batch: Batch | undefined;
  private sending = false;
  private cancelTimer: (() => void) | undefined;
  private session: { id: string; startedAt: number; lastAt: number; seq: number } | undefined;
  private at: { screen: Screen; section?: Section } | undefined;
  private loading:
    | { since: number; reads: number; lastEnd: number; cancel?: () => void }
    | undefined;
  private readonly dialogs = new Map<number, { dialog: Dialog; done: boolean }>();
  private dialogSeq = 0;
  private writes = 0;
  private readonly errors = new Map<string, number>();
  /** The last events handed over, for "Show JSON" in the settings. */
  private shown: UsageEvent[] = [];
  /** Counts the starts, so an answer that comes after a stop changes nothing of the next one. */
  private life = 0;

  constructor(private readonly deps: TrackerDeps) {}

  get on(): boolean {
    return this.context !== undefined;
  }

  /** What was sent since the window opened, the newest last (at most a hundred). */
  sent(): readonly UsageEvent[] {
    return this.shown;
  }

  start(context: UsageContext): void {
    if (this.context !== undefined) {
      this.context = context;
      return;
    }
    this.context = context;
    this.life++;
    this.arm();
    const at = this.at;
    if (at !== undefined) this.track("screen_opened", sectionOf(at.section));
  }

  /** Stops at once and forgets everything that was not sent. */
  stop(): void {
    this.life++;
    this.context = undefined;
    this.queue = [];
    this.batch = undefined;
    this.sending = false;
    this.session = undefined;
    this.shown = [];
    this.errors.clear();
    this.cancelTimer?.();
    this.cancelTimer = undefined;
  }

  track<N extends UiEventName>(name: N, props: PropsOf<N>): void {
    this.record(name, props as Record<string, unknown>);
  }

  /** The place shown now; the same place again is not a new opening. */
  screen(screen: Screen, section?: Section): void {
    if (this.at?.screen === screen && this.at.section === section) return;
    this.at = section === undefined ? { screen } : { screen, section };
    this.loading?.cancel?.();
    this.loading = { since: this.deps.now(), reads: 0, lastEnd: 0 };
    this.track("screen_opened", sectionOf(section));
  }

  /** A panel beside the place: it opens and does not become the place. */
  panel(screen: Screen): void {
    this.record("screen_opened", {}, screen);
  }

  dialogOpened(dialog: Dialog): number {
    const id = ++this.dialogSeq;
    this.dialogs.set(id, { dialog, done: false });
    this.track("dialog_opened", { dialog });
    return id;
  }

  dialogClosed(id: number): void {
    const open = this.dialogs.get(id);
    if (open === undefined) return;
    this.dialogs.delete(id);
    // A dialog that closes with its call still on its way was finished, not left.
    const done = open.done || this.writes > 0;
    this.track("dialog_closed", { dialog: open.dialog, result: done ? "done" : "cancelled" });
  }

  runResult(outcome: Outcome, first: boolean): void {
    this.track("run_result_seen", { outcome, first });
  }

  errorShown(code: string, place: ErrorPlace): void {
    const key = `${place} ${code} ${this.at?.screen ?? ""}`;
    const now = this.deps.now();
    const last = this.errors.get(key);
    if (last !== undefined && now - last < ERROR_AGAIN_MS) return;
    if (this.on) this.errors.set(key, now);
    this.record("error_shown", { code: CODES.includes(code) ? code : "other", place });
  }

  callStarted(method: string): void {
    if (method !== "GET") {
      this.writes++;
      return;
    }
    const loading = this.loading;
    if (loading === undefined) return;
    if (loading.reads === 0 && loading.lastEnd === 0) {
      if (this.deps.now() - loading.since > READY_START_MS) {
        this.loading = undefined;
        return;
      }
    }
    loading.reads++;
    loading.cancel?.();
    delete loading.cancel;
  }

  callEnded(call: CallEnd): void {
    if (call.method === "GET") {
      this.readEnded(call);
      return;
    }
    this.writes = Math.max(0, this.writes - 1);
    const action = actionOf(call.method, call.path);
    if (action === undefined) return;
    this.action(action, call);
  }

  /** A write that did nothing yet: the node asks the person to confirm it. */
  callAsked(): void {
    this.writes = Math.max(0, this.writes - 1);
  }

  /** What was done outside the calls to the node: a command of the desktop app, a socket. */
  action(
    action: Action,
    call: Pick<CallEnd, "ok" | "ms" | "code" | "repeats" | "choice" | "settings">,
  ): void {
    if (call.ok) for (const open of this.dialogs.values()) open.done = true;
    const props = {
      action,
      ms: call.ms,
      ...(call.choice === undefined ? {} : { choice: call.choice }),
      ...(call.settings === undefined ? {} : { settings: call.settings }),
      ...(call.repeats === undefined || call.repeats === 0 ? {} : { repeats: call.repeats }),
    };
    if (call.ok) this.record("action_done", props);
    else this.record("action_failed", { ...props, code: call.code ?? "other" });
  }

  /** Sends what waits; at the window's close (`leaving`) without waiting for an answer. */
  async flush(leaving = false): Promise<void> {
    if (this.context === undefined) return;
    if (this.sending && !leaving) return;
    if (this.batch === undefined || (leaving && this.sending)) {
      const events = this.queue.splice(0, FLUSH_EVENTS);
      if (events.length === 0) return;
      const fresh: Batch = { id: this.deps.uuid(), events, attempts: 0 };
      if (leaving && this.sending) {
        void this.deps.send(fresh.id, events, true).catch(() => "drop");
        return;
      }
      this.batch = fresh;
    }
    const batch = this.batch;
    const { life } = this;
    this.sending = true;
    batch.attempts++;
    let result: SendResult;
    try {
      result = await this.deps.send(batch.id, batch.events, leaving);
    } catch {
      result = "retry";
    }
    if (life !== this.life) return;
    this.sending = false;
    if (result === "stop") {
      this.stop();
      return;
    }
    if (result === "retry" && batch.attempts < MAX_ATTEMPTS) {
      this.arm(FLUSH_MS * 2 ** (batch.attempts - 1));
      return;
    }
    this.batch = undefined;
    if (result === "ok") this.shown = [...this.shown, ...batch.events].slice(-100);
    if (this.queue.length >= FLUSH_EVENTS) void this.flush();
    else this.arm();
  }

  private readEnded(call: CallEnd): void {
    if (!call.ok) this.errorShown(call.code ?? "other", "screen");
    const loading = this.loading;
    if (loading === undefined || loading.reads === 0) return;
    loading.reads--;
    loading.lastEnd = this.deps.now();
    if (loading.reads > 0) return;
    // A screen reads in turns: it is ready when no read follows the last one.
    loading.cancel = this.deps.later(READY_SETTLE_MS, () => {
      if (this.loading !== loading) return;
      this.loading = undefined;
      const ms = loading.lastEnd - loading.since;
      if (ms <= READY_MAX_MS) this.track("screen_ready", { ms });
    });
  }

  private record(name: EventName, props: Record<string, unknown>, screen?: Screen): void {
    const { context } = this;
    if (context === undefined) return;
    const now = this.deps.now();
    const session = this.sessionAt(now);
    const event = cleanEvent({
      id: uuidV7(now, this.deps.uuid()),
      seq: session.seq,
      time: new Date(now).toISOString(),
      name,
      source: "ui",
      session_id: session.id,
      screen: screen ?? this.at?.screen,
      context,
      props,
    });
    if (event === undefined) return;
    session.seq++;
    this.queue.push(event);
    if (this.queue.length > QUEUE_LIMIT) this.queue.splice(0, this.queue.length - QUEUE_LIMIT);
    if (this.queue.length >= FLUSH_EVENTS && this.batch === undefined) void this.flush();
  }

  private sessionAt(now: number) {
    const old = this.session;
    if (
      old !== undefined &&
      now - old.lastAt <= SESSION_IDLE_MS &&
      now - old.startedAt <= SESSION_MAX_MS
    ) {
      old.lastAt = now;
      return old;
    }
    const fresh = { id: uuidV7(now, this.deps.uuid()), startedAt: now, lastAt: now, seq: 0 };
    this.session = fresh;
    return fresh;
  }

  private arm(ms = FLUSH_MS): void {
    this.cancelTimer?.();
    const { life } = this;
    this.cancelTimer = this.deps.later(ms, () => {
      if (life !== this.life) return;
      if (this.queue.length === 0 && this.batch === undefined) this.arm();
      else void this.flush();
    });
  }
}

const sectionOf = (section: Section | undefined): PropsOf<"screen_opened"> =>
  section === undefined ? {} : { section };
