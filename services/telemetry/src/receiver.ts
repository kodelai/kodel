/**
 * The receiver's three calls (`docs/telemetry.md`, "The receiver"). It checks a batch by the same code a client does,
 * keeps no address and no country, and writes nothing about a request.
 */
import { checkBatch, isUuid, MAX_BATCH_BYTES } from "@kodel-ai/node-client/telemetry";
import type { EventStore, StoredEvent } from "./store";

const DAY_MS = 86_400_000;
/** A quarter below what the free plan of D1 writes in a day, so a deletion always has room. */
export const DAY_BUDGET = 20_000;
/** A client's clock within this of ours is believed. */
const CLOCK_SKEW_MS = 5 * 60_000;
/** Ids remembered as deleted in a day: an id costs nothing to make up, and each is a row. */
export const DELETE_BUDGET = 5_000;
/** This many events are one unit of a sender's limit. */
const EVENTS_PER_UNIT = 10;
export const KEEP_DELETED_MS = 30 * DAY_MS;
/** Countries where nothing is collected. */
const BLOCKED_COUNTRIES: ReadonlySet<string> = new Set(["RU"]);

export interface ReceiverDeps {
  store: EventStore;
  /** The address events go to, named by the config call. */
  endpoint: string;
  now(): number;
  /** Whether the sender's address may do this much more now. */
  allowed(kind: "events" | "delete", units: number): Promise<boolean>;
  /** Where the request comes from, looked at and not kept. */
  country?: string;
}

const answer = (status: number, body: Record<string, unknown>, headers?: Record<string, string>) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store", ...headers },
  });
const refuse = (status: number, code: string) => answer(status, { ok: false, code });

async function sha256(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The JSON of a request, read no further than the limit. */
async function bodyOf(request: Request): Promise<{ ok: true; body: unknown } | { ok: false }> {
  const reader = request.body?.getReader();
  if (reader === undefined) return { ok: true, body: undefined };
  const parts: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > MAX_BATCH_BYTES) {
      await reader.cancel();
      return { ok: false };
    }
    parts.push(value);
  }
  const all = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    all.set(part, at);
    at += part.byteLength;
  }
  try {
    return { ok: true, body: JSON.parse(new TextDecoder().decode(all)) };
  } catch {
    return { ok: true, body: undefined };
  }
}

export async function receive(request: Request, deps: ReceiverDeps): Promise<Response> {
  const { pathname } = new URL(request.url);
  const route = `${request.method} ${pathname}`;
  const blocked = deps.country !== undefined && BLOCKED_COUNTRIES.has(deps.country);
  if (route === "GET /v1/config") {
    return answer(200, { v: 1, enabled: !blocked, endpoint: deps.endpoint, ttl_s: 86_400 });
  }
  if (route !== "POST /v1/events" && route !== "POST /v1/delete") return refuse(404, "not_found");
  const kind = route === "POST /v1/delete" ? "delete" : "events";
  if (!(await deps.allowed(kind, 1))) return refuse(429, "too_many");
  const read = await bodyOf(request);
  if (!read.ok) return refuse(413, "too_large");
  const now = deps.now();

  if (route === "POST /v1/delete") {
    // The id is the right to delete: 122 random bits only the install has. The answer says nothing of what was there.
    const id = (read.body as { install_id?: unknown } | null | undefined)?.install_id;
    if (!isUuid(id)) return refuse(400, "bad_request");
    const at = new Date(now).toISOString();
    // Past the day's budget the events go all the same; the id is remembered when it is asked again.
    const remember = (await deps.store.deleted(at.slice(0, 10))) < DELETE_BUDGET;
    await deps.store.deleteInstall({
      install_id: id,
      install_hash: await sha256(id),
      at,
      remember,
    });
    return remember ? answer(200, { ok: true }) : refuse(503, "full");
  }

  if (blocked) return refuse(403, "region");
  const checked = checkBatch(read.body);
  if (!checked.ok) return refuse(400, checked.problem);
  const { batch } = checked;
  if (batch.events.length === 0) return answer(200, { ok: true });
  const more = Math.ceil(batch.events.length / EVENTS_PER_UNIT) - 1;
  if (more > 0 && !(await deps.allowed("events", more))) return refuse(429, "too_many");
  const received = new Date(now).toISOString();
  if ((await deps.store.taken(received.slice(0, 10))) >= DAY_BUDGET) return refuse(503, "full");
  const skew = now - Date.parse(batch.sent_at);
  const events = batch.events.map(
    (event): StoredEvent => ({
      ...event,
      time:
        Math.abs(skew) > CLOCK_SKEW_MS
          ? new Date(Date.parse(event.time) + skew).toISOString()
          : event.time,
      client_time: event.time,
    }),
  );
  await deps.store.insert({
    install_id: batch.install_id,
    install_hash: await sha256(batch.install_id),
    consent_v: batch.consent_v,
    received_at: received,
    events,
  });
  return answer(200, { ok: true });
}

/** The daily work: events are kept 12 months, hashes of deleted ids 30 days. */
export async function sweep(store: EventStore, now: number): Promise<{ bytes?: number }> {
  const year = new Date(now);
  year.setUTCFullYear(year.getUTCFullYear() - 1);
  return store.deleteBefore({
    events: year.toISOString(),
    deleted: new Date(now - KEEP_DELETED_MS).toISOString(),
  });
}
