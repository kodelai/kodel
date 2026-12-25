// TASK-TH8Q: how forwarded ports open from another device. The registry's `forwards:` block, the settings the window
// shows for it (with the limits of a path said wherever it is chosen), the topic an agent reads, and what an agent is
// told when it opens a port: a link the person can follow, and the limits of the node's way.
import { describe, expect, test } from "bun:test";
import {
  type PipelineHost,
  PipelineService,
  type PortForward,
  type PortOpening,
  type RunHandle,
} from "../src";
import { invokeTool, toolsFor } from "../src/mcp";
import {
  DEFAULT_FORWARD_REMOTE,
  forwardRemoteOf,
  PATH_MODE_LIMITS,
  parseForwardPorts,
  parseRegistry,
  registryText,
} from "../src/node";
import { SETTINGS } from "../src/settings";
import { settingsTopic, settingsTopicIndex } from "../src/settings/topics";

const RUN = "r_000000001_abcd";

describe("TASK-TH8Q the node's forwards settings", () => {
  test("th8q_ports_are_ports_and_ranges_split_by_commas_at_most_a_hundred", () => {
    expect(parseForwardPorts("4400-4402")).toEqual([4400, 4401, 4402]);
    expect(parseForwardPorts(" 5000 ")).toEqual([5000]);
    expect(parseForwardPorts("4000-4001, 4200-4201,4300")).toEqual([4000, 4001, 4200, 4201, 4300]);
    // Overlaps count each port once, in order.
    expect(parseForwardPorts("4301,4300-4301")).toEqual([4300, 4301]);
    expect(parseForwardPorts("4000-4059,4100-4139")).toHaveLength(100);
    for (const bad of [
      "",
      "abc",
      "80-90",
      "4419-4400",
      "4000-4100",
      "4400-70000",
      "4400,,4401",
      "4000-4059,4100-4140",
      "4400;4401",
    ]) {
      expect(typeof parseForwardPorts(bad), bad).toBe("string");
    }
  });

  test("th8q_the_port_range_is_shown_only_in_the_mode_ports", () => {
    const remote = SETTINGS.find((d) => d.id === "node.forwards.remote");
    expect(remote?.requires).toEqual({
      when: "ports",
      settings: ["node.forwards.ports"],
      only: true,
    });
  });

  test("th8q_the_registry_keeps_the_block_and_refuses_ports_without_a_range", () => {
    const read = parseRegistry({
      version: 3,
      forwards: { remote: "ports", ports: "4400-4401" },
      projects: [],
    });
    expect(read.forwards).toEqual({ remote: "ports", ports: "4400-4401" });
    // Written back as read.
    expect(parseRegistry(Bun.YAML.parse(registryText(read))).forwards).toEqual(read.forwards);
    expect(() =>
      parseRegistry({ version: 3, forwards: { remote: "ports" }, projects: [] }),
    ).toThrow("forwards.ports");
    expect(() =>
      parseRegistry({ version: 3, forwards: { remote: "path", ports: "80" }, projects: [] }),
    ).toThrow("forwards.ports");
    expect(() =>
      parseRegistry({ version: 3, forwards: { remote: "elsewhere" }, projects: [] }),
    ).toThrow();
  });

  test("th8q_the_default_opens_ports_from_afar_under_a_path", () => {
    expect(DEFAULT_FORWARD_REMOTE).toBe("path");
    expect(forwardRemoteOf(undefined)).toBe("path");
    expect(forwardRemoteOf({ remote: "off" })).toBe("off");
    // `ports` with no range is not a mode that works: nothing opens from afar.
    expect(forwardRemoteOf({ remote: "ports" })).toBe("off");
    expect(forwardRemoteOf({ remote: "ports", ports: "4400" })).toBe("ports");
  });

  test("th8q_the_window_shows_the_limits_of_a_path_where_it_is_chosen", () => {
    const remote = SETTINGS.find((s) => s.id === "node.forwards.remote");
    const ports = SETTINGS.find((s) => s.id === "node.forwards.ports");
    expect(remote?.section).toBe("ports");
    expect(ports?.section).toBe("ports");
    const options = remote?.control.kind === "choice" ? remote.control.options : [];
    expect(options.map((o) => o.value)).toEqual(["off", "path", "ports"]);
    const path = options.find((o) => o.value === "path");
    expect(path?.caveat).toContain("localStorage");
    expect(path?.caveat).toContain("Ports");
    // Only a path has limits to say.
    expect(options.filter((o) => o.caveat !== undefined).map((o) => o.value)).toEqual(["path"]);
    expect(ports?.schema.safeParse("4400-4419").success).toBe(true);
    expect(ports?.schema.safeParse("22").success).toBe(false);
  });

  test("th8q_an_agent_reads_the_limits_of_each_way_in_the_settings_docs", () => {
    expect(settingsTopicIndex().map((t) => t.topic)).toContain("ports");
    const text = settingsTopic("ports") ?? "";
    for (const word of [
      "localStorage",
      "service",
      "relative",
      "node.forwards.ports",
      "tailscale serve",
    ]) {
      expect(text, word).toContain(word);
    }
    // The table of the topic is made from the catalog.
    expect(text).toContain("node.forwards.remote");
  });
});

function hostWith(run: Partial<RunHandle>): PipelineHost {
  return {
    code: true,
    list: async () => ({ pipelines: [], problems: [] }),
    resolve: async () => undefined,
    start: async () => {
      throw new Error("not here");
    },
    open: async (id: string) => (id === RUN ? ({ runId: RUN, ...run } as RunHandle) : undefined),
  };
}

async function opened(opening: PortOpening | undefined): Promise<Record<string, unknown>> {
  const forward = {
    id: "f".repeat(32),
    port: 5173,
    visibility: "owner",
    status: "open",
    created_via: "agent",
  } as PortForward;
  const service = new PipelineService(
    hostWith({
      nextStep: async () => ({}) as never,
      openPort: async () => (opening === undefined ? forward : { ...forward, opening }),
    }),
  );
  await service.nextStep({ run_id: RUN });
  return (await invokeTool(
    service,
    "workspace_open_port",
    { run_id: RUN, port: 5173 },
    toolsFor({ code: true }),
  )) as Record<string, unknown>;
}

describe("TASK-TH8Q what an agent is told when it opens a port", () => {
  test("th8q_the_agent_gives_the_person_a_link_they_can_follow_not_a_command", async () => {
    const url = `https://kodel-box.example.ts.net/fwd/${"f".repeat(32)}`;
    const answer = await opened({ url, remote: "ports" });
    expect(answer.ok).toBe(true);
    expect(String(answer.tell_the_person)).toContain(url);
    expect(String(answer.tell_the_person)).not.toContain("kodel port");
    expect(answer.open).toEqual({ url, from_other_devices: "ports" });
    // The forward is what it was; the opening is said apart.
    expect((answer.forward as Record<string, unknown>).opening).toBeUndefined();
  });

  test("th8q_on_a_path_the_agent_is_told_to_serve_relative_urls_and_how_to_get_more", async () => {
    const answer = await opened({ url: "http://127.0.0.1:4317/fwd/x", remote: "path" });
    const open = answer.open as Record<string, unknown>;
    expect(open.from_other_devices).toBe("path");
    expect(open.limits).toBe(PATH_MODE_LIMITS);
    for (const word of ["localStorage", "relative URLs", "base: './'", "Settings → Ports"]) {
      expect(PATH_MODE_LIMITS, word).toContain(word);
    }
    const off = (await opened({ remote: "off" })).open as Record<string, unknown>;
    expect(String(off.limits)).toContain("desktop app");
    // A node with no window now: the person opens it in Kodel.
    expect(String((await opened({ remote: "off" })).tell_the_person)).toContain(
      "Workspace → Ports → Open",
    );
  });

  test("th8q_the_tool_says_the_limits_of_a_path", () => {
    const tool = toolsFor({ code: true }).find((t) => t.name === "workspace_open_port");
    expect(tool?.description).toContain("open.url");
    expect(tool?.description).toContain("localStorage");
    expect(tool?.description).toContain("base: './'");
  });
});
