import { describe, expect, test } from "bun:test";
import type { PlacePage } from "@kodel-ai/pipeline-core/plugins";
import { FLAP_MS, FRAME_NOTES, FrameSession } from "../../ui/src/frame-session-model";
import { FRAME_LIMITS, KIT, MAX_HEIGHT, MIN_HEIGHT } from "../../ui/src/frames-model";

const page = (over: Partial<PlacePage> = {}): PlacePage => ({
  html: "<p>hi</p>",
  links: [{ host: "github.com", path: "/kodelai/kodel/" }],
  link_options: {},
  kit: KIT,
  version: "1.0.0",
  title: "PRs",
  plugin_title: "GitHub",
  ...over,
});

const session = (over: { now?: () => number; args?: Record<string, string> } = {}) =>
  new FrameSession({
    plugin: "gh",
    place: "run_sections",
    theme: () => "dark",
    ...over,
  });

describe("what the window does with a frame's messages (TASK-RDET part 3)", () => {
  test("rdet_frame_session_asks_for_the_page_once_and_hands_it_over", () => {
    const s = session();
    expect(s.receive({ t: "host" })).toEqual([{ do: "load_page" }]);
    // A second ask is the page posing as the host.
    expect(s.receive({ t: "host" })).toEqual([]);
    expect(s.pageLoaded(page())).toEqual([
      { do: "post", message: { t: "page", html: "<p>hi</p>" } },
    ]);
    expect(s.pageFailed()).toEqual([{ do: "unload", note: FRAME_NOTES.failed }]);
  });

  test("rdet_frame_session_refuses_a_newer_kit_from_the_page_and_from_the_api", () => {
    expect(session().pageLoaded(page({ kit: KIT + 1 }))).toEqual([
      { do: "unload", note: FRAME_NOTES.newer },
    ]);
    expect(session().receive({ t: "connect", kit: KIT + 1 })).toEqual([
      { do: "unload", note: FRAME_NOTES.newer },
    ]);
  });

  test("rdet_frame_session_says_hello_and_starts_the_data_once", () => {
    const s = session({ args: { pr: "7" } });
    expect(s.receive({ t: "connect", kit: KIT })).toEqual([
      { do: "post", message: { t: "hello", kit: KIT, theme: "dark", args: { pr: "7" } } },
      { do: "send_data", poll: true },
    ]);
    // Connected again: the data goes now, the 30 s poll is not started twice.
    expect(s.receive({ t: "connect", kit: KIT })[1]).toEqual({ do: "send_data", poll: false });
    expect(session().receive({ t: "connect", kit: KIT })[0]).toMatchObject({
      message: { args: {} },
    });
  });

  test("rdet_frame_session_passes_only_the_bridges_messages", () => {
    const s = session();
    for (const bad of [
      null,
      "host",
      [],
      { t: "eval", code: "x" },
      { t: "call", id: 1, tool: "Bad-Tool", args: {} },
      { t: "call", id: 1.5, tool: "prs", args: {} },
      { t: "call", id: 1, tool: "prs", args: [] },
      { t: "connect", kit: "1" },
      { t: "open", url: `https://github.com/${"a".repeat(2100)}` },
      { t: "resize", h: "10" },
      { t: "size", h: Number.NaN },
    ])
      expect(s.receive(bad)).toEqual([]);
    expect(s.receive({ t: "call", id: 3, tool: "prs", args: { state: "open" } })).toEqual([
      { do: "call", id: 3, tool: "prs", args: { state: "open" } },
    ]);
  });

  test("rdet_frame_session_opens_only_the_links_the_plugin_may", () => {
    const s = session();
    // Before the page came, its links are not known: nothing opens.
    expect(s.receive({ t: "open", url: "https://github.com/kodelai/kodel/pull/1" })).toEqual([]);
    s.pageLoaded(page());
    expect(s.receive({ t: "open", url: "https://github.com/kodelai/kodel/pull/1" })).toEqual([
      { do: "confirm_open", href: "https://github.com/kodelai/kodel/pull/1" },
    ]);
    for (const url of [
      "https://github.com/other/repo/pull/1",
      "https://evil.example/kodelai/kodel",
      "http://github.com/kodelai/kodel/pull/1",
      "javascript:alert(1)",
    ])
      expect(s.receive({ t: "open", url }), url).toEqual([]);
    // `kodel://` inside the window: only this plugin's own places.
    expect(s.receive({ t: "open", url: "kodel://plugins/gh/panels/pr?n=1" })).toEqual([
      { do: "kodel_link", href: "kodel://plugins/gh/panels/pr?n=1" },
    ]);
    expect(s.receive({ t: "open", url: "kodel://plugins/other/panels/pr" })).toEqual([]);
  });

  test("rdet_frame_session_holds_title_height_and_flapping", () => {
    let at = 10_000;
    const s = session({ now: () => at });
    expect(s.receive({ t: "title", text: "  " })).toEqual([{ do: "title", text: undefined }]);
    const [long] = s.receive({ t: "title", text: "x".repeat(200) });
    expect(long).toMatchObject({ do: "title" });
    expect((long as { text: string }).text).toHaveLength(FRAME_LIMITS.title);
    expect(s.receive({ t: "size", h: 1e9 })).toEqual([
      { do: "height", h: MAX_HEIGHT.run_sections },
    ]);
    expect(s.receive({ t: "resize", h: -5 })).toEqual([{ do: "height", h: MIN_HEIGHT }]);
    expect(s.receive({ t: "hide" })).toEqual([{ do: "hidden", hidden: true }]);
    at += FLAP_MS - 1;
    expect(s.receive({ t: "show" })).toEqual([]);
    at += 1;
    expect(s.receive({ t: "show" })).toEqual([{ do: "hidden", hidden: false }]);
  });

  test("rdet_frame_session_unloads_a_page_that_floods", () => {
    const at = 5_000;
    const s = session({ now: () => at });
    for (let i = 0; i < FRAME_LIMITS.messagesPerSecond; i++) s.receive({ t: "size", h: 50 });
    expect(s.receive({ t: "size", h: 50 })).toEqual([{ do: "unload", note: FRAME_NOTES.flood }]);
    const big = session();
    expect(big.receive({ t: "title", text: "x".repeat(FRAME_LIMITS.messageBytes) })).toEqual([
      { do: "unload", note: FRAME_NOTES.flood },
    ]);
  });
});
