// TASK-8K3T: signing an engine in for the sandbox from the window.
import { describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deviceCodeOf, engineSignInFile } from "@kodel-ai/local";
import { engineSignIn } from "../src/node/engine-sign-in";

const base = () => realpathSync(mkdtempSync(join(tmpdir(), "t8k3t-sign-")));

/** A codex that prints its link and code as `codex login --device-auth` does, then signs in after a moment. */
const fakeCodex =
  (b: string, works = true) =>
  () =>
    spawn(
      process.execPath,
      [
        "-e",
        `process.stdout.write("\\u001b[1mOpen this link\\u001b[0m\\n   https://auth.openai.com/codex/device\\n\\n2. Enter this one-time code\\n   ABCD-EFGHI\\n");
       setTimeout(() => { ${works ? `require("fs").mkdirSync(${JSON.stringify(join(b, "engines", "codex"))}, { recursive: true }); require("fs").writeFileSync(${JSON.stringify(join(b, "engines", "codex", "auth.json"))}, "{}"); process.exit(0);` : "process.exit(1);"} }, 300);`,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

describe("TASK-8K3T engine sign-in from the window", () => {
  test("t8k3t_codex_device_code_parsed", () => {
    expect(
      deviceCodeOf(
        "\u001b[90m1. Open\u001b[0m https://auth.openai.com/codex/device\n2. code \u001b[94mXYZW-12345\u001b[0m",
      ),
    ).toEqual({ url: "https://auth.openai.com/codex/device", code: "XYZW-12345" });
    expect(deviceCodeOf("no code yet")).toBeUndefined();
  });

  test("t8k3t_device_flow_waits_then_done", async () => {
    const b = base();
    const s = engineSignIn({ base: b, env: {}, spawn: fakeCodex(b) });
    const started = await s.start("codex", { method: "device" });
    if (!started.ok) throw new Error(started.message);
    expect(started.flow).toMatchObject({
      state: "waiting",
      code: "ABCD-EFGHI",
      url: "https://auth.openai.com/codex/device",
    });
    await new Promise((r) => setTimeout(r, 800));
    const now = await s.view("codex");
    expect(now.ok ? now.flow.state : "").toBe("done");
  });

  test("t8k3t_device_flow_failure_says_why", async () => {
    const b = base();
    const s = engineSignIn({ base: b, env: {}, spawn: fakeCodex(b, false) });
    await s.start("codex", { method: "device" });
    await new Promise((r) => setTimeout(r, 800));
    const now = await s.view("codex");
    expect(now.ok ? now.flow.state : "").toBe("failed");
  });

  test("t8k3t_claude_token_validated", async () => {
    const b = base();
    const s = engineSignIn({ base: b, env: {} });
    const cut = await s.start("claude", { method: "token", token: "sk-ant-oat01-short" });
    expect(cut.ok).toBe(false);
    const whole = `sk-ant-oat01-${"a".repeat(90)}`;
    const ok = await s.start("claude", {
      method: "token",
      token: `${whole.slice(0, 50)}\n  ${whole.slice(50)}`,
    });
    expect(ok.ok ? ok.flow.state : "").toBe("done");
    expect(readFileSync(engineSignInFile(b, "claude") as string, "utf8").trim()).toBe(whole);
    expect((await s.start("claude", { method: "device" })).ok).toBe(false);
  });

  test("t8k3t_opencode_key_written_to_auth_json", async () => {
    const b = base();
    const file = engineSignInFile(b, "opencode") as string;
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, JSON.stringify({ openai: { type: "oauth", access: "x" } }));
    const s = engineSignIn({ base: b, env: {} });
    const r = await s.start("opencode", {
      method: "key",
      provider: "anthropic",
      key: "sk-ant-api-1",
    });
    expect(r.ok ? r.flow.state : "").toBe("done");
    const all = JSON.parse(readFileSync(file, "utf8"));
    expect(all.anthropic).toEqual({ type: "api", key: "sk-ant-api-1" });
    expect(all.openai.type).toBe("oauth");
    expect((await s.start("opencode", { method: "key", provider: "../x", key: "k" })).ok).toBe(
      false,
    );
    expect(existsSync(file)).toBe(true);
    expect((await s.view("nope")).ok).toBe(false);
  });
});
