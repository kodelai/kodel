// TASK-WS: the words of the ports of a workspace in its Workspace window.
import { describe, expect, test } from "bun:test";
import type { ForwardItemView, SettingValueView } from "@kodel-ai/node-client";
import {
  forwardState,
  forwardsOf,
  forwardTitle,
  openerLink,
  ownerLink,
} from "../../ui/src/ports-model";
import { rowShown } from "../../ui/src/settings-form-model";

const f = (over: Partial<ForwardItemView>): ForwardItemView => ({
  id: "a".repeat(32),
  workspace: "w1",
  port: 5173,
  visibility: "owner",
  status: "open",
  created_via: "agent",
  created_at: 1,
  ...over,
});

describe("TASK-WS the ports panel", () => {
  test("tws_a_forward_reads_as_a_dot_and_a_name", () => {
    expect(forwardState(f({}))).toEqual({ tone: "ok", tip: "Running, open to you" });
    expect(forwardState(f({ visibility: "public" })).tip).toContain("anyone");
    expect(forwardState(f({ status: "dead", reason: "nothing listens" }))).toEqual({
      tone: "off",
      tip: "Stopped: nothing listens",
    });
    expect(forwardTitle(f({}))).toBe("Port 5173");
    expect(forwardTitle(f({ label: "Vite" }))).toBe("Vite");
  });

  test("th8q_the_copied_link_of_the_owner_is_the_nodes_opener", () => {
    expect(openerLink("http://box:4317/#/x", "a".repeat(32))).toBe(
      `http://box:4317/fwd/${"a".repeat(32)}`,
    );
    expect(openerLink(undefined, "a")).toBeUndefined();
    expect(openerLink("tauri://localhost", "a")).toBeUndefined();
    // On the node's machine the window's own address opens nowhere else: the node's address, where it knows one.
    const id = "a".repeat(32);
    const served = f({ opener: `https://box.ts.net/fwd/${id}` });
    expect(ownerLink("http://localhost:4317", served)).toBe(`https://box.ts.net/fwd/${id}`);
    expect(ownerLink("http://127.0.0.1:4317", served)).toBe(`https://box.ts.net/fwd/${id}`);
    expect(ownerLink("http://box:4317", served)).toBe(`http://box:4317/fwd/${id}`);
    expect(ownerLink("http://localhost:4317", f({}))).toBe(`http://localhost:4317/fwd/${id}`);
    expect(ownerLink(undefined, served)).toBe(`https://box.ts.net/fwd/${id}`);
  });

  test("tws_the_panel_lists_the_workspaces_own_open_ports_first", () => {
    const list = [
      f({ id: "1", status: "dead" }),
      f({ id: "2" }),
      f({ id: "3", status: "closed" }),
      f({ id: "4", workspace: "w2" }),
    ];
    expect(forwardsOf(list, "w1").map((x) => x.id)).toEqual(["2", "1"]);
    expect(forwardsOf(list, undefined)).toEqual([]);
  });

  test("th8q_the_port_range_row_shows_only_while_the_mode_is_ports", () => {
    const mode = {
      id: "node.forwards.remote",
      value: "path",
      requires: { when: "ports", settings: ["node.forwards.ports"], only: true },
    } as unknown as SettingValueView;
    const range = { id: "node.forwards.ports", value: null } as unknown as SettingValueView;
    const views = [mode, range];
    expect(rowShown(range, views, {})).toBe(false);
    expect(rowShown(range, views, { "node.forwards.remote": "ports" })).toBe(true);
    expect(rowShown(mode, views, {})).toBe(true);
    // A setting another one requires without `only` (the docker image) stays shown.
    const image = { id: "img", value: null } as unknown as SettingValueView;
    const sandbox = {
      id: "sb",
      value: "none",
      requires: { when: "docker", settings: ["img"] },
    } as unknown as SettingValueView;
    expect(rowShown(image, [sandbox, image], {})).toBe(true);
  });
});
