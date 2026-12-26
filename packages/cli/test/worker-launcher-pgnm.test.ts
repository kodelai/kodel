import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ensurePrivateDir,
  PipesSessionAdapter,
  publishSession,
  replaceRecord,
} from "@kodel-ai/local";
import { encodeRecord, type SessionAdapter } from "@kodel-ai/pipeline-core";
import type { Exec } from "../src/claude-worker";
import {
  createSessionWorkerLauncher,
  type SessionLauncherDeps,
} from "../src/worker-launcher-session";

const RUN = "r_0mxv1ifug_yedw";
const OTHER = "r_0mxv1ifug_zzzz";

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

/** A worker's record written by hand, as a holder leaves it when it ended; nothing runs. */
const seed = (id: string, name: string, mode: "sdk" | "pipes", engine: string): void => {
  const dir = join(adapter.place.dir, id);
  publishSession(
    dir,
    {
      v: 2,
      id,
      name,
      mode,
      spec: { cwd: root, envNames: [], name, argv: [engine, "-p"] },
      started: 1_000,
      root,
      epoch: 1,
    },
    { v: 2, engine, session: "0190a000-0000-7000-8000-000000000001", source: "chosen" },
  );
  replaceRecord(
    join(dir, "status.json"),
    encodeRecord("status", { v: 2, state: "exited", by: "holder", exitCode: 0, since: 2_000 }),
  );
};

/** `kodel agent ls --json` as the child prints it: this very adapter's list, through JSON. */
const childExec =
  (calls: string[][]): Exec =>
  async (file, args) => {
    calls.push([file, ...args]);
    if (args.includes("ls")) {
      return { stdout: JSON.stringify(await adapter.list(), null, 2), stderr: "", code: 0 };
    }
    return { stdout: "", stderr: `unknown ${args.join(" ")}`, code: 2 };
  };

const deps = (over: Partial<SessionLauncherDeps>): SessionLauncherDeps => ({
  adapter,
  self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
  root,
  stateBase: base,
  environment: {},
  rules: [],
  servedTools: [],
  which: async () => undefined,
  exec: async () => ({ stdout: "", stderr: "", code: 2 }),
  platform: "darwin",
  clock: () => 3_000,
  uuid: () => "0190a000-0000-7000-8000-000000000002",
  ...over,
});

/** The same adapter with only what the `SessionAdapter` contract has: no listing by a name's beginning. */
const contractOnly = (): SessionAdapter => ({
  capabilities: () => adapter.capabilities(),
  start: (spec, options) => adapter.start(spec, options),
  status: (id) => adapter.status(id),
  wait: (id, opts) => adapter.wait(id, opts),
  tail: (id, bytes, stream) => adapter.tail(id, bytes, stream),
  stop: (id, opts) => adapter.stop(id, opts),
  remove: (id) => adapter.remove(id),
  list: (filter) => adapter.list(filter),
});

describe("pgnm one run's agent is read in this process", () => {
  test("pgnm_statuses_of_one_run_spawn_no_kodel_and_answer_as_the_child_does", async () => {
    seed("a_000000001_0001", `kw-${RUN}`, "sdk", "claude");
    seed("a_000000002_0001", `kw-${RUN}-d17`, "sdk", "codex");
    seed("a_000000003_0001", `kw-${OTHER}`, "pipes", "claude");
    seed("a_000000004_0001", "kx-w12345678", "sdk", "claude");

    const viaChild: string[][] = [];
    const before = await createSessionWorkerLauncher(
      deps({ adapter: contractOnly(), exec: childExec(viaChild) }),
    ).statuses([RUN]);
    expect(viaChild.filter((c) => c.includes("ls")).length).toBe(1);

    const calls: string[][] = [];
    const launcher = createSessionWorkerLauncher(deps({ exec: childExec(calls) }));
    const now = await launcher.statuses([RUN]);
    expect(calls).toEqual([]);
    expect(now).toEqual(before);
    expect(now.get(RUN)).toMatchObject({ name: `kw-${RUN}-d17`, mode: "sdk", engine: "codex" });

    // Another engine's run, and a run with no agent, read the same way as well.
    const otherBefore = await createSessionWorkerLauncher(
      deps({ adapter: contractOnly(), exec: childExec([]) }),
    ).statuses([OTHER]);
    expect(await launcher.statuses([OTHER])).toEqual(otherBefore);
    expect((await launcher.statuses(["r_0mxv1ifug_none"])).size).toBe(0);
    expect(calls).toEqual([]);

    // Several runs at once are still read through the child, as before.
    const both = await launcher.statuses([RUN, OTHER]);
    expect(calls.filter((c) => c.includes("ls")).length).toBe(1);
    expect(both.get(RUN)).toEqual(now.get(RUN));
    expect(both.get(OTHER)).toEqual(otherBefore.get(OTHER));
  });
});
