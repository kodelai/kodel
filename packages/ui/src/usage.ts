/**
 * The usage data of this window (`docs/telemetry.md`): one for the page, as the theme is. It knows who agreed, records
 * only while they did, and hands the events to the node (a browser) or to the app's own `kodel` (the desktop). A page
 * that never calls `init` records and asks nothing.
 */
import { ApiError, type NodeClient } from "@kodel-ai/node-client";
import {
  type AppAction,
  CONSENT_VERSION,
  CONTROLS,
  CRASHES,
  known,
  type OnboardingChoice,
  type OnboardingStep,
  type Outcome,
  observeCalls,
  type SendResult,
  type UsageEvent,
  UsageTracker,
  type UsageView,
} from "@kodel-ai/node-client/telemetry";
import { useEffect, useState } from "preact/hooks";
import {
  type Ask,
  askOf,
  type BrowserChoice,
  type Dialog,
  NO_CHOICE,
  readChoice,
  recording,
  systemOf,
  type UsageState,
} from "./usage-model";

/** The first run does not wait longer than this for the app's own `kodel`. */
const HOST_WAIT_MS = 3_000;

export const USAGE_KEY = "kodel.usage";

/** What the desktop app does through its own `kodel`, node or no node. */
export interface UsageHost {
  status(): Promise<UsageView>;
  decide(on: boolean): Promise<UsageView>;
  send(batchId: string, events: UsageEvent[]): Promise<SendResult>;
}

export interface UsageNode {
  client: NodeClient;
  /** The open node is this computer's. */
  local: boolean;
  /** The node has no project yet. */
  first: boolean;
}

/** Random bits as a UUID, also on a page without https, where `randomUUID` is missing. */
function uuid(): string {
  if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = ((b[6] ?? 0) & 0x0f) | 0x40;
  b[8] = ((b[8] ?? 0) & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

class Usage {
  readonly tracker: UsageTracker;
  readonly observer: ReturnType<typeof observeCalls>;
  private host: UsageHost | undefined;
  private client: NodeClient | undefined;
  private state: UsageState | undefined;
  private first: boolean | undefined;
  private opened = false;
  private agreed = false;
  private waiting = false;
  private blocker: { code: string; engine?: string } | undefined;
  private shown: { run: string; outcome: Outcome } | undefined;
  private readonly results = new Set<string>();
  private readonly listeners = new Set<() => void>();

  constructor() {
    this.tracker = new UsageTracker({
      now: Date.now,
      uuid,
      send: (id, events, leaving) => this.send(id, events, leaving),
      later: (ms, fn) => {
        const t = setTimeout(fn, ms);
        return () => clearTimeout(t);
      },
    });
    this.observer = observeCalls(this.tracker);
  }

  /** Called once by an entry of a page: the web UI, or the desktop app with its `host`. */
  init(host?: UsageHost): void {
    this.host = host;
    this.state = {
      single: false,
      zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(host === undefined ? { browser: this.stored() } : {}),
    };
    document.addEventListener("click", (e) => this.clicked(e), true);
    window.addEventListener("error", (e) => this.crashed((e as ErrorEvent).error));
    window.addEventListener("unhandledrejection", (e) =>
      this.crashed((e as PromiseRejectionEvent).reason),
    );
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") void this.tracker.flush(true);
    });
    window.addEventListener("pagehide", () => void this.tracker.flush(true));
    // Another tab of this browser answered.
    window.addEventListener("storage", (e) => {
      if ((e as StorageEvent).key !== USAGE_KEY) return;
      this.set({ browser: this.stored() });
      // The node was likely answered for along with it.
      void this.refresh();
    });
    window.addEventListener("hashchange", () => {
      if (!this.agreed) return;
      this.agreed = false;
      this.tell();
    });
    if (host === undefined) {
      void this.refresh();
      return;
    }
    this.waiting = true;
    const settled = () => {
      if (!this.waiting) return;
      this.waiting = false;
      this.tell();
    };
    setTimeout(settled, HOST_WAIT_MS);
    void this.refresh().then(settled);
  }

  /** The app has not said yet whether to ask, so the first run waits a moment instead of changing under the hand. */
  get undecided(): boolean {
    return this.waiting;
  }

  /** The node the window shows now, once it answered. */
  open(node: UsageNode): void {
    if (this.state === undefined) return;
    this.first ??= node.first;
    if (this.client === node.client) {
      this.sync();
      return;
    }
    this.client = node.client;
    const { node: _was, ...rest } = this.state;
    this.state = { ...rest, single: this.host !== undefined && node.local };
    void this.refresh();
  }

  /** The desktop's first run: no node is set up. */
  firstRun(): void {
    this.first ??= true;
    this.sync();
  }

  /** The desktop opened on nodes set up before, whether or not one answers. */
  returned(): void {
    if (this.first !== undefined) return;
    this.first = false;
    this.sync();
  }

  get view(): UsageState | undefined {
    return this.state;
  }
  get ask(): Ask | undefined {
    return this.state === undefined ? undefined : askOf(this.state);
  }
  /** The person has just agreed: the card says so once, until another place opens. */
  get thanks(): boolean {
    return this.agreed;
  }

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async refresh(): Promise<void> {
    const { client } = this;
    const [node, machine] = await Promise.all([
      client?.usage().catch(() => undefined),
      this.host?.status().catch(() => undefined),
    ]);
    if (client !== this.client) return;
    this.set({
      ...(node === undefined ? {} : { node }),
      ...(machine === undefined ? {} : { machine }),
    });
    void this.deletePending();
  }

  /** The person's answer to the card, for whoever it asked. */
  async answer(on: boolean): Promise<void> {
    const { ask } = this;
    if (ask === undefined) return;
    if (ask.node) await this.decideNode(on);
    if (ask.app) await this.decideApp(on);
    this.agreed = on;
    if (on) this.step("consent");
    this.tell();
  }

  /** The answer of the node, through its settings: it keeps who gave it. */
  async decideNode(on: boolean): Promise<void> {
    if (this.client === undefined) return;
    const now = this.state?.node?.consent;
    await this.client.changeSettings({
      scope: "node",
      values: [
        {
          setting: "node.telemetry.runs",
          from: now === "on" ? true : now === "off" ? false : null,
          to: on,
        },
      ],
    });
    this.set({ node: await this.client.usage() });
  }

  /** The answer of this browser, or of this computer in the desktop app. */
  async decideApp(on: boolean): Promise<void> {
    if (this.state === undefined) return;
    if (this.host !== undefined) {
      const machine = await this.host.decide(on);
      this.set({ machine, ...(this.state.single ? { node: machine } : {}) });
      return;
    }
    const old = this.stored();
    if (on === (old.consent === "on") && old.consent_v === CONSENT_VERSION) return;
    this.store({
      v: 1,
      consent: on ? "on" : "off",
      consent_v: CONSENT_VERSION,
      decided_at: Date.now(),
      ...(on ? { install_id: old.install_id ?? uuid() } : {}),
      deletes: !on && old.install_id !== undefined ? [...old.deletes, old.install_id] : old.deletes,
    });
    void this.deletePending();
  }

  appOn(): boolean | null {
    const { state } = this;
    const consent = this.host === undefined ? state?.browser?.consent : state?.machine?.consent;
    return consent === "on" ? true : consent === "off" ? false : null;
  }

  step(step: OnboardingStep, choice?: OnboardingChoice): void {
    this.tracker.track("onboarding_step", choice === undefined ? { step } : { step, choice });
  }

  /** The run on the screen and how it ended; kept, as the record may start after the run was read. */
  runShown(run: string | undefined, outcome: Outcome | undefined): void {
    this.shown = run === undefined || outcome === undefined ? undefined : { run, outcome };
    this.runResult();
  }

  /** Why the board starts nothing, while it says so; kept like the run, and told after the place it is shown at. */
  boardBlocked(blocker: { code: string; engine?: string } | undefined): void {
    this.blocker = blocker;
    if (blocker !== undefined) setTimeout(() => this.tellBlocker(), 0);
  }

  private tellBlocker(): void {
    if (this.blocker !== undefined && this.tracker.on)
      this.tracker.errorShown(this.blocker.code, "board", this.blocker.engine);
  }

  private runResult(): void {
    if (this.shown === undefined || !this.tracker.on) return;
    const { run, outcome } = this.shown;
    if (this.results.has(run)) return;
    this.results.add(run);
    const kept = this.stored();
    this.tracker.runResult(outcome, kept.seen_result !== true);
    if (kept.seen_result !== true) this.write({ ...kept, seen_result: true });
  }

  /** What the desktop app does by a command of its own. */
  async app<T>(action: AppAction, doing: () => Promise<T>): Promise<T> {
    const since = Date.now();
    const ms = () => Math.max(0, Date.now() - since);
    try {
      const done = await doing();
      this.tracker.action(action, { ok: true, ms: ms() });
      return done;
    } catch (error) {
      const code = (error as { code?: unknown } | null)?.code;
      this.tracker.action(action, {
        ok: false,
        ms: ms(),
        code: typeof code === "string" ? code : "other",
      });
      throw error;
    }
  }

  private set(part: Partial<UsageState>): void {
    if (this.state === undefined) return;
    this.state = { ...this.state, ...part };
    this.sync();
    this.tell();
  }

  private tell(): void {
    for (const fn of this.listeners) fn();
  }

  /** Starts or stops the record by what is agreed now. */
  private sync(): void {
    const { state } = this;
    if (state === undefined) return;
    const known = (state.machine ?? state.node)?.context;
    if (!recording(state) || known === undefined) {
      if (this.tracker.on) this.tracker.stop();
      return;
    }
    const locale = /^[a-z]{2,3}/i.exec(navigator.language ?? "")?.[0]?.toLowerCase();
    this.tracker.start({
      ...(this.host === undefined
        ? {
            // The node's own release, which serves this page; its system is not this browser's.
            app_version: known.app_version,
            channel: known.channel,
            os: systemOf(navigator.userAgent),
            client: "web" as const,
          }
        : { ...known, client: "desktop" as const }),
      ...(locale === undefined ? {} : { locale }),
    });
    if (!this.opened && this.first !== undefined) {
      this.opened = true;
      this.tracker.track("app_opened", { first: this.first });
    }
    this.runResult();
    this.tellBlocker();
  }

  private async send(id: string, events: UsageEvent[], leaving: boolean): Promise<SendResult> {
    const result = await this.sendNow(id, events, leaving);
    if (result === "stop") void this.refresh();
    return result;
  }

  private async sendNow(id: string, events: UsageEvent[], leaving: boolean): Promise<SendResult> {
    if (this.host !== undefined) return this.host.send(id, events);
    const install_id = this.state?.browser?.install_id;
    if (install_id === undefined || this.client === undefined) return "stop";
    try {
      return await this.client.sendUsage(
        {
          v: 1,
          batch_id: id,
          sent_at: new Date().toISOString(),
          install_id,
          consent_v: CONSENT_VERSION,
          events,
        },
        leaving,
      );
    } catch (error) {
      if (!(error instanceof ApiError) || error.status === 429 || error.status >= 500)
        return "retry";
      return error.status === 400 || error.status === 413 ? "drop" : "stop";
    }
  }

  /** Hands the ids to be deleted to the node, which asks until the receiver confirms. */
  private async deletePending(): Promise<void> {
    const { client } = this;
    if (client === undefined || this.host !== undefined) return;
    for (const id of this.stored().deletes) {
      try {
        await client.forgetUsage(id);
      } catch {
        return;
      }
      const now = this.stored();
      this.store({ ...now, deletes: now.deletes.filter((d) => d !== id) });
    }
  }

  private stored(): BrowserChoice {
    try {
      return readChoice(localStorage.getItem(USAGE_KEY));
    } catch {
      return this.state?.browser ?? NO_CHOICE;
    }
  }

  private write(choice: BrowserChoice): void {
    try {
      localStorage.setItem(USAGE_KEY, JSON.stringify(choice));
    } catch {
      // Kept for this page only.
    }
  }

  private store(browser: BrowserChoice): void {
    this.write(browser);
    this.set({ browser });
  }

  private clicked(e: Event): void {
    if (!this.tracker.on || !(e.target instanceof Element)) return;
    const named = e.target.closest<HTMLElement>("[data-track]")?.dataset.track;
    const control =
      CONTROLS.find((c) => c === named) ??
      (e.target.closest('a[target="_blank"]') === null ? undefined : "external_link");
    if (control !== undefined) this.tracker.track("clicked", { control });
  }

  private crashed(error: unknown): void {
    if (!(error instanceof Error) && !(error instanceof DOMException)) return;
    // A refusal of the node or of the app that nobody caught is no crash of the window.
    if (error instanceof ApiError || error.name === "AbortError") return;
    this.tracker.track("ui_crashed", {
      code: known(CRASHES, error instanceof DOMException ? "DOMException" : error.name),
    });
  }
}

export const usage = new Usage();

/** Draws a component again when the usage data of the window changes. */
export function useUsage(): Usage {
  const [, again] = useState(0);
  useEffect(() => usage.subscribe(() => again((n) => n + 1)), []);
  return usage;
}

/** Counts a dialog or a wizard from its opening to its close; `undefined`: it only shows what was done. */
export function useDialog(dialog: Dialog | undefined): void {
  useEffect(() => {
    if (dialog === undefined) return;
    const id = usage.tracker.dialogOpened(dialog);
    return () => usage.tracker.dialogClosed(id);
  }, [dialog]);
}
