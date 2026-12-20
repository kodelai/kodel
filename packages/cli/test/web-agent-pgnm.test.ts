import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ensurePrivateDir, PipesSessionAdapter, publishSession } from "@kodel-ai/local";
import {
  eventLine,
  SESSION_EVENT_VERSION,
  type SessionEvent,
  sdkCapabilities,
} from "@kodel-ai/pipeline-core";
import { type AgentLink, webAgent } from "../src/web/agent";
import type { WorkerStatus } from "../src/worker-launcher";

const RUN = "r_0mxv1ifug_yedw";
const SESSION = "a_000000001_0001";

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

const status = (over: Partial<WorkerStatus> = {}): WorkerStatus => ({
  id: SESSION,
  name: `kw-${RUN}`,
  state: "exited",
  label: "exited",
  started: 0,
  resumed: [],
  resumes: 0,
  mode: "sdk",
  engine: "codex",
  ...over,
});

const head = (seq: number) => ({
  v: SESSION_EVENT_VERSION,
  id: `0190a000-0000-7000-8000-${seq.toString(16).padStart(12, "0")}`,
  seq,
  ts: seq,
});

const CAPS = sdkCapabilities({ interrupt: true, setEffort: true });

/** An sdk session's record and feed written by hand; nothing runs. */
const seed = (events: number): void => {
  const dir = join(adapter.place.dir, SESSION);
  publishSession(dir, {
    v: 2,
    id: SESSION,
    name: `kw-${RUN}`,
    mode: "sdk",
    spec: { cwd: root, envNames: [], name: `kw-${RUN}` },
    started: 1_000,
    root,
    epoch: 1,
  });
  let text = eventLine({
    ...head(1),
    type: "session.started",
    engine: "codex",
    nativeId: "conv-1",
    permissions: "dontAsk",
    capabilities: CAPS,
  } as SessionEvent);
  for (let seq = 2; seq <= events; seq++) {
    text += eventLine({
      ...head(seq),
      type: "message.person",
      turn: 1,
      text: "z".repeat(2_000),
    } as SessionEvent);
  }
  writeFileSync(join(dir, "events.jsonl"), text);
};

const linkOf = (
  found: WorkerStatus | undefined,
  over: Partial<AgentLink["adapter"]> = {},
): AgentLink => ({
  statuses: async () => (found === undefined ? new Map() : new Map([[RUN, found]])),
  redact: (text) => text,
  adapter: { ...over },
});

describe("pgnm the agent of a run is read without its whole feed", () => {
  test("pgnm_agent_session_reads_the_capabilities_from_the_head_and_answers_as_the_whole_feed", async () => {
    seed(3_000);
    let wholeReads = 0;
    const feed = async (id: string, from?: number) => {
      wholeReads++;
      return adapter.feed(id, from);
    };
    const before = await webAgent(linkOf(status(), { feed })).agentSession(RUN);
    expect(wholeReads).toBe(1);
    expect(before?.capabilities).toEqual(CAPS);

    wholeReads = 0;
    const now = await webAgent(
      linkOf(status(), { feed, started: (id) => adapter.started(id) }),
    ).agentSession(RUN);
    expect(wholeReads).toBe(0);
    expect(now).toEqual(before);
  });

  test("pgnm_agent_session_without_a_session_or_a_readable_feed_is_as_before", async () => {
    const throwing = {
      feed: async (): Promise<SessionEvent[]> => {
        throw new Error("gone");
      },
      started: async () => {
        throw new Error("gone");
      },
    };
    expect(await webAgent(linkOf(undefined, throwing)).agentSession(RUN)).toBeUndefined();
    // Another mode is not the chat's.
    expect(
      await webAgent(linkOf(status({ mode: "pty" }), throwing)).agentSession(RUN),
    ).toBeUndefined();
    // A feed that cannot be read shows no control, with either reader.
    const withHead = await webAgent(linkOf(status(), throwing)).agentSession(RUN);
    const withFeed = await webAgent(linkOf(status(), { feed: throwing.feed })).agentSession(RUN);
    expect(withHead).toEqual(withFeed);
    expect(withHead?.capabilities).toEqual(sdkCapabilities());
    // A build without a feed reader reads none, even with the head reader.
    const noFeed = await webAgent(
      linkOf(status(), { started: async () => undefined }),
    ).agentSession(RUN);
    expect(noFeed?.capabilities).toEqual(sdkCapabilities());
  });
});
