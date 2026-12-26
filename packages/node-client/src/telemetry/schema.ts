/**
 * The batch of usage data on the wire and its check (`docs/telemetry.md`, "Format"). The same check runs in the window,
 * at the node that passes a batch on and at the receiver: whatever is in no list does not get through any of them.
 */
import { EVENTS, type EventDef, type EventName, MAX_INT, type PropDef } from "./events";
import { ARCHS, CHANNELS, CLIENTS, type ReleaseChannel, SCREENS, SYSTEMS } from "./lists";

export const BATCH_VERSION = 1;
/** The text a person agreed to; a new purpose, kind of data or recipient raises it, and everybody is asked again. */
export const CONSENT_VERSION = 1;
export const MAX_BATCH_EVENTS = 100;
export const MAX_BATCH_BYTES = 256 * 1024;
export const MAX_EVENT_AGE_MS = 7 * 86_400_000;

export interface UsageContext {
  client: (typeof CLIENTS)[number];
  app_version: string;
  channel: ReleaseChannel;
  os: (typeof SYSTEMS)[number];
  os_version?: string;
  arch?: (typeof ARCHS)[number];
  /** The language alone (`ru`), without a region. */
  locale?: string;
}

export interface UsageEvent {
  id: string;
  /** The place of the event in its session; an event of a node has no session. */
  seq?: number;
  time: string;
  name: EventName;
  source: "ui" | "node";
  session_id?: string;
  screen?: (typeof SCREENS)[number];
  context: UsageContext;
  props: Record<string, unknown>;
}

export interface UsageBatch {
  v: typeof BATCH_VERSION;
  batch_id: string;
  sent_at: string;
  install_id: string;
  consent_v: number;
  events: UsageEvent[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,5}(-(alpha|beta)\.\d{1,8})?$/;
const OS_VERSION = /^\d{1,5}(\.\d{1,5}){0,2}$/;
const LANGUAGE = /^[a-z]{2,3}$/;

export const isUuid = (value: unknown): value is string =>
  typeof value === "string" && UUID.test(value);
export const isTime = (value: unknown): value is string =>
  typeof value === "string" && TIME.test(value) && !Number.isNaN(Date.parse(value));
export const isDay = (value: unknown): value is string =>
  typeof value === "string" && DAY.test(value) && !Number.isNaN(Date.parse(value));

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** A release's version as usage data carries it, or `undefined` for a build that is no release. */
export function releaseVersion(version: string): string | undefined {
  const release = version.split("+")[0] ?? "";
  return VERSION.test(release) ? release : undefined;
}

/** The channel a release belongs to: its version says it. */
export const channelOf = (version: string): ReleaseChannel =>
  version.includes("-alpha.") ? "alpha" : version.includes("-beta.") ? "beta" : "stable";

const count = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0
    ? Math.min(Math.round(value), MAX_INT)
    : undefined;

const word = (def: { of: readonly string[] }, value: unknown): string | undefined =>
  typeof value === "string" && def.of.includes(value)
    ? value
    : def.of.includes("other") && typeof value === "string"
      ? "other"
      : undefined;

function propOf(def: PropDef, value: unknown): unknown {
  switch (def.type) {
    case "enum":
      return word(def, value);
    case "enums": {
      if (!Array.isArray(value)) return undefined;
      const words = value.map((v) => word(def, v)).filter((v): v is string => v !== undefined);
      return [...new Set(words)].slice(0, 40);
    }
    case "int":
      return count(value);
    case "bool":
      return typeof value === "boolean" ? value : undefined;
    case "day":
      return isDay(value) ? value : undefined;
    case "counts": {
      if (!isObject(value)) return undefined;
      const out: Record<string, number> = {};
      for (const [key, n] of Object.entries(value)) {
        const name = word(def, key);
        const number = count(n);
        if (name === undefined || number === undefined || number === 0) continue;
        out[name] = Math.min((out[name] ?? 0) + number, MAX_INT);
      }
      return out;
    }
  }
}

/** The properties of an event as they may be sent; `undefined` when one it must have is missing. */
export function cleanProps(name: EventName, props: unknown): Record<string, unknown> | undefined {
  const given = isObject(props) ? props : {};
  const def: EventDef = EVENTS[name];
  const out: Record<string, unknown> = {};
  for (const [key, prop] of Object.entries(def.props)) {
    const value = given[key] === undefined ? undefined : propOf(prop, given[key]);
    if (value !== undefined) out[key] = value;
    else if (prop.optional !== true) return undefined;
  }
  return out;
}

export function cleanContext(value: unknown): UsageContext | undefined {
  if (!isObject(value)) return undefined;
  const client = CLIENTS.find((c) => c === value.client);
  const channel = CHANNELS.find((c) => c === value.channel);
  const version =
    typeof value.app_version === "string" && VERSION.test(value.app_version)
      ? value.app_version
      : undefined;
  if (client === undefined || channel === undefined || version === undefined) return undefined;
  const out: UsageContext = {
    client,
    app_version: version,
    channel,
    os: SYSTEMS.find((s) => s === value.os) ?? "other",
  };
  if (typeof value.os_version === "string" && OS_VERSION.test(value.os_version))
    out.os_version = value.os_version;
  if (value.arch !== undefined) out.arch = ARCHS.find((a) => a === value.arch) ?? "other";
  if (typeof value.locale === "string" && LANGUAGE.test(value.locale)) out.locale = value.locale;
  return out;
}

/** An event as it may be sent, every field checked; `undefined` for one that is not of this format. */
export function cleanEvent(value: unknown): UsageEvent | undefined {
  if (!isObject(value)) return undefined;
  const { name } = value;
  if (typeof name !== "string" || !Object.hasOwn(EVENTS, name)) return undefined;
  const event = name as EventName;
  const { source } = EVENTS[event];
  if (!isUuid(value.id) || !isTime(value.time) || value.source !== source) return undefined;
  const context = cleanContext(value.context);
  const props = cleanProps(event, value.props);
  if (context === undefined || props === undefined) return undefined;
  if ((context.client === "node") !== (source === "node")) return undefined;
  const out: UsageEvent = { id: value.id, time: value.time, name: event, source, context, props };
  if (source === "node") return out;
  const seq = count(value.seq);
  const screen = SCREENS.find((s) => s === value.screen);
  if (!isUuid(value.session_id) || seq === undefined) return undefined;
  out.session_id = value.session_id;
  out.seq = seq;
  if (screen !== undefined) out.screen = screen;
  return out;
}

export type BatchCheck =
  | { ok: true; batch: UsageBatch; dropped: number }
  | { ok: false; problem: "not_a_batch" | "unsupported_version" | "too_many" };

/**
 * A batch as it may be passed on or stored: an event that is not of the format is left out, the rest stay. An event
 * sent before it happened, or more than 7 days after, is left out too (`sent_at` and `time` are of one clock).
 */
export function checkBatch(value: unknown): BatchCheck {
  if (!isObject(value)) return { ok: false, problem: "not_a_batch" };
  if (value.v !== BATCH_VERSION) return { ok: false, problem: "unsupported_version" };
  const { batch_id, sent_at, install_id, consent_v, events } = value;
  if (
    !isUuid(batch_id) ||
    !isTime(sent_at) ||
    !isUuid(install_id) ||
    typeof consent_v !== "number" ||
    !Number.isInteger(consent_v) ||
    consent_v < 1 ||
    consent_v > 1000 ||
    !Array.isArray(events)
  )
    return { ok: false, problem: "not_a_batch" };
  if (events.length > MAX_BATCH_EVENTS) return { ok: false, problem: "too_many" };
  const sent = Date.parse(sent_at);
  const kept: UsageEvent[] = [];
  for (const raw of events) {
    const event = cleanEvent(raw);
    if (event === undefined) continue;
    const age = sent - Date.parse(event.time);
    if (age < 0 || age > MAX_EVENT_AGE_MS) continue;
    kept.push(event);
  }
  return {
    ok: true,
    batch: { v: BATCH_VERSION, batch_id, sent_at, install_id, consent_v, events: kept },
    dropped: events.length - kept.length,
  };
}
