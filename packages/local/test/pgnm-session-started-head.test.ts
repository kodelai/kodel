import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  eventLine,
  SESSION_EVENT_VERSION,
  type SessionEvent,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";
import { ensurePrivateDir } from "../src/session-paths";
import { PipesSessionAdapter } from "../src/session-pipes";
import { publishSession } from "../src/session-records";
import { FEED_FILE } from "../src/session-sdk";

let base: string;
let root: string;
let adapter: PipesSessionAdapter;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "kdpgnm-base-"));
  root = mkdtempSync(join(tmpdir(), "kdpgnm-root-"));
  adapter = new PipesSessionAdapter({
    base,
    root,
    holder: { exec: process.execPath, args: ["holder"] },
    intermediate: { exec: process.execPath, args: [] },
  });
  ensurePrivateDir(adapter.place.runDir);
  ensurePrivateDir(adapter.place.dir);
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
  rmSync(root, { recursive: true, force: true });
});

/** A session record written by hand, as a holder publishes it; nothing runs. */
const record = (id: string, name: string | undefined, mode: "sdk" | "pipes" = "sdk"): string => {
  const dir = join(adapter.place.dir, id);
  publishSession(dir, {
    v: 2,
    id,
    ...(name === undefined ? {} : { name }),
    mode,
    spec: { cwd: root, envNames: [], ...(name === undefined ? {} : { name }) },
    started: 1_000,
    root,
    epoch: 1,
  });
  return dir;
};

const uuid = (n: number): string => `0190a000-0000-7000-8000-${n.toString(16).padStart(12, "0")}`;
const head = (seq: number) => ({ v: SESSION_EVENT_VERSION, id: uuid(seq), seq, ts: seq });

const CAPS = sdkCapabilities({ interrupt: true, steer: true, setModel: true });

const startedLine = (seq: number): string =>
  eventLine({
    ...head(seq),
    type: "session.started",
    engine: "claude",
    nativeId: "native-1",
    permissions: "dontAsk",
    capabilities: CAPS,
  } as SessionEvent);

const personLine = (seq: number, text: string): string =>
  eventLine({ ...head(seq), type: "message.person", turn: 1, text } as SessionEvent);

describe("pgnm the agent of a run is read without reading every session and every event", () => {
  test("pgnm_started_finds_the_capabilities_at_the_head_of_a_large_feed_as_the_whole_feed_does", async () => {
    const id = "a_000000001_0001";
    const dir = record(id, "kw-r_0mxv1ifug_yedw");
    const filler = "x".repeat(4_000);
    let text = `${eventLine({ ...head(1), type: "turn.started", turn: 1, origin: "start" } as SessionEvent)}${startedLine(2)}`;
    for (let seq = 3; seq < 2_000; seq++) text += personLine(seq, filler);
    writeFileSync(join(dir, FEED_FILE), text);
    const whole = (await adapter.feed(id)).findLast((e) => e.type === "session.started");
    const found = await adapter.started(id);
    expect(found).toEqual(whole as typeof found);
    expect(found?.capabilities).toEqual(CAPS);
    // Nothing after the head is read: a line no build can decode at the end stops `feed`, not `started`.
    appendFileSync(join(dir, FEED_FILE), `${JSON.stringify({ ...head(9_999), v: 99 })}\n`);
    await expect(adapter.feed(id)).rejects.toMatchObject({ code: "NEWER_FORMAT" });
    expect((await adapter.started(id))?.capabilities).toEqual(CAPS);
  });

  test("pgnm_started_gives_nothing_without_the_line_and_refuses_what_feed_refuses", async () => {
    const id = "a_000000001_0002";
    const dir = record(id, "kw-r_0mxv1ifug_aaaa");
    // No feed yet.
    expect(await adapter.started(id)).toBeUndefined();
    // A feed a cap cut (the head is gone), and a torn last line that names the event: not read, as `decodeEvents`.
    writeFileSync(
      join(dir, FEED_FILE),
      `${personLine(5, "a")}${personLine(6, "b")}${startedLine(7).slice(0, -1)}`,
    );
    expect(await adapter.started(id)).toBeUndefined();
    // A line that spans two reads is put together.
    writeFileSync(
      join(dir, FEED_FILE),
      `${personLine(1, "y".repeat(64 * 1024 - 10))}${startedLine(2)}`,
    );
    expect((await adapter.started(id))?.capabilities).toEqual(CAPS);
    // Not an sdk session, or no session: refused as `feed` refuses it.
    record("a_000000001_0003", "plain", "pipes");
    await expect(adapter.started("a_000000001_0003")).rejects.toMatchObject({
      code: "UNSUPPORTED",
    });
    await expect(adapter.started("a_000000001_0009")).rejects.toMatchObject({ code: "NOT_FOUND" });
  });

  test("pgnm_list_named_from_gives_the_runs_records_as_the_whole_list_does", async () => {
    record("a_000000002_0001", "kw-r_0mxv1ifug_yedw");
    record("a_000000002_0002", "kw-r_0mxv1ifug_yedw-d17");
    record("a_000000002_0003", "kw-r_0mxv1ifug_zzzz");
    record("a_000000002_0004", "kx-w12345678");
    record("a_000000002_0005", undefined);
    // An unreadable record of nobody's name: listed by the whole list, never judged for one run.
    ensurePrivateDir(join(adapter.place.dir, "a_000000002_0006"));
    writeFileSync(join(adapter.place.dir, "a_000000002_0006", "session.json"), "{ not json");
    const all = await adapter.list();
    expect(all.map((e) => e.id).sort()).toContain("a_000000002_0006");
    const mine = await adapter.listNamedFrom("KW-r_0mxv1ifug_yedw");
    expect(mine.map((e) => e.name).sort()).toEqual([
      "kw-r_0mxv1ifug_yedw",
      "kw-r_0mxv1ifug_yedw-d17",
    ]);
    const ids = new Set(mine.map((e) => e.id));
    expect(mine).toEqual(all.filter((e) => ids.has(e.id)));
    // The exact-name filter is unchanged.
    expect((await adapter.list({ name: "kw-r_0mxv1ifug_yedw" })).map((e) => e.id)).toEqual([
      "a_000000002_0001",
    ]);
  });
});
