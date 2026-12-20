// TASK-8K3T: the node's sandbox section of the window, as its model says it.
import { describe, expect, test } from "bun:test";
import type { NodeSandboxView } from "@kodel-ai/node-client";
import { compareRows, engineLine, pasted, signInWays } from "../../ui/src/sandbox-settings-model";

const sandbox: NodeSandboxView = {
  mode: "disk",
  available: ["disk", "docker"],
  read_paths: [],
  write_paths: [],
  workspace_paths: [],
  backends: [
    { mode: "none", ok: true },
    { mode: "disk", ok: true, backend: "bwrap" },
    { mode: "docker", ok: false, reason: "Docker does not answer", hint: "start Docker" },
  ],
  engines: [{ engine: "claude", signed_in: false }],
};

describe("TASK-8K3T Node › Sandbox", () => {
  test("t8k3t_compare_says_first_whether_each_mode_works_here", () => {
    const [first] = compareRows(sandbox);
    expect(first?.label).toBe("Works on this machine");
    expect(first?.cells.disk).toBe("Yes, bubblewrap");
    expect(first?.cells.docker).toBe("No: Docker does not answer (start Docker)");
    expect(first?.bad?.docker).toBe(true);
    expect(compareRows(undefined)[0]?.cells.none).toBe("…");
  });

  test("t8k3t_engine_line_in_the_persons_words", () => {
    expect(engineLine({ engine: "claude", signed_in: false }, undefined)).toMatchObject({
      tone: "fail",
      action: "Sign in…",
    });
    expect(
      engineLine({ engine: "codex", signed_in: false }, { engine: "codex", state: "waiting" }).tone,
    ).toBe("wait");
    expect(engineLine({ engine: "codex", signed_in: true }, undefined).action).toBe(
      "Sign in again…",
    );
    expect(signInWays("claude")).toEqual(["token"]);
    expect(signInWays("opencode")).toEqual(["device", "key"]);
    expect(pasted("sk-ant-oat01-abc\n  def")).toBe("sk-ant-oat01-abcdef");
  });
});
