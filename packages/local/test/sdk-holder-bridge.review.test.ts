/**
 * review: kodel's MCP endpoint of an sdk session (TASK-M4CA, `session-sdk.ts`): the holder serves the worker's server
 * before the engine starts, hands the engine its address and token, and closes it when the session ends. A session
 * whose server cannot be served starts no engine. Run in this process with the scripted engine adapter, a socket that
 * binds nothing and a bridge the test stands in for; the engine's program is a real `sleep`.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { decodeEvents } from "@kodel-ai/pipeline-core";
import { FakeEngineAdapter } from "../../testkit/src/fake-engine-adapter";
import { ChatFileStore } from "../src/chat-files";
import { detectDiskBackend } from "../src/sandbox";
import { canonicalPath, privateHomeFor } from "../src/sandbox/policy";
import { type HolderInput, runHolder } from "../src/session-holder";
import { readStatus } from "../src/session-records";
import type {
  EngineListener,
  EngineSession,
  EngineStart,
  McpBridgeStarter,
} from "../src/session-sdk";
import type { BoundSocket, SocketBinder } from "../src/session-socket";
import { shortDir, uid } from "./helpers/socket-env";

const ID = "a_000000000_0000";
const TOKEN = "bridge-token-review-0123456789";

let base: string;
let dir: string;
beforeEach(() => {
  base = shortDir("kd-brg-");
  dir = join(base, "session");
  mkdirSync(dir, { mode: 0o700 });
  mkdirSync(join(base, "run"), { mode: 0o700 });
});
afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

const eventually = async (check: () => boolean, ms = 8_000): Promise<void> => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error("condition not reached");
};

/** The scripted engine, keeping what it was started with; `fail` makes its start throw. */
class SpyEngine extends FakeEngineAdapter {
  started: EngineStart | undefined;
  constructor(private readonly fail = false) {
    super("fake", { turns: [{ steps: [{ kind: "message", text: "ok" }] }] });
  }
  override async start(request: EngineStart, listener: EngineListener): Promise<EngineSession> {
    this.started = request;
    if (this.fail) throw new Error("no such engine here");
    return super.start(request, listener);
  }
}

interface Bridge {
  starter: McpBridgeStarter;
  asked: Parameters<McpBridgeStarter>[0][];
  closed: number;
}

function bridgeOf(fail = false): Bridge {
  const b: Bridge = {
    asked: [],
    closed: 0,
    starter: async (input) => {
      b.asked.push(input);
      if (fail) throw new Error("the port is taken");
      return {
        url: "http://127.0.0.1:41234/mcp",
        token: TOKEN,
        close: async () => {
          b.closed++;
        },
      };
    },
  };
  return b;
}

function start(
  engine: SpyEngine,
  bridge: Bridge | undefined,
  more: Partial<NonNullable<HolderInput["sdk"]>> = {},
  sandbox?: HolderInput["sandbox"],
) {
  const lines: string[] = [];
  const signals: (() => void)[] = [];
  const bind: SocketBinder = async (list) => {
    const first = list[0] as { path: string; kind: BoundSocket["kind"] };
    return {
      path: first.path,
      kind: first.kind,
      onClient() {},
      close() {},
      flushed: async () => {},
    };
  };
  const input: HolderInput = {
    v: 2,
    dir,
    argv: ["sleep", "600"],
    cwd: sandbox?.area ?? base,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", OWN: "own-value" },
    graceMs: 30_000,
    started: Date.now(),
    mode: "sdk",
    sdk: {
      engine: "fake",
      permissions: "dontAsk",
      prompt: "go",
      mcp: { argv: ["kodel", "mcp", "--role", "worker"], env: { KODEL_STATE_DIR: "/state" } },
      ...more,
    },
    socket: { runDir: join(base, "run"), uid, checkoutKey: "abcdef012345", id: ID },
    timeoutMs: 60_000,
    ...(sandbox === undefined ? {} : { sandbox }),
  };
  const done = runHolder({
    input,
    boot: (line) => lines.push(line),
    sdk: {
      engines: { fake: () => engine, claude: () => engine },
      bind,
      watchMs: 10,
      flushMs: 1,
      killGraceMs: 500,
      ...(bridge === undefined ? {} : { mcpBridge: bridge.starter }),
      onSignal: (_signal, listener) => {
        signals.push(listener);
        return () => {};
      },
    },
  });
  return {
    lines,
    done,
    signal: () => {
      for (const listener of signals) listener();
    },
  };
}

describe("review the MCP endpoint of an sdk session", () => {
  test("review_sdk_bridge_is_served_before_the_engine_and_closed_when_the_session_ends", async () => {
    const engine = new SpyEngine();
    const bridge = bridgeOf();
    const world = start(engine, bridge);
    await eventually(() => world.lines.includes("ready"));
    expect(bridge.asked).toHaveLength(1);
    const asked = bridge.asked[0];
    expect(asked?.argv).toEqual(["kodel", "mcp", "--role", "worker"]);
    expect(asked?.cwd).toBe(base);
    // The session's environment, marked as an engine's, with the server's own on top.
    expect(asked?.env).toMatchObject({
      OWN: "own-value",
      KODEL_ENGINE: "1",
      KODEL_STATE_DIR: "/state",
    });
    // With no sandbox the endpoint is the plain one: something to listen on and the same to connect to.
    expect(typeof asked?.listen).toBe("string");
    expect(typeof asked?.connect).toBe("string");
    expect(engine.started?.mcp).toEqual({ url: "http://127.0.0.1:41234/mcp", token: TOKEN });
    expect(bridge.closed).toBe(0);
    world.signal();
    await world.done;
    expect(bridge.closed).toBe(1);
  });

  test("g14_the_server_is_told_the_conversation_of_claude_and_of_no_other_engine", async () => {
    const told = async (more: Partial<NonNullable<HolderInput["sdk"]>>) => {
      rmSync(dir, { recursive: true, force: true });
      mkdirSync(dir, { mode: 0o700 });
      const bridge = bridgeOf();
      const world = start(new SpyEngine(), bridge, more);
      await eventually(() => world.lines.includes("ready"));
      world.signal();
      await world.done;
      return bridge.asked[0]?.env;
    };
    const fresh = await told({ engine: "claude", session: "conv-1" });
    expect(fresh?.CLAUDE_CODE_SESSION_ID).toBe("conv-1");
    // With no sandbox claude keeps its logs where it always does.
    expect(fresh?.KODEL_ENGINE_HOME).toBeUndefined();
    expect((await told({ engine: "claude", resume: "conv-0" }))?.CLAUDE_CODE_SESSION_ID).toBe(
      "conv-0",
    );
    expect((await told({ session: "conv-1" }))?.CLAUDE_CODE_SESSION_ID).toBeUndefined();
  });

  test.skipIf(!detectDiskBackend().ok)(
    "g14_the_server_of_a_sandboxed_session_is_told_where_the_engine_keeps_its_logs",
    async () => {
      const bridge = bridgeOf();
      const state = join(base, "state");
      const area = join(base, "area");
      mkdirSync(state);
      mkdirSync(area);
      const world = start(
        new SpyEngine(),
        bridge,
        { engine: "claude", session: "conv-1" },
        { settings: { mode: "disk", read_paths: [], write_paths: [] }, stateBase: state, area },
      );
      await eventually(() => world.lines.length > 0);
      world.signal();
      await world.done;
      expect(world.lines).toContain("ready");
      expect(bridge.asked[0]?.env.KODEL_ENGINE_HOME).toBe(
        privateHomeFor(canonicalPath(state), canonicalPath(area)),
      );
    },
  );

  test("review_sdk_bridge_a_holder_that_cannot_serve_it_starts_no_engine", async () => {
    const engine = new SpyEngine();
    const world = start(engine, undefined);
    expect(await world.done).toBe(1);
    expect(world.lines.join("\n")).toContain(
      "HOLDER_BOOT_FAILED:this holder cannot serve kodel's MCP server",
    );
    expect(engine.started).toBeUndefined();
    expect(readStatus(dir)).toMatchObject({ state: "killed", reason: "holder_error" });
  });

  test("review_sdk_bridge_that_fails_to_start_starts_no_engine_and_says_why", async () => {
    const engine = new SpyEngine();
    const bridge = bridgeOf(true);
    const world = start(engine, bridge);
    expect(await world.done).toBe(1);
    expect(world.lines.join("\n")).toContain(
      "HOLDER_BOOT_FAILED:kodel's MCP server: the port is taken",
    );
    expect(bridge.asked).toHaveLength(1);
    expect(engine.started).toBeUndefined();
    expect(readStatus(dir)).toMatchObject({ state: "killed", reason: "holder_error" });
  });

  test("review_sdk_bridge_is_closed_when_the_engine_cannot_start", async () => {
    const engine = new SpyEngine(true);
    const bridge = bridgeOf();
    const world = start(engine, bridge);
    expect(await world.done).toBe(1);
    expect(world.lines.join("\n")).toContain("HOLDER_BOOT_FAILED:no such engine here");
    expect(engine.started?.mcp?.token).toBe(TOKEN);
    expect(bridge.closed).toBe(1);
  });

  test("wsbr_a_file_a_plugin_shows_is_kept_with_the_chat_and_put_in_the_feed", async () => {
    const engine = new SpyEngine();
    const bridge = bridgeOf();
    const root = join(base, "chat-files");
    const world = start(engine, bridge, { agent_files: { root, wid: "w1" } });
    await eventually(() => world.lines.includes("ready"));
    // A one-pixel PNG, as a browser's screenshot comes.
    const png =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";
    bridge.asked[0]?.onFile?.({ plugin: "browser", name: "page.png", bytes: png });
    const shared = () => {
      const read = decodeEvents(readFileSync(join(dir, "events.jsonl"), "utf8"));
      return read.ok ? read.events.find((e) => e.type === "files.shared") : undefined;
    };
    await eventually(() => shared() !== undefined);
    const event = shared();
    if (event?.type !== "files.shared") throw new Error("no files.shared");
    expect(event.from).toBe("browser");
    expect(event.files[0]).toMatchObject({ name: "page.png", mime: "image/png", kind: "image" });
    // The node serves it as the session's, by its id: what the window opens and saves.
    const kept = await new ChatFileStore({ root }).content(
      { kind: "agent", wid: "w1" },
      event.files[0]?.id ?? "",
    );
    expect(kept?.mime).toBe("image/png");
    expect(kept?.bytes.equals(Buffer.from(png, "base64"))).toBe(true);
    // A message that is not a file of a plugin is dropped.
    bridge.asked[0]?.onFile?.({ plugin: 1, name: "x", bytes: "" });
    world.signal();
    await world.done;
  });
});
