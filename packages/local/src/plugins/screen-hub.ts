/**
 * The screens of this worker's server (docs/plugins.md, "The screen"): one per plugin whose sidecar has the permission
 * `screen`, between its sidecar and the windows that watch it (through the session's holder and the node).
 *
 * - Frames are asked for only while someone watches (`cast`), at the size the largest viewer needs; a frame is
 *   acknowledged to the source once every full viewer showed it (or after `ack_ms`), so a slow link slows the source
 *   instead of filling a queue.
 * - The screen has one driver, the agent or a person (`lease`), kept here only, in the memory of the session. When the
 *   person takes it the sidecar is told first (it stops what records the screen), then the calls that touch the screen
 *   are cancelled and new ones refused (`SCREEN_HELD_BY_PERSON`); their answers never reach the agent. Without the
 *   person's input for `idle_s` the screen goes back to the agent.
 * - Nothing here is written down: frames and the person's input pass through and are gone. What the journal of calls
 *   keeps is who took the screen and when it went back, with the hosts that were open (no path, no query).
 * - Never tell the agent about watchers: nothing here reaches an answer of a tool, but the refusal while a person
 *   drives.
 */
import {
  castFor,
  KodelError,
  SCREEN_LIMITS,
  type ScreenCast,
  type ScreenDialog,
  type ScreenHolder,
  type ScreenIn,
  type ScreenOut,
  type ScreenPage,
  type ScreenProfile,
  screenDialogOf,
  screenHostOf,
  screenPagesOf,
} from "@kodel-ai/pipeline-core";

/** Where a screen's messages go: to every window that watches, or to one (`to`). */
export type ScreenSink = (plugin: string, msg: ScreenOut, to?: string) => void;

/** What the screen asks of its sidecar's process (notifications, nothing awaited). */
export interface ScreenSource {
  notify(method: string, params: unknown): void;
}

/** A line of the journal of calls: who took the screen and when it went back. */
export interface ScreenLeaseRecord {
  plugin: string;
  event: "taken" | "given" | "timed_out" | "left";
  hosts: string[];
}

interface Frame {
  seq: number;
  waiting: Set<string>;
  timer: ReturnType<typeof setTimeout>;
}

/** The whole screen, when the person holds it all (a session's screen, or a window that named no page). */
const ALL = "*";

export class Screen {
  private source: ScreenSource | undefined;
  private readonly viewers = new Map<string, ScreenProfile>();
  private cast: ScreenCast | null = null;
  private pages: ScreenPage[] = [];
  private active = "";
  private dialog: ScreenDialog | null = null;
  private busy: string | null = null;
  /**
   * The agents' requests for the person, by the session each came from (one, keyed `""`, on a session's own screen).
   * The window is shown the latest.
   */
  private readonly handoffs = new Map<string, string>();
  /**
   * What the person drives: page ids (a workspace's browser), or `ALL`; each with the session that worked the page
   * when they took it, which gets it back.
   */
  private readonly held = new Map<string, string | undefined>();
  /** The person opened a page while driving: the next new page shown is theirs. */
  private takeNew = false;
  private readonly frames = new Map<number, Frame>();
  /**
   * The last frame, in memory only, for a viewer that comes: a still page sends no new one. Dropped when the screen
   * goes and when nobody watches.
   */
  private last: Extract<ScreenOut, { t: "frame" }> | undefined;
  private idle: ReturnType<typeof setTimeout> | undefined;
  /** Hosts the pages had while the person drove: the journal keeps these, never a path. */
  private hosts = new Set<string>();
  /**
   * Called when the person takes the screen: the sidecar cancels its calls that touch it (of the page's session only,
   * in a workspace's browser).
   */
  onTaken: ((session?: string) => void) | undefined;
  /** Keeps the sign-in of a domain for the project (the sidecar's state of it); absent: none is kept here. */
  onLogin: ((domain: string) => Promise<void>) | undefined;

  constructor(
    readonly plugin: string,
    private readonly o: {
      sink: ScreenSink;
      record?: (r: ScreenLeaseRecord) => void;
      idleMs?: number;
      ackMs?: number;
      /** A workspace's browser: its sessions share it, and the person takes one page at a time. */
      shared?: boolean;
    },
  ) {}

  /** Whether the person drives any of it now. */
  get driver(): ScreenHolder {
    return this.held.size > 0 ? "person" : "agent";
  }

  /** Who drives the active page. */
  private activeHolder(): ScreenHolder {
    return this.held.has(ALL) || this.held.has(this.active) ? "person" : "agent";
  }

  /** The sidecar's process serving the screen now; `undefined`: it stopped (a new one gets the same viewers). */
  attach(source: ScreenSource | undefined): void {
    this.source = source;
    for (const f of this.frames.values()) clearTimeout(f.timer);
    this.frames.clear();
    this.last = undefined;
    if (source === undefined) {
      this.pages = [];
      this.active = "";
      this.dialog = null;
      this.busy = null;
      this.send({ t: "closed", reason: "the screen's process stopped" });
      return;
    }
    // A new process knows nothing yet: what it is asked for, and who drives.
    this.cast = null;
    this.recast();
    for (const page of this.held.keys()) {
      source.notify("screen.lease", { holder: "person", ...(page === ALL ? {} : { page }) });
    }
  }

  /** What the sidecar reported (a notification `host.screen.*`). */
  fromSource(method: string, params: Record<string, unknown>): void {
    switch (method) {
      case "host.screen.frame": {
        const seq = Number(params.seq);
        const jpeg = params.jpeg;
        const w = Number(params.w);
        const h = Number(params.h);
        if (!Number.isSafeInteger(seq) || typeof jpeg !== "string") return;
        if (this.cast === null) {
          // Nobody watches: the frame goes nowhere, and the source may send the next.
          this.source?.notify("screen.frame.ack", { seq });
          return;
        }
        const full = [...this.viewers].filter(([, p]) => p === "full").map(([id]) => id);
        this.last = { t: "frame", seq, w, h, jpeg };
        this.send(this.last);
        if (full.length === 0) {
          this.source?.notify("screen.frame.ack", { seq });
          return;
        }
        const timer = setTimeout(() => this.acked(seq), this.o.ackMs ?? SCREEN_LIMITS.ack_ms);
        this.frames.set(seq, { seq, waiting: new Set(full), timer });
        return;
      }
      case "host.screen.pages": {
        const before = new Set(this.pages.map((p) => p.id));
        this.pages = screenPagesOf(params.list);
        this.active = typeof params.active === "string" ? params.active.slice(0, 64) : "";
        const opened = this.pages.find((p) => p.id === this.active && !before.has(p.id));
        if (this.takeNew && opened !== undefined && opened.owner === undefined) {
          this.takeNew = false;
          this.held.set(opened.id, undefined);
          this.source?.notify("screen.lease", { holder: "person", page: opened.id });
        }
        // A page that went away is no longer held; one the person holds keeps the session it goes back to.
        for (const page of [...this.held.keys()]) {
          if (page !== ALL && !this.pages.some((p) => p.id === page)) this.release(page, "given");
        }
        if (this.held.size > 0) {
          for (const p of this.pages) {
            if (!this.held.has(ALL) && !this.held.has(p.id)) continue;
            const host = screenHostOf(p.url);
            if (host !== undefined) this.hosts.add(host);
          }
        }
        this.send({ t: "pages", list: this.shown(), active: this.active });
        this.send({ t: "lease", holder: this.activeHolder() });
        return;
      }
      case "host.screen.dialog": {
        this.dialog = screenDialogOf(params.dialog);
        this.send({ t: "dialog", dialog: this.dialog });
        return;
      }
      case "host.screen.busy": {
        const text = params.text;
        this.busy = typeof text === "string" ? text.slice(0, SCREEN_LIMITS.label) : null;
        this.send({ t: "busy", text: this.busy });
        return;
      }
    }
  }

  /** The pages as a window lists them: with the ones the person holds marked. */
  private shown(): ScreenPage[] {
    return this.pages.map((p) =>
      this.held.has(ALL) || this.held.has(p.id) ? { ...p, held: true as const } : p,
    );
  }

  /** A window's message (checked already), from the viewer `viewer`. */
  fromWindow(viewer: string, msg: ScreenIn): void {
    switch (msg.t) {
      case "watch": {
        if (msg.profile === "off") {
          this.viewers.delete(viewer);
          for (const f of [...this.frames.values()]) {
            if (f.waiting.delete(viewer) && f.waiting.size === 0) this.acked(f.seq);
          }
          // The person's last window went: the screen goes back to the agent rather than wait for the idle time. A
          // status line beside the session still counts: the browser's panel may be hidden or closed and opened again.
          if (this.held.size > 0 && this.viewers.size === 0) this.giveAll("left");
        } else {
          const first = !this.viewers.has(viewer);
          this.viewers.set(viewer, msg.profile);
          if (first) {
            this.send(this.state(), viewer);
            if (this.last !== undefined && msg.profile !== "status") this.send(this.last, viewer);
          }
        }
        this.recast();
        return;
      }
      case "ack": {
        const f = this.frames.get(msg.seq);
        if (f === undefined) return;
        f.waiting.delete(viewer);
        if (f.waiting.size === 0) this.acked(msg.seq);
        return;
      }
      case "input": {
        // In a workspace's browser any watcher may switch the page shown: the agents work in pages of their own, so
        // this moves nobody's page. Everything else reaches the screen only while the person drives the page shown.
        if (msg.e.kind === "page" && this.o.shared === true) {
          this.source?.notify("screen.input", msg.e);
          return;
        }
        // The window's size moves nothing of an agent's: the sidecar lays out only the person's pages at it.
        if (msg.e.kind === "size") {
          this.source?.notify("screen.input", msg.e);
          return;
        }
        // A workspace's browser: any watcher opens a page of its own (nobody's), and drives it; the agents' pages stay.
        if (msg.e.kind === "new_page" && this.o.shared === true) {
          this.takeNew = true;
          this.source?.notify("screen.input", msg.e);
          return;
        }
        if (this.activeHolder() !== "person") return;
        // A page the person opens while they drive is theirs to drive at once.
        if (msg.e.kind === "new_page" && this.o.shared === true) this.takeNew = true;
        this.touch();
        this.source?.notify("screen.input", msg.e);
        return;
      }
      case "dialog": {
        if (this.activeHolder() !== "person") return;
        this.touch();
        this.source?.notify("screen.dialog.answer", {
          id: msg.id,
          accept: msg.accept,
          ...(msg.text === undefined ? {} : { text: msg.text }),
        });
        return;
      }
      case "take":
        this.take(msg.page);
        return;
      case "login":
        void this.login(viewer);
        return;
      case "give":
        this.give(msg.page, msg.note);
        return;
    }
  }

  /** The windows that watch, with how. */
  watching(): [string, ScreenProfile][] {
    return [...this.viewers];
  }

  /** Whether a full viewer watches now: a watched host is opened only then (watch mode). */
  watched(): boolean {
    return [...this.viewers.values()].some((p) => p === "full");
  }

  /** Whether anything keeps a workspace's browser running: a watcher, the person driving it, a request waiting. */
  keeps(): { watched: boolean; held: boolean; asked: boolean } {
    return {
      watched: this.viewers.size > 0,
      held: this.held.size > 0,
      asked: this.handoffs.size > 0,
    };
  }

  /** The person keeps the sign-in of the active page's domain: only while they drive it, never the agent's. */
  private async login(viewer: string): Promise<void> {
    const page = this.pages.find((p) => p.id === this.active);
    const host = screenHostOf(page?.url)?.replace(/:\d+$/, "");
    const say = (msg: ScreenOut) => this.send(msg, viewer);
    if (this.activeHolder() !== "person") {
      say({ t: "login", domain: host ?? "", saved: false, reason: "take control first" });
      return;
    }
    if (host === undefined || this.onLogin === undefined) {
      say({ t: "login", domain: host ?? "", saved: false, reason: "no sign-in can be kept here" });
      return;
    }
    try {
      await this.onLogin(host);
      say({ t: "login", domain: host, saved: true });
    } catch (e) {
      say({
        t: "login",
        domain: host,
        saved: false,
        reason: e instanceof Error ? e.message : String(e),
      });
    }
  }

  /** The agent asked the person for the screen (`ctx.screen.handoff`), from its session in a workspace's browser. */
  requested(reason: string, session?: string): void {
    // Whose request it is matters only where sessions share the screen.
    const from = this.o.shared === true ? session : undefined;
    this.handoffs.delete(from ?? "");
    this.handoffs.set(from ?? "", reason.slice(0, SCREEN_LIMITS.message));
    this.tellHandoff();
  }

  /**
   * Refuses a call that touches the screen while the person drives it: in a workspace's browser, a call of a session
   * whose page they hold (another session's call goes on).
   */
  assertAgentDrives(tool: string, session?: string): void {
    if (!this.heldFrom(session)) return;
    throw new KodelError(
      "SCREEN_HELD_BY_PERSON",
      `a person is using ${this.o.shared === true ? "your page of" : "the screen of"} "${this.plugin}" now, so ${tool} is not run. End your turn, or go on with work that does not need the screen; you are told when it is given back.`,
      undefined,
      { plugin: this.plugin, tool },
    );
  }

  /** Whether the person holds what a call of `session` works on. */
  heldFrom(session?: string): boolean {
    if (this.held.has(ALL)) return true;
    if (this.o.shared !== true || session === undefined) return this.held.size > 0;
    return [...this.held.values()].some((owner) => owner === session);
  }

  /** Every viewer is gone and the screen goes back to the agent: the session's end. */
  close(): void {
    this.giveAll("left");
    if (this.idle !== undefined) clearTimeout(this.idle);
    for (const f of this.frames.values()) clearTimeout(f.timer);
    this.frames.clear();
    this.viewers.clear();
  }

  private take(page?: string): void {
    // A session's screen is one page to the person: they take all of it.
    const what = this.o.shared === true ? (page ?? this.active) : ALL;
    if (what === "" || this.held.has(what) || this.held.has(ALL)) return;
    const owner = what === ALL ? undefined : this.pages.find((p) => p.id === what)?.owner;
    const first = this.held.size === 0;
    this.held.set(what, owner);
    if (first) this.hosts = new Set();
    for (const p of this.pages) {
      if (what !== ALL && p.id !== what) continue;
      const host = screenHostOf(p.url);
      if (host !== undefined) this.hosts.add(host);
    }
    // The sidecar first: it stops what records the screen before the person's first key.
    this.source?.notify("screen.lease", {
      holder: "person",
      ...(what === ALL ? {} : { page: what }),
    });
    this.onTaken?.(owner);
    this.touch();
    this.send({ t: "pages", list: this.shown(), active: this.active });
    this.send({ t: "lease", holder: this.activeHolder(), idle_s: this.idleS() });
    if (first) this.o.record?.({ plugin: this.plugin, event: "taken", hosts: [...this.hosts] });
  }

  /** The person gives back a page (or, naming none, everything they hold), with a note. */
  private give(page: string | undefined, note?: string): void {
    if (this.held.size === 0) return;
    const what = page !== undefined && this.held.has(page) ? page : undefined;
    if (what === undefined) {
      this.giveAll("given", note);
      return;
    }
    this.release(what, "given", note);
  }

  private giveAll(event: "given" | "timed_out" | "left", note?: string): void {
    const all = [...this.held.keys()];
    for (const page of all) this.release(page, event, note);
  }

  /** One page (or the whole screen) back to its session. */
  private release(page: string, event: "given" | "timed_out" | "left", note?: string): void {
    if (!this.held.has(page)) return;
    const owner = this.held.get(page);
    this.held.delete(page);
    const at = page === ALL ? {} : { page };
    // A request of the session that gets its page back is over; another session's still waits.
    if (this.handoffs.delete(this.o.shared === true ? (owner ?? "") : "")) this.tellHandoff();
    this.source?.notify("screen.lease", { holder: "agent", ...at });
    this.source?.notify("screen.handback", {
      ...(note === undefined ? {} : { note }),
      ...at,
      ...(owner === undefined ? {} : { session: owner }),
    });
    this.send({ t: "pages", list: this.shown(), active: this.active });
    this.send({ t: "lease", holder: this.activeHolder() });
    if (this.held.size === 0) {
      if (this.idle !== undefined) clearTimeout(this.idle);
      this.idle = undefined;
      this.o.record?.({ plugin: this.plugin, event, hosts: [...this.hosts] });
      this.hosts.clear();
    }
  }

  /** The latest request that waits: shown to the windows. */
  private latestHandoff(): { reason: string; session?: string } | undefined {
    const last = [...this.handoffs].at(-1);
    if (last === undefined) return undefined;
    return { reason: last[1], ...(last[0] === "" ? {} : { session: last[0] }) };
  }

  private tellHandoff(): void {
    const latest = this.latestHandoff();
    this.send({
      t: "handoff",
      reason: latest?.reason ?? null,
      ...(latest?.session === undefined ? {} : { session: latest.session }),
    });
  }

  private idleS(): number {
    return Math.round((this.o.idleMs ?? SCREEN_LIMITS.idle_s * 1000) / 1000);
  }

  private touch(): void {
    if (this.idle !== undefined) clearTimeout(this.idle);
    this.idle = setTimeout(
      () => this.giveAll("timed_out"),
      this.o.idleMs ?? SCREEN_LIMITS.idle_s * 1000,
    );
    this.idle.unref?.();
  }

  private acked(seq: number): void {
    const f = this.frames.get(seq);
    if (f === undefined) return;
    clearTimeout(f.timer);
    this.frames.delete(seq);
    this.source?.notify("screen.frame.ack", { seq });
  }

  private recast(): void {
    const next = castFor([...this.viewers.values()]);
    if (next === null) this.last = undefined;
    if (JSON.stringify(next) === JSON.stringify(this.cast)) return;
    this.cast = next;
    this.source?.notify("screen.cast", next);
  }

  private state(): ScreenOut {
    return {
      t: "state",
      plugin: this.plugin,
      holder: this.activeHolder(),
      pages: this.shown(),
      active: this.active,
      dialog: this.dialog,
      busy: this.busy,
      handoff: this.latestHandoff()?.reason ?? null,
      ...(this.latestHandoff()?.session === undefined
        ? {}
        : { handoff_session: this.latestHandoff()?.session as string }),
      ...(this.o.shared === true ? { shared: true as const } : {}),
    };
  }

  private send(msg: ScreenOut, to?: string): void {
    try {
      this.o.sink(this.plugin, msg, to);
    } catch {
      // A window that went away is the holder's to forget.
    }
  }
}

/**
 * The screens of this process, by plugin. The worker's server sets the sink (to the session's holder) and the journal;
 * a server with neither keeps screens nobody sees.
 */
class ScreenHub {
  private readonly screens = new Map<string, Screen>();
  private sink: ScreenSink = () => {};
  private record: ((r: ScreenLeaseRecord) => void) | undefined;

  /** Where the screens' messages go (the session's holder). */
  connect(o: { sink: ScreenSink; record?: (r: ScreenLeaseRecord) => void }): void {
    this.sink = o.sink;
    if (o.record !== undefined) this.record = o.record;
  }

  /** Where who took a screen and when it went back is journaled (the journal of calls of the session's server). */
  journal(record: (r: ScreenLeaseRecord) => void): void {
    this.record = record;
  }

  /** The screen of a plugin in this session, made at its first use. */
  of(plugin: string): Screen {
    let screen = this.screens.get(plugin);
    if (screen === undefined) {
      screen = new Screen(plugin, {
        sink: (p, msg, to) => this.sink(p, msg, to),
        record: (r) => this.record?.(r),
      });
      this.screens.set(plugin, screen);
    }
    return screen;
  }

  /** A window's message to a plugin's screen; one with no screen yet gets one, so it is there when the sidecar is. */
  fromWindow(plugin: string, viewer: string, msg: ScreenIn): void {
    const relay = this.relays.get(plugin);
    if (relay !== undefined) {
      relay.fromWindow(viewer, msg);
      return;
    }
    this.of(plugin).fromWindow(viewer, msg);
  }

  private readonly relays = new Map<string, ScreenRelay>();

  /**
   * A workspace's screen (`sidecar.scope: "workspace"`): the session's windows watch it through its host. Each window is
   * a viewer of its own there; what the host shows it comes back to that window only.
   */
  relay(plugin: string, open: ScreenRelayOpen): void {
    if (this.relays.has(plugin)) return;
    const relay = new ScreenRelay(open, (msg, to) => this.sink(plugin, msg, to));
    this.relays.set(plugin, relay);
    // Windows that began to watch before this session's server knew the screen was the workspace's go to it now.
    const early = this.screens.get(plugin);
    if (early !== undefined) {
      this.screens.delete(plugin);
      for (const [viewer, profile] of early.watching())
        relay.fromWindow(viewer, { t: "watch", profile });
      early.close();
    }
  }

  /** The host of a workspace's screen started (or came back): the windows that watch link to it again. */
  relink(plugin: string): void {
    this.relays.get(plugin)?.relink();
  }

  close(): void {
    for (const s of this.screens.values()) s.close();
    for (const r of this.relays.values()) r.close();
  }
}

/** Opens one window's link to a workspace's screen; `undefined` while its host does not run. */
export type ScreenRelayOpen = (
  viewer: string,
  onMessage: (msg: ScreenOut) => void,
  onClose: () => void,
) => Promise<{ send(msg: ScreenIn): void; close(): void } | undefined>;

/** The windows of this session that watch a workspace's screen, each linked to its host. */
class ScreenRelay {
  private readonly links = new Map<
    string,
    Promise<{ send(msg: ScreenIn): void; close(): void } | undefined>
  >();
  /** How each window watches: told again to a host that starts after it. */
  private readonly watching = new Map<string, ScreenIn>();

  constructor(
    private readonly open: ScreenRelayOpen,
    private readonly sink: (msg: ScreenOut, to: string) => void,
  ) {}

  fromWindow(viewer: string, msg: ScreenIn): void {
    if (msg.t === "watch") {
      if (msg.profile === "off") {
        this.watching.delete(viewer);
        const link = this.links.get(viewer);
        this.links.delete(viewer);
        void link?.then((l) => {
          l?.send(msg);
          l?.close();
        });
        return;
      }
      this.watching.set(viewer, msg);
    }
    if (!this.watching.has(viewer)) return;
    void this.linkOf(viewer).then((l) => l?.send(msg));
  }

  /** Links the windows that have none (their host was not there): a linked window keeps its link, and its lease. */
  relink(): void {
    for (const [viewer, watch] of this.watching) {
      if (this.links.has(viewer)) continue;
      void this.linkOf(viewer).then((l) => l?.send(watch));
    }
  }

  close(): void {
    for (const link of this.links.values()) void link.then((l) => l?.close());
    this.links.clear();
    this.watching.clear();
  }

  private linkOf(viewer: string) {
    let link = this.links.get(viewer);
    if (link === undefined) {
      link = this.open(
        viewer,
        (msg) => this.sink(msg, viewer),
        () => {
          if (this.links.get(viewer) === link) this.links.delete(viewer);
        },
      ).catch(() => undefined);
      // No host yet: asked again with the next message, or when the host starts.
      void link.then((l) => {
        if (l === undefined && this.links.get(viewer) === link) this.links.delete(viewer);
      });
      this.links.set(viewer, link);
    }
    return link;
  }
}

/** The screens of this worker's server: one session, one hub. */
export const screenHub = new ScreenHub();
