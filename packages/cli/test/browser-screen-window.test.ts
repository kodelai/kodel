// The browser beside an agent in a panel: its panel's id, its status line's words, and the screen's status profile.
import { describe, expect, test } from "bun:test";
import { castFor, screenInSchema } from "@kodel-ai/pipeline-core";
import {
  EMPTY_SCREEN,
  screenAccess,
  screenRefOf,
  screenStatusWords,
  screenWinId,
} from "../../ui/src/live-screen-model";
import { EMPTY, hereOf, openFromMain, panelsOf } from "../../ui/src/panels-model";

describe("browser the screen opens in a panel", () => {
  test("wsbr_take_control_only_for_an_agents_page", () => {
    const page = { id: "p1", title: "Shop", url: "http://127.0.0.1:4601/" };
    // A session's browser is its agent's: taken over first.
    expect(screenAccess({ ...EMPTY_SCREEN, pages: [page], active: "p1" }, "open")).toEqual({
      driving: false,
      agents: true,
      free: false,
    });
    const shared = { ...EMPTY_SCREEN, shared: true as const };
    // A workspace's browser with no page, or a page of nobody's: the person's at once.
    expect(screenAccess(shared, "open").free).toBe(true);
    expect(screenAccess({ ...shared, pages: [page], active: "p1" }, "open").free).toBe(true);
    // An agent's page there is taken over first.
    const theirs = { ...shared, pages: [{ ...page, owner: "kx-w1" }], active: "p1" };
    expect(screenAccess(theirs, "open")).toEqual({ driving: false, agents: true, free: false });
    // Nothing is usable while the browser does not run.
    expect(screenAccess(shared, "closed").free).toBe(false);
  });

  test("browser_a_screen_panel_id_names_its_run_or_session_plugin_and_title", () => {
    const run = { where: { project: "p", run: "r_1" }, plugin: "browser", title: "Browser" };
    const session = { where: { project: "p", worker: "w1" }, plugin: "browser", title: "Browser" };
    expect(screenRefOf(screenWinId(run), "p")).toEqual(run);
    expect(screenRefOf(screenWinId(session), "p")).toEqual(session);
    expect(screenWinId(run)).not.toBe(screenWinId(session));
    expect(screenRefOf("r_1", "p")).toBeUndefined();
  });

  test("browser_the_status_line_says_who_drives_and_what_waits", () => {
    expect(screenStatusWords(EMPTY_SCREEN, "closed").word).toBe("Stopped");
    const idle = {
      ...EMPTY_SCREEN,
      pages: [{ id: "p1", title: "Sign in", url: "http://127.0.0.1:4601/login" }],
      active: "p1",
    };
    expect(screenStatusWords(idle, "open")).toEqual({
      word: "Idle",
      tone: "on",
      detail: "127.0.0.1:4601",
    });
    expect(screenStatusWords({ ...idle, busy: "click Export" }, "open")).toMatchObject({
      word: "Agent",
      detail: "click Export",
    });
    expect(screenStatusWords({ ...idle, handoff: "Sign in" }, "open")).toMatchObject({
      word: "Needs you",
      tone: "ask",
    });
    expect(screenStatusWords({ ...idle, holder: "person", handoff: "Sign in" }, "open").word).toBe(
      "You drive",
    );
  });

  test("browser_a_status_viewer_asks_for_no_frames", () => {
    expect(castFor(["status"])).toBeNull();
    expect(castFor(["status", "preview"])).toMatchObject({ max_fps: 2 });
    expect(screenInSchema.safeParse({ t: "watch", profile: "status" }).success).toBe(true);
  });

  test("browser_the_toolbar_inputs_are_checked", () => {
    const ok = (e: unknown) => screenInSchema.safeParse({ t: "input", e }).success;
    expect(ok({ kind: "history", go: "back" })).toBe(true);
    expect(ok({ kind: "history", go: "home" })).toBe(false);
    expect(ok({ kind: "new_page" })).toBe(true);
    expect(ok({ kind: "new_page", url: "https://example.com" })).toBe(true);
    expect(ok({ kind: "new_page", url: "file:///etc/passwd" })).toBe(false);
    expect(ok({ kind: "close_page", id: "p1" })).toBe(true);
    expect(ok({ kind: "close_page" })).toBe(false);
  });

  test("browser_a_view_opened_from_the_centre_never_replaces_the_browser", () => {
    const screen = {
      kind: "screen" as const,
      id: screenWinId({
        where: { project: "p", worker: "w1" },
        plugin: "browser",
        title: "Browser",
      }),
      project: "p",
    };
    let l = openFromMain(EMPTY, screen, {}, 1600);
    l = openFromMain(l, { kind: "workspace", id: "session:w1", project: "p" }, {}, 1600);
    l = openFromMain(l, { kind: "files", id: "session:w1", project: "p" }, {}, 1600);
    const shown = panelsOf(l).map((p) => hereOf(p).kind);
    expect(shown).toContain("screen");
    expect(shown).toContain("files");
  });
});
