/**
 * The screen of a plugin's sidecar, as the worker's server keeps it (docs/plans/browser_design.md, B and C): frames only
 * while someone watches, acknowledged to the source once every full viewer showed them, the person's input only while
 * they drive, and the screen back with the agent after their idle time.
 */
import { describe, expect, test } from "bun:test";
import type { ScreenOut } from "@kodel-ai/pipeline-core";
import { Screen } from "../src/plugins/screen-hub";

function rig(o: { idleMs?: number; ackMs?: number } = {}) {
  const out: { msg: ScreenOut; to?: string }[] = [];
  const told: [string, unknown][] = [];
  const records: string[] = [];
  const screen = new Screen("browser", {
    sink: (_plugin, msg, to) => out.push({ msg, ...(to === undefined ? {} : { to }) }),
    record: (r) => records.push(`${r.event}:${r.hosts.join(",")}`),
    ...o,
  });
  screen.attach({ notify: (method, params) => told.push([method, params]) });
  const frame = (seq: number) =>
    screen.fromSource("host.screen.frame", { seq, w: 1280, h: 800, jpeg: "AAAA" });
  return { screen, out, told, records, frame };
}

const methods = (told: [string, unknown][]) => told.map(([m]) => m);

describe("browser the screen of a sidecar", () => {
  test("browser_frames_go_only_while_someone_watches", () => {
    const r = rig();
    r.frame(1);
    // Nobody watches: the frame goes nowhere and is acknowledged at once.
    expect(r.out.filter((o) => o.msg.t === "frame")).toEqual([]);
    expect(r.told).toContainEqual(["screen.frame.ack", { seq: 1 }]);
    r.screen.fromWindow("v1", { t: "watch", profile: "preview" });
    expect(r.told).toContainEqual(["screen.cast", { quality: 40, max_width: 320, max_fps: 2 }]);
    // A new viewer is given the whole state, and only it.
    expect(r.out.at(-1)).toMatchObject({ msg: { t: "state", holder: "agent" }, to: "v1" });
    r.screen.fromWindow("v2", { t: "watch", profile: "full" });
    expect(r.told.at(-1)).toEqual(["screen.cast", { quality: 60, max_width: 1280 }]);
    r.screen.fromWindow("v1", { t: "watch", profile: "off" });
    r.screen.fromWindow("v2", { t: "watch", profile: "off" });
    expect(r.told.at(-1)).toEqual(["screen.cast", null]);
  });

  test("browser_a_frame_is_acknowledged_once_every_full_viewer_showed_it", async () => {
    const r = rig({ ackMs: 50 });
    r.screen.fromWindow("a", { t: "watch", profile: "full" });
    r.screen.fromWindow("b", { t: "watch", profile: "full" });
    r.frame(7);
    expect(r.out.at(-1)?.msg).toMatchObject({ t: "frame", seq: 7 });
    r.screen.fromWindow("a", { t: "ack", seq: 7 });
    expect(r.told).not.toContainEqual(["screen.frame.ack", { seq: 7 }]);
    r.screen.fromWindow("b", { t: "ack", seq: 7 });
    expect(r.told).toContainEqual(["screen.frame.ack", { seq: 7 }]);
    // A viewer that never answers holds the source no longer than `ackMs`.
    r.frame(8);
    r.screen.fromWindow("a", { t: "ack", seq: 8 });
    await new Promise((done) => setTimeout(done, 80));
    expect(r.told).toContainEqual(["screen.frame.ack", { seq: 8 }]);
  });

  test("browser_the_person_drives_only_after_taking_the_screen", () => {
    const r = rig();
    r.screen.fromWindow("v", { t: "watch", profile: "full" });
    r.screen.fromWindow("v", { t: "input", e: { kind: "text", text: "secret" } });
    expect(methods(r.told)).not.toContain("screen.input");
    expect(() => r.screen.assertAgentDrives("navigate")).not.toThrow();
    let cancelled = 0;
    r.screen.onTaken = () => {
      cancelled += 1;
    };
    r.screen.fromSource("host.screen.pages", {
      list: [{ id: "p1", title: "Admin", url: "https://admin.example.com/login?next=/x" }],
      active: "p1",
    });
    r.screen.fromWindow("v", { t: "take" });
    // The sidecar is told first (it stops its trace), then the calls are cancelled.
    expect(r.told.at(-1)).toEqual(["screen.lease", { holder: "person" }]);
    expect(cancelled).toBe(1);
    expect(() => r.screen.assertAgentDrives("navigate")).toThrow(/a person is using the screen/);
    r.screen.fromWindow("v", { t: "input", e: { kind: "text", text: "hunter2" } });
    expect(r.told.at(-1)).toEqual(["screen.input", { kind: "text", text: "hunter2" }]);
    r.screen.fromWindow("v", { t: "give", note: "signed in" });
    expect(methods(r.told).slice(-2)).toEqual(["screen.lease", "screen.handback"]);
    expect(() => r.screen.assertAgentDrives("navigate")).not.toThrow();
    // The journal keeps who took it and the hosts, never a path, a query or what was typed.
    expect(r.records).toEqual(["taken:admin.example.com", "given:admin.example.com"]);
    expect(JSON.stringify(r.out)).not.toContain("hunter2");
  });

  test("browser_the_screen_goes_back_to_the_agent_after_the_idle_time", async () => {
    const r = rig({ idleMs: 40 });
    r.screen.fromWindow("v", { t: "watch", profile: "full" });
    r.screen.requested("Sign in to the admin");
    expect(r.out.at(-1)?.msg).toEqual({ t: "handoff", reason: "Sign in to the admin" });
    r.screen.fromWindow("v", { t: "take" });
    expect(r.screen.driver).toBe("person");
    await new Promise((done) => setTimeout(done, 80));
    expect(r.screen.driver).toBe("agent");
    expect(r.records.at(-1)).toBe("timed_out:");
    expect(r.out.map((o) => o.msg)).toContainEqual({ t: "handoff", reason: null });
  });

  test("browser_a_new_process_is_told_who_drives_and_what_is_watched", () => {
    const r = rig();
    r.screen.fromWindow("v", { t: "watch", profile: "full" });
    r.screen.fromWindow("v", { t: "take" });
    const told: [string, unknown][] = [];
    r.screen.attach(undefined);
    expect(r.out.at(-1)?.msg).toMatchObject({ t: "closed" });
    r.screen.attach({ notify: (m, p) => told.push([m, p]) });
    expect(told).toEqual([
      ["screen.cast", { quality: 60, max_width: 1280 }],
      ["screen.lease", { holder: "person" }],
    ]);
  });

  test("browser_a_viewer_that_comes_gets_the_picture_of_a_still_page", () => {
    const r = rig();
    r.screen.fromWindow("a", { t: "watch", profile: "full" });
    r.frame(1);
    r.screen.fromWindow("a", { t: "ack", seq: 1 });
    // A still page sends no new frame: the second window is given the last one.
    r.screen.fromWindow("b", { t: "watch", profile: "full" });
    expect(r.out.filter((o) => o.to === "b").map((o) => o.msg.t)).toEqual(["state", "frame"]);
    // Nobody watches: the picture is not kept.
    r.screen.fromWindow("a", { t: "watch", profile: "off" });
    r.screen.fromWindow("b", { t: "watch", profile: "off" });
    r.screen.fromWindow("c", { t: "watch", profile: "full" });
    expect(r.out.filter((o) => o.to === "c").map((o) => o.msg.t)).toEqual(["state"]);
  });

  test("browser_the_screen_goes_back_when_the_persons_last_window_leaves", () => {
    const r = rig();
    r.screen.fromWindow("v", { t: "watch", profile: "full" });
    r.screen.fromWindow("v", { t: "take" });
    r.screen.fromWindow("v", { t: "watch", profile: "off" });
    expect(r.screen.driver).toBe("agent");
    expect(r.records.at(-1)).toBe("left:");
  });

  test("browser_a_status_line_keeps_the_persons_lease_and_gets_no_picture", () => {
    const r = rig();
    r.screen.fromWindow("line", { t: "watch", profile: "status" });
    r.screen.fromWindow("pane", { t: "watch", profile: "full" });
    r.frame(1);
    r.screen.fromWindow("pane", { t: "take" });
    // The browser's panel is hidden or closed: the window beside the session still shows, so the person still drives.
    r.screen.fromWindow("pane", { t: "watch", profile: "off" });
    expect(r.screen.driver).toBe("person");
    // Its panel opened again gets the picture; the status line never does.
    r.screen.fromWindow("pane2", { t: "watch", profile: "full" });
    expect(r.out.filter((o) => o.to === "line").map((o) => o.msg.t)).toEqual(["state"]);
    r.screen.fromWindow("pane2", { t: "watch", profile: "off" });
    r.screen.fromWindow("line", { t: "watch", profile: "off" });
    expect(r.screen.driver).toBe("agent");
  });
});
