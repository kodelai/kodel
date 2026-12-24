/**
 * The screen of a plugin's sidecar through the holder of an sdk session (docs/plans/browser_design.md, B): a window's
 * message reaches the worker's server checked, with the client as its viewer; the screen's messages reach only the
 * clients that watch it; a client that goes stops watching.
 */
import { describe, expect, test } from "bun:test";
import {
  createFrameDecoder,
  encodeFrame,
  encodeScreenIn,
  encodeSdkHello,
  FRAME,
  type Frame,
  parseScreenOutFrame,
  type ScreenIn,
} from "@kodel-ai/pipeline-core";
import { FakeEngineAdapter } from "../../testkit/src/fake-engine-adapter";
import { SdkServer } from "../src/session-sdk";
import { ManualTimers, type MemoryEnd, memoryPair } from "./helpers/attach-fakes";

class Client {
  frames: Frame[] = [];
  closed = false;
  private readonly decoder = createFrameDecoder();
  constructor(readonly end: MemoryEnd) {
    end.onData((bytes) => this.frames.push(...this.decoder.push(bytes).frames));
    end.onClose(() => {
      this.closed = true;
    });
  }
  write(bytes: Uint8Array): void {
    try {
      this.end.write(bytes);
    } catch {
      // closed
    }
  }
  get screen() {
    return this.frames
      .filter((f) => f.type === FRAME.SCREEN_OUT)
      .map((f) => parseScreenOutFrame(f.payload));
  }
}

describe("browser the holder carries the screen", () => {
  test("browser_screen_messages_reach_the_server_and_the_watchers_only", () => {
    const heard: { plugin: string; viewer: string; msg: ScreenIn }[] = [];
    const server = new SdkServer({
      timers: new ManualTimers(),
      welcome: () => ({ seq: 1, capabilities: new FakeEngineAdapter().capabilities }),
      replay: () => [],
      send: () => 0,
      interrupt: () => {},
      screenIn: (plugin, viewer, msg) => heard.push({ plugin, viewer, msg }),
    });
    const open = () => {
      const pair = memoryPair();
      server.accept(pair.holder);
      const client = new Client(pair.client);
      client.write(encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }));
      return client;
    };
    const watcher = open();
    const other = open();
    // A client that does not watch a screen does not act on it.
    other.write(encodeScreenIn("browser", { t: "take" }));
    expect(heard).toEqual([]);
    watcher.write(encodeScreenIn("browser", { t: "watch", profile: "full" }));
    watcher.write(encodeScreenIn("browser", { t: "take" }));
    expect(heard.map((h) => [h.plugin, h.msg.t])).toEqual([
      ["browser", "watch"],
      ["browser", "take"],
    ]);
    const viewer = heard[0]?.viewer as string;
    server.screenOut("browser", { t: "busy", text: "click Export" });
    server.screenOut("browser", { t: "lease", holder: "person" }, viewer);
    server.screenOut("other", { t: "busy", text: "no" });
    expect(watcher.screen.map((s) => s?.msg.t)).toEqual(["busy", "lease"]);
    expect(other.screen).toEqual([]);
    // A frame is large: past the limit of every other frame.
    const jpeg = "A".repeat(200 * 1024);
    server.screenOut("browser", { t: "frame", seq: 1, w: 1280, h: 800, jpeg });
    expect(watcher.screen.at(-1)?.msg).toMatchObject({ t: "frame", seq: 1 });
    // A message that does not hold drops the client.
    watcher.write(
      encodeFrame(
        FRAME.SCREEN_IN,
        new TextEncoder().encode(
          '{"plugin":"browser","msg":{"t":"input","e":{"kind":"navigate","url":"file:///etc/passwd"}}}',
        ),
      ),
    );
    expect(watcher.closed).toBe(true);
    // The client that went stops watching.
    expect(heard.at(-1)).toEqual({
      plugin: "browser",
      viewer,
      msg: { t: "watch", profile: "off" },
    });
  });

  test("browser_a_window_that_watched_before_the_server_is_told_to_it_again", () => {
    const server = new SdkServer({
      timers: new ManualTimers(),
      welcome: () => ({ seq: 1, capabilities: new FakeEngineAdapter().capabilities }),
      replay: () => [],
      send: () => 0,
      interrupt: () => {},
      // No server carries the screens yet: what the window sends goes nowhere.
      screenIn: () => {},
    });
    const pair = memoryPair();
    server.accept(pair.holder);
    const client = new Client(pair.client);
    client.write(encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }));
    client.write(encodeScreenIn("browser", { t: "watch", profile: "full" }));
    client.write(encodeScreenIn("browser", { t: "watch", profile: "preview" }));
    client.write(encodeScreenIn("slides", { t: "watch", profile: "full" }));
    client.write(encodeScreenIn("slides", { t: "watch", profile: "off" }));
    const watches = server.screenWatches();
    expect(watches.map((w) => [w.plugin, w.msg])).toEqual([
      ["browser", { t: "watch", profile: "preview" }],
    ]);
    // A status line is told the screen's state, never sent a picture.
    const status = memoryPair();
    server.accept(status.holder);
    const line = new Client(status.client);
    line.write(encodeSdkHello({ from: Number.MAX_SAFE_INTEGER }));
    line.write(encodeScreenIn("browser", { t: "watch", profile: "status" }));
    server.screenOut("browser", { t: "busy", text: "click Export" });
    server.screenOut("browser", { t: "frame", seq: 1, w: 10, h: 10, jpeg: "AA==" });
    expect(line.screen.map((m) => m?.msg.t)).toEqual(["busy"]);
    expect(client.screen.map((m) => m?.msg.t)).toEqual(["busy", "frame"]);
    pair.client.close();
    status.client.close();
    expect(server.screenWatches()).toEqual([]);
  });
});
