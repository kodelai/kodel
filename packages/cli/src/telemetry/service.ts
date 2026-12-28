/**
 * The usage data of a machine (`docs/telemetry.md`): the person's answer and the random id, what goes out and what is
 * deleted. Nothing is made and nothing leaves before the person agreed, and no failure here reaches what they do.
 */
import {
  type BatchCheck,
  CONSENT_VERSION,
  channelOf,
  checkBatch,
  cleanEvent,
  type EventName,
  isBlockedZone,
  isUuid,
  releaseVersion,
  type SendResult,
  type UsageBatch,
  type UsageBlock,
  type UsageContext,
  type UsageEvent,
  type UsageView,
  usageOn,
} from "@kodel-ai/node-client/telemetry";
import { KodelError, type TelemetryState } from "@kodel-ai/pipeline-core";
import type { Collector } from "./collect";
import type { Sender } from "./sender";
import { changeTelemetryState, readTelemetryState } from "./state-file";
import { DAY_MS, dayOf, daySummary, firstRun } from "./summary";

/** How late a summary may be: the receiver takes nothing older. */
const LATE_DAYS = 6;
const TICK_MS = 60_000;
const RETRY_MS = 10 * 60_000;

export interface TelemetryDeps {
  base: string;
  env: Record<string, string | undefined>;
  /** The program: its version, and whether it is a published release (`build-info.ts`). */
  version: string;
  release: boolean;
  /** A receiver of this machine is named (`localReceiver`): a build that is no release sends there. */
  local: boolean;
  zone?: string;
  system: { platform: string; arch: string; release: string };
  now(): number;
  /** 122 random bits as a UUID. */
  uuid(): string;
  /** A UUID made of a text, the same each time. */
  uuidOf(text: string): string;
  sender: Sender;
  /** Only the node's: what the summaries are counted from. */
  collect?: Collector;
}

/** How long "nothing is collected here" holds before it is asked again: a day abroad or a VPN ends it. */
const REGION_MS = 86_400_000;

const isOff = (value: string | undefined) => ["0", "false", "off", "no"].includes(value ?? "");
const isSet = (value: string | undefined) => value !== undefined && value !== "" && !isOff(value);

/** Whether the machine says that nothing may be collected. */
export const blockedByEnv = (env: Record<string, string | undefined>): boolean =>
  isSet(env.DO_NOT_TRACK) || isOff(env.KODEL_TELEMETRY) || isSet(env.CI);

const SYSTEMS: Readonly<Record<string, UsageContext["os"]>> = {
  darwin: "macos",
  linux: "linux",
  win32: "windows",
};

export class TelemetryService {
  private timer: ReturnType<typeof setInterval> | undefined;
  private ticking: Promise<void> | undefined;
  private notBefore = 0;

  constructor(private readonly deps: TelemetryDeps) {}

  private context(): Omit<UsageContext, "client"> | undefined {
    const version = releaseVersion(this.deps.version);
    if (version === undefined || !(this.deps.release || this.deps.local)) return undefined;
    const { platform, arch, release } = this.deps.system;
    // Major and minor alone: the full number of a kernel says too much about one machine.
    const system = /^\d{1,5}(\.\d{1,5})?/.exec(release)?.[0];
    return {
      app_version: version,
      channel: channelOf(version),
      os: SYSTEMS[platform] ?? "other",
      ...(system === undefined ? {} : { os_version: system }),
      arch: arch === "arm64" || arch === "x64" ? arch : "other",
    };
  }

  private blocked(state: TelemetryState): UsageBlock | undefined {
    if (blockedByEnv(this.deps.env)) return "env";
    if (isBlockedZone(this.deps.zone) || this.deps.now() < (state.region_until ?? 0))
      return "region";
    return this.context() === undefined ? "build" : undefined;
  }

  private viewOf(state: TelemetryState): UsageView {
    const blocked = this.blocked(state);
    const context = this.context();
    // A text that changed since is asked again; until then nothing goes.
    const asked = state.consent === "on" && (state.consent_v ?? 0) < CONSENT_VERSION;
    const last = state.last === undefined ? undefined : cleanEvent(state.last.event);
    return {
      consent: state.consent === undefined || asked ? "undecided" : state.consent,
      consent_v: CONSENT_VERSION,
      ...(blocked === undefined ? {} : { blocked }),
      ...(state.install_id === undefined ? {} : { install_id: state.install_id }),
      ...(state.decided === undefined ? {} : { decided: state.decided }),
      ...(last === undefined || state.last === undefined
        ? {}
        : { last: { at: state.last.at, event: last } }),
      ...(state.deletes.length === 0 ? {} : { deleting: true as const }),
      ...(context === undefined ? {} : { context }),
    };
  }

  async status(): Promise<UsageView> {
    return this.viewOf(await readTelemetryState(this.deps.base));
  }

  /** The person's answer. Off forgets the id and asks the receiver to delete what is under it. */
  async decide(on: boolean, by: string): Promise<UsageView> {
    const blocked = this.blocked(await readTelemetryState(this.deps.base));
    if (on && blocked !== undefined) {
      const why = {
        env: "DO_NOT_TRACK, KODEL_TELEMETRY or CI is set for this kodel",
        region: "usage data is not collected in this region",
        build: "this kodel is a local build, not a release",
      }[blocked];
      throw new KodelError("SETTINGS_INVALID", `usage data cannot be turned on: ${why}`);
    }
    const at = this.deps.now();
    // Asked before the answer is kept: a run in flight when the person agrees is not their first.
    const had = on ? ((await this.deps.collect?.hasRuns().catch(() => true)) ?? true) : true;
    const state = await changeTelemetryState(this.deps.base, (old) => {
      const decided = { at, by: by.slice(0, 200) };
      if (on) {
        if (old.consent === "on" && old.install_id !== undefined) {
          return old.consent_v === CONSENT_VERSION
            ? undefined
            : { ...old, consent_v: CONSENT_VERSION, decided };
        }
        return {
          ...machineOf(old),
          consent: "on",
          consent_v: CONSENT_VERSION,
          decided,
          since: at,
          install_id: this.deps.uuid(),
          deletes: old.deletes,
          first_run: had ? "done" : "waiting",
        };
      }
      return {
        ...machineOf(old),
        consent: "off",
        consent_v: CONSENT_VERSION,
        decided,
        deletes: withDelete(old.deletes, old.install_id, at),
      };
    });
    if (!on) void this.deletePending();
    return this.viewOf(state);
  }

  /** Passes a batch of a browser on, under the browser's own id; only while the node itself shares. */
  async relay(value: unknown): Promise<SendResult> {
    const view = await this.status();
    if (!usageOn(view)) return "stop";
    const checked = checkBatch(value);
    return checked.ok ? this.pass(checked, view) : "drop";
  }

  /** Sends events of the desktop app under the id of this machine. */
  async sendOwn(batchId: string, events: unknown): Promise<SendResult> {
    const view = await this.status();
    if (!usageOn(view) || view.install_id === undefined) return "stop";
    const { context } = view;
    const own = (Array.isArray(events) ? events : []).map((event: unknown) =>
      typeof event !== "object" || event === null
        ? event
        : {
            ...event,
            context: { ...(event as { context?: object }).context, ...context, client: "desktop" },
          },
    );
    const checked = checkBatch({
      v: 1,
      batch_id: batchId,
      sent_at: new Date(this.deps.now()).toISOString(),
      install_id: view.install_id,
      consent_v: view.consent_v,
      events: own,
    });
    return checked.ok ? this.pass(checked, view) : "drop";
  }

  /** Asks the receiver to delete everything under an id: a browser's that was turned off. */
  async forget(installId: unknown): Promise<boolean> {
    if (!isUuid(installId)) return false;
    const at = this.deps.now();
    await changeTelemetryState(this.deps.base, (old) => ({
      ...old,
      deletes: withDelete(old.deletes, installId, at),
    }));
    void this.deletePending();
    return true;
  }

  /** The node's own work: the first run, the summaries of the days that ended, deletions not confirmed yet. */
  tick(): Promise<void> {
    this.ticking ??= this.work()
      .catch(() => undefined)
      .finally(() => {
        this.ticking = undefined;
      });
    return this.ticking;
  }

  start(): () => void {
    void this.tick();
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref();
    return () => clearInterval(this.timer);
  }

  async deletePending(): Promise<void> {
    try {
      const { deletes } = await readTelemetryState(this.deps.base);
      for (const { install_id } of deletes) {
        if (!(await this.deps.sender.forget(install_id))) continue;
        await changeTelemetryState(this.deps.base, (old) => ({
          ...old,
          deletes: old.deletes.filter((d) => d.install_id !== install_id),
        }));
      }
    } catch {
      // Asked again at the next tick.
    }
  }

  private async pass(
    checked: Extract<BatchCheck, { ok: true }>,
    view: UsageView,
  ): Promise<SendResult> {
    if (checked.batch.events.length === 0) return "ok";
    // The window may be older than the node: the release is what the node knows of itself.
    const { app_version, channel } = view.context ?? {};
    const events =
      app_version === undefined || channel === undefined
        ? checked.batch.events
        : checked.batch.events.map((e) => ({
            ...e,
            context: { ...e.context, app_version, channel },
          }));
    return this.out({ ...checked.batch, events });
  }

  private async out(batch: UsageBatch): Promise<SendResult> {
    const result = await this.deps.sender.send(batch);
    if (result !== "region") return result;
    // Kept in the file: the desktop's relay is a new process for each call, and the word runs out by itself.
    const region_until = this.deps.now() + REGION_MS;
    await changeTelemetryState(this.deps.base, (old) => ({ ...old, region_until }));
    return "stop";
  }

  private async work(): Promise<void> {
    const now = this.deps.now();
    if (now < this.notBefore) return;
    const state = await readTelemetryState(this.deps.base);
    if (state.deletes.length > 0) {
      await this.deletePending();
      if ((await readTelemetryState(this.deps.base)).deletes.length > 0)
        this.notBefore = now + RETRY_MS;
    }
    const { collect } = this.deps;
    const { since, install_id } = state;
    if (collect === undefined || since === undefined || install_id === undefined) return;
    if (!usageOn(this.viewOf(state))) return;

    // The answer may be taken back while a call is on its way: it is read again before each.
    const shares = async () => {
      const now = await readTelemetryState(this.deps.base);
      return now.install_id === install_id && usageOn(this.viewOf(now));
    };
    const report = async (
      name: "first_run_finished" | "daily_summary",
      props: Record<string, unknown>,
      key: string,
      done: Partial<TelemetryState>,
    ): Promise<boolean> => {
      if (!(await shares())) return false;
      const sent = await this.own(install_id, name, props, key);
      if (sent === "retry") this.notBefore = now + RETRY_MS;
      if (sent === "retry" || sent === "stop") return false;
      await this.keep(install_id, done);
      return true;
    };

    if (state.first_run === "waiting") {
      const props = firstRun(await collect.runs(since, since));
      if (props !== undefined) {
        const done = await report("first_run_finished", props, "first", { first_run: "done" });
        if (!done) return;
      }
    }

    const today = Date.parse(dayOf(now));
    let day = Math.max(
      Date.parse(dayOf(since)),
      state.summary_day === undefined ? 0 : Date.parse(state.summary_day) + DAY_MS,
      today - LATE_DAYS * DAY_MS,
    );
    for (; day < today; day += DAY_MS) {
      const name = dayOf(day);
      const props = daySummary(
        name,
        await collect.runs(since, day),
        await collect.node(since, day),
      );
      if (!(await report("daily_summary", props, name, { summary_day: name }))) return;
    }
  }

  /** Sends one event of the node; its id is made of the install and the key, so a repeat is the same event. */
  private async own(
    installId: string,
    name: EventName,
    props: Record<string, unknown>,
    key: string,
  ): Promise<SendResult> {
    const context = this.context();
    const at = this.deps.now();
    const event = cleanEvent({
      id: this.deps.uuidOf(`${installId} ${name} ${key}`),
      time: new Date(at).toISOString(),
      name,
      source: "node",
      context: { ...context, client: "node" },
      props,
    });
    if (event === undefined) return "drop";
    const result = await this.out({
      v: 1,
      batch_id: this.deps.uuid(),
      sent_at: new Date(at).toISOString(),
      install_id: installId,
      consent_v: CONSENT_VERSION,
      events: [event],
    });
    if (result === "ok") await this.keep(installId, { last: { at, event: { ...event } } });
    return result;
  }

  /** Keeps what was sent, unless the person turned it off meanwhile. */
  private async keep(installId: string, part: Partial<TelemetryState>): Promise<void> {
    await changeTelemetryState(this.deps.base, (old) =>
      old.install_id === installId ? { ...old, ...part } : undefined,
    );
  }
}

/** What is of the machine and not of the answer: it stays through a yes and a no. */
const machineOf = ({ v, region_until }: TelemetryState): Pick<TelemetryState, "v"> => ({
  v,
  ...(region_until === undefined ? {} : { region_until }),
});

const withDelete = (
  deletes: TelemetryState["deletes"],
  installId: string | undefined,
  at: number,
): TelemetryState["deletes"] =>
  installId === undefined || deletes.some((d) => d.install_id === installId)
    ? deletes
    : [...deletes, { install_id: installId, asked_at: at }].slice(-1000);

export type { UsageEvent };
