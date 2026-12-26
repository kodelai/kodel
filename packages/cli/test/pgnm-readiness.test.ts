/**
 * The readiness of a node asks each thing once and side by side (TASK-PGNM): the machine's probes run at once, an
 * unattended preflight takes the engine's answers the machine has just had, and git's reach of a repository that
 * answered is kept for a minute while a problem is asked again.
 */
import { describe, expect, test } from "bun:test";
import type { EngineView } from "@kodel-ai/node-client";
import { TOOLS } from "@kodel-ai/pipeline-core/mcp";
import { ScriptedSessionAdapter } from "../../testkit/src/engine-fakes";
import type { Exec } from "../src/claude-worker";
import type { GitAnswer, GitRun } from "../src/node/project-admin";
import {
  checkMachine,
  createReadiness,
  REACH_KEPT_MS,
  type ReadinessOptions,
} from "../src/node/readiness";
import {
  createSessionWorkerLauncher,
  keptProbes,
  PROBE_KEPT_MS,
} from "../src/worker-launcher-session";

const ok = (stdout = ""): GitAnswer => ({ kind: "exit", code: 0, stdout, stderr: "" });
const CLAUDE: EngineView = {
  name: "claude",
  found: true,
  path: "/usr/bin/claude",
  version: "2.1.335",
};
const CODEX: EngineView = { name: "codex", found: true, path: "/usr/bin/codex", version: "0.80.0" };

/** Resolves once `count` callers have arrived: a caller that waits for the others hangs if they run one by one. */
function meeting(count: number) {
  let arrived = 0;
  let open: () => void = () => undefined;
  const all = new Promise<void>((resolve) => {
    open = resolve;
  });
  return () => {
    arrived++;
    if (arrived === count) open();
    return all;
  };
}

const within = <T>(ms: number, work: Promise<T>): Promise<T> =>
  Promise.race([
    work,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("one after another")), ms)),
  ]);

/** claude's and codex's sign-in probes, counted; both signed in. */
function signedIn(calls: string[][], meet?: () => Promise<void>): Exec {
  return async (file, args) => {
    calls.push([file, ...args]);
    await meet?.();
    return file === "claude"
      ? { stdout: `{"loggedIn":true}\n`, stderr: "", code: 0 }
      : { stdout: "Logged in using ChatGPT\n", stderr: "", code: 0 };
  };
}

function options(over: Partial<ReadinessOptions> = {}): ReadinessOptions {
  return {
    platform: "linux",
    environment: { HOME: "/home/kodel", PATH: "/usr/bin" },
    projects: async () => [],
    probe: async () => [CLAUDE],
    exec: signedIn([]),
    git: async () => ok("git version 2.43.0\n"),
    remoteOf: async () => ({ url: "git@github.com:acme/app.git" }),
    readText: async () => undefined,
    now: () => 1_000,
    ...over,
  };
}

describe("pgnm the readiness asks each thing once, side by side", () => {
  test("pgnm_machine_probes_run_side_by_side", async () => {
    // git's version and the engines' versions wait for each other; so do the two engines' sign-ins.
    const versions = meeting(2);
    const signIns = meeting(2);
    const calls: string[][] = [];
    const machine = await within(
      2_000,
      checkMachine(
        options({
          git: async () => {
            await versions();
            return ok("git version 2.43.0\n");
          },
          probe: async () => {
            await versions();
            return [CLAUDE, CODEX];
          },
          exec: signedIn(calls, signIns),
        }),
      ),
    );
    const items = machine.groups.flatMap((g) => g.items);
    expect(items.map((i) => i.id)).toEqual([
      "platform",
      "git",
      "engine:claude",
      "signed_in:claude",
      "engine:codex",
      "signed_in:codex",
    ]);
    expect(items.find((i) => i.id === "signed_in:codex")?.state).toBe("ok");
    expect(calls.map((c) => c[0])).toEqual(["claude", "codex"]);
  });

  test("pgnm_an_unattended_preflight_does_not_ask_the_engine_again", async () => {
    const calls: string[][] = [];
    const exec = signedIn(calls);
    await checkMachine(options({ exec }));
    expect(calls).toEqual([["claude", "auth", "status", "--json"]]);
    const launcher = createSessionWorkerLauncher({
      adapter: new ScriptedSessionAdapter(),
      self: { exec: "/usr/local/bin/node", args: ["/opt/kodel/dist/kodel.js"] },
      root: "/proj",
      stateBase: "/home/u/.kodel",
      environment: { PATH: "/usr/bin", HOME: "/home/u" },
      rules: [],
      servedTools: TOOLS.map((t) => t.name),
      which: async (name) => (name === "claude" ? "/usr/bin/claude" : undefined),
      exec,
      platform: "linux",
      clock: () => 1_000,
      uuid: () => "7f3b2a9c-1d4e-4f6a-9b8c-0d1e2f3a4b5c",
      engines: async () => ({ ok: true, engines: { claude: { worker: "print" } } }),
    });
    const check = { dialog: false, taskLink: true, pipelines: 1 };
    expect(await launcher.preflight({ ...check, unattended: true })).toEqual({ ok: true });
    expect(calls).toHaveLength(1);
    // A start a person watches asks the engine itself.
    expect(await launcher.preflight(check)).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  test("pgnm_a_probe_answer_is_shared_for_its_time_and_a_failed_one_never", async () => {
    let clock = 0;
    let answer: { stdout: string; stderr: string; code: number | null } = {
      stdout: "2.1.335\n",
      stderr: "",
      code: 0,
    };
    let runs = 0;
    const exec: Exec = async () => {
      runs++;
      return answer;
    };
    const probe = keptProbes(exec, () => clock);
    await probe("claude", ["--version"], { timeoutMs: 5_000 });
    await probe("claude", ["--version"], { timeoutMs: 5_000 });
    expect(runs).toBe(1);
    // Another command, or one with its own environment, is its own answer.
    await probe("claude", ["auth", "status", "--json"], { timeoutMs: 5_000 });
    await probe("claude", ["--version"], { timeoutMs: 5_000, env: { HOME: "/x" } });
    expect(runs).toBe(3);
    clock += PROBE_KEPT_MS;
    answer = { stdout: "", stderr: "", code: null };
    await probe("claude", ["--version"], { timeoutMs: 5_000 });
    // It came late: the next caller asks again.
    await Promise.resolve();
    await probe("claude", ["--version"], { timeoutMs: 5_000 });
    expect(runs).toBe(5);
    // A refusal (not signed in) is not shared either: a sign-in made since is seen by the next caller.
    clock += PROBE_KEPT_MS;
    answer = { stdout: "", stderr: "not signed in", code: 1 };
    await probe("claude", ["auth", "status", "--json"], { timeoutMs: 5_000 });
    await Promise.resolve();
    await probe("claude", ["auth", "status", "--json"], { timeoutMs: 5_000 });
    expect(runs).toBe(7);
  });

  test("pgnm_git_reach_is_kept_when_it_answered_and_asked_again_when_it_did_not", async () => {
    let clock = 1_000;
    let reach: GitAnswer = ok("abc\tHEAD\n");
    let asked = 0;
    const git: GitRun = async (args) => {
      if (args[0] === "--version") return ok("git version 2.43.0\n");
      asked++;
      return reach;
    };
    const readiness = createReadiness(
      options({
        now: () => clock,
        git,
        projects: async () => [
          {
            id: "app",
            open: async () => ({
              root: "/srv/app",
              worktreesDir: "/srv/app/.kodel/worktrees",
              preflight: async () => ({ ok: true }),
            }),
          },
        ],
      }),
    );
    const repo = async () =>
      (await readiness.project("app"))?.items.find((i) => i.id === "repo:app")?.state;
    expect(await repo()).toBe("ok");
    // Past the time a whole answer is kept, the reach that answered is still taken as it was.
    clock += 11_000;
    reach = { kind: "exit", code: 128, stdout: "", stderr: "fatal: Could not read from remote" };
    expect(await repo()).toBe("ok");
    expect(asked).toBe(1);
    clock += REACH_KEPT_MS;
    expect(await repo()).toBe("problem");
    // A problem is asked again at the next check.
    clock += 11_000;
    reach = ok("abc\tHEAD\n");
    expect(await repo()).toBe("ok");
    expect(asked).toBe(3);
  });
});
