/**
 * The window's sign-in of an engine for the sandbox (TASK-8K3T, `docs/sandbox.md`): what `kodel agent login` does, as
 * calls a person makes from a paired device. A device code runs the engine's own login as a child of the node and
 * shows its link and code; the node watches the engine's sign-in file and says when it is there. A token (claude) or
 * a key (a provider of opencode) is kept at once. One flow per engine at a time; a new one ends the one before.
 */
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import {
  deviceCodeOf,
  deviceLogin,
  engineHomeOf,
  engineSignedIn,
  SANDBOX_ENGINES,
  writeClaudeToken,
  writeOpencodeKey,
} from "@kodel-ai/local";
import type { EngineSignInView } from "@kodel-ai/node-client";
import type { AdminResult } from "../web/admin";

/** A device code lives this long at codex and OpenAI. */
export const DEVICE_FLOW_MS = 15 * 60_000;
/** How long a start waits for the link and the code before it answers. */
const CODE_WAIT_MS = 20_000;

export type EngineSignInInput =
  | { method: "device" }
  | { method: "token"; token: string }
  | { method: "key"; provider: string; key: string };

export interface EngineSignIn {
  start(engine: string, input: EngineSignInInput): Promise<AdminResult<{ flow: EngineSignInView }>>;
  view(engine: string): Promise<AdminResult<{ flow: EngineSignInView }>>;
  cancel(engine: string): Promise<AdminResult<{ flow: EngineSignInView }>>;
}

export interface EngineSignInOptions {
  base: string;
  env: Record<string, string | undefined>;
  now?: () => number;
  /** Starts the engine's login (tests replace it). */
  spawn?: (argv: string[], env: Record<string, string | undefined>) => ChildProcess;
  /** After a sign-in is kept: the node's redaction takes the token at once. */
  secretsChanged?: () => Promise<void>;
}

interface Flow {
  view: EngineSignInView;
  child?: ChildProcess;
  timer?: ReturnType<typeof setTimeout>;
}

const refused = (status: number, code: string, message: string) => ({
  ok: false as const,
  status,
  code,
  message,
});

export function engineSignIn(options: EngineSignInOptions): EngineSignIn {
  const now = options.now ?? (() => Date.now());
  const flows = new Map<string, Flow>();
  const start =
    options.spawn ??
    ((argv: string[], env: Record<string, string | undefined>) =>
      spawn(argv[0] as string, argv.slice(1), { env, stdio: ["ignore", "pipe", "pipe"] }));

  const known = (engine: string) => (SANDBOX_ENGINES as readonly string[]).includes(engine);
  const end = (flow: Flow) => {
    if (flow.timer !== undefined) clearTimeout(flow.timer);
    if (flow.child !== undefined && flow.child.exitCode === null) flow.child.kill("SIGTERM");
  };
  const signedIn = (engine: string) => engineSignedIn(options.base, engine, {});
  const current = (engine: string): EngineSignInView => {
    const flow = flows.get(engine);
    if (flow !== undefined) return { ...flow.view };
    return { engine, state: signedIn(engine) ? "done" : "none" };
  };

  const device = async (engine: string): Promise<AdminResult<{ flow: EngineSignInView }>> => {
    const login = deviceLogin(options.base, engine);
    if (login === undefined) {
      return refused(
        422,
        "no_device_sign_in",
        `${engine} has no sign-in by a device code: paste its token`,
      );
    }
    mkdirSync(engineHomeOf(options.base, engine), { recursive: true, mode: 0o700 });
    const flow: Flow = { view: { engine, state: "starting" } };
    flows.set(engine, flow);
    let output = "";
    let child: ChildProcess;
    try {
      child = start(login.argv, { ...options.env, ...login.env });
    } catch (error) {
      flow.view = {
        engine,
        state: "failed",
        message: `${login.argv[0]} could not start: ${(error as Error).message}`,
      };
      return { ok: true, flow: { ...flow.view } };
    }
    flow.child = child;
    const shown = new Promise<void>((resolve) => {
      const take = (chunk: Buffer) => {
        output = (output + chunk.toString("utf8")).slice(-16_000);
        const found = deviceCodeOf(output);
        if (found !== undefined && flow.view.state === "starting") {
          flow.view = {
            engine,
            state: "waiting",
            url: found.url,
            code: found.code,
            expires_at: now() + DEVICE_FLOW_MS,
          };
          resolve();
        }
      };
      child.stdout?.on("data", take);
      child.stderr?.on("data", take);
      child.on("error", (error) => {
        flow.view = {
          engine,
          state: "failed",
          message: `${login.argv[0]} could not start: ${error.message}`,
        };
        resolve();
      });
      child.on("exit", (code) => {
        if (flows.get(engine) !== flow) return resolve();
        if (flow.timer !== undefined) clearTimeout(flow.timer);
        if (signedIn(engine) && code === 0) {
          flow.view = { engine, state: "done" };
          void options.secretsChanged?.();
        } else if (flow.view.state !== "expired" && flow.view.state !== "cancelled") {
          const said = output.replace(/\s+/g, " ").trim().slice(-300);
          flow.view = {
            engine,
            state: "failed",
            message: `${login.argv.slice(0, 3).join(" ")} ended (exit ${code})${said === "" ? "" : `: ${said}`}`,
          };
        }
        resolve();
      });
      setTimeout(resolve, CODE_WAIT_MS).unref();
    });
    flow.timer = setTimeout(() => {
      if (flows.get(engine) !== flow || flow.view.state !== "waiting") return;
      flow.view = { engine, state: "expired", message: "the code expired: start again" };
      end(flow);
    }, DEVICE_FLOW_MS);
    flow.timer.unref();
    await shown;
    return { ok: true, flow: { ...flow.view } };
  };

  return {
    async start(engine, input) {
      if (!known(engine))
        return refused(404, "engine_not_found", "kodel knows no sign-in of this engine.");
      const before = flows.get(engine);
      if (before !== undefined) {
        end(before);
        flows.delete(engine);
      }
      try {
        if (input.method === "device") return await device(engine);
        if (input.method === "token") {
          if (engine !== "claude")
            return refused(422, "bad_request", `${engine} is not signed in by a token`);
          writeClaudeToken(options.base, input.token);
        } else {
          if (engine !== "opencode")
            return refused(422, "bad_request", `${engine} is not signed in by a key`);
          writeOpencodeKey(options.base, input.provider, input.key);
        }
      } catch (error) {
        return refused(422, "sign_in_refused", (error as Error).message);
      }
      await options.secretsChanged?.();
      return { ok: true, flow: { engine, state: "done" } };
    },
    async view(engine) {
      if (!known(engine))
        return refused(404, "engine_not_found", "kodel knows no sign-in of this engine.");
      return { ok: true, flow: current(engine) };
    },
    async cancel(engine) {
      if (!known(engine))
        return refused(404, "engine_not_found", "kodel knows no sign-in of this engine.");
      const flow = flows.get(engine);
      if (flow !== undefined) {
        flow.view = { engine, state: "cancelled" };
        end(flow);
        flows.delete(engine);
      }
      return { ok: true, flow: current(engine) };
    },
  };
}
