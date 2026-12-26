/**
 * TASK-9W9E: a manager of the node answers about the settings from them and proposes a change as a card, with the real
 * `claude`. The unit tests prove what the settings tools answer and what the instructions say; what only a real agent
 * shows is that, asked "do tasks run in isolation?" in a project whose own worktree for each run is off, it reads
 * `settings_docs` / `settings_get` and says it is off, and told "yes, turn it on", it calls `settings_propose_change`
 * (the feed keeps a `ui.show` of `ui://kodel/settings-proposal`) while the project's config stays as it was: nothing is
 * applied until the person accepts the card.
 *
 * The conversation is started as the node starts one (`createNodeManagers`: the holder, the engine over its sdk, the
 * node's manager server `kodel mcp --role manager --node --session-required`), on a state base of its own with one
 * registered project; no node runs and no person's command is run. The holder and the server are the built artifact on
 * Node (`bun run build` runs first), and a holder binds a unix socket: where none can be bound the scenario is skipped
 * with the reason printed. Runs outside the sandbox only (`KODEL_AGENT_TESTS=1`): it needs `claude` signed in.
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { agentProfile } from "../../packages/cli/src/agent-profiles";
import type { Exec } from "../../packages/cli/src/claude-worker";
import { createNodeManagers } from "../../packages/cli/src/manager-engines";
import { execChild } from "../../packages/cli/src/worker-launcher-session";
import {
  addProject,
  managerPlaceInput,
  PipesSessionAdapter,
  readRegistry,
} from "../../packages/local/src";
import type { SessionEvent } from "../../packages/pipeline-core/src";
import {
  agentEnv,
  ENABLED,
  engineLine,
  engineUnderTest,
  MODEL,
  REPO_ROOT,
  sessionEnvOf,
  TURN_TIMEOUT_MS,
} from "./harness";

const ARTIFACT = join(REPO_ROOT, "packages", "cli", "dist", "kodel.js");
const CARD_URI = "ui://kodel/settings-proposal";

/** A folder short enough for a socket name: the test runner's `TMPDIR` on macOS is longer than `sun_path`. */
const shortDir = (prefix: string): string => {
  try {
    return realpathSync(mkdtempSync(join("/tmp", prefix)));
  } catch {
    return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  }
};

async function socketProblem(): Promise<string | undefined> {
  if (process.platform === "win32") return "manager sessions are not supported on Windows";
  const dir = shortDir("kd-mc-bind-");
  try {
    await new Promise<void>((resolve, reject) => {
      const server = createServer();
      server.once("error", reject);
      server.listen(join(dir, "p.sock"), () => server.close(() => resolve()));
    });
    return undefined;
  } catch (error) {
    return `a unix socket cannot be bound here (${(error as Error).message})`;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const definedEnv = (env: Record<string, string | undefined>): Record<string, string> =>
  Object.fromEntries(Object.entries(env).filter((p): p is [string, string] => p[1] !== undefined));

const execIn =
  (env: Record<string, string | undefined>): Exec =>
  (file, args, options) =>
    execChild(file, args, { ...options, env: definedEnv(env) });

/** Why the scenario cannot run here, or nothing. */
async function problem(): Promise<string | undefined> {
  if (!ENABLED) return "KODEL_AGENT_TESTS is not 1";
  const sockets = await socketProblem();
  if (sockets !== undefined) return sockets;
  if (spawnSync("node", ["--version"]).status !== 0) return "node is not on the PATH";
  const probe = mkdtempSync(join(tmpdir(), "kd-mc-probe-"));
  try {
    const found = engineUnderTest("claude", probe);
    if (!found.ok) return found.reason;
    console.log(engineLine(found));
    const auth = await agentProfile("claude")?.authProbe(
      execIn(sessionEnvOf(probe, process.env)),
      Date.now,
    );
    if (auth?.known === true && !auth.loggedIn) return "claude is not signed in";
    return undefined;
  } finally {
    rmSync(probe, { recursive: true, force: true });
  }
}

const SKIPPED = await problem();
if (SKIPPED !== undefined && ENABLED) console.log(`manager settings scenario skipped: ${SKIPPED}`);
const scenario = SKIPPED === undefined ? test : test.skip;

beforeAll(() => {
  if (SKIPPED !== undefined) return;
  const built = spawnSync("bun", ["run", "build"], {
    cwd: REPO_ROOT,
    stdio: "pipe",
    encoding: "utf8",
  });
  if (built.status !== 0) throw new Error(`the build failed: ${built.stdout}${built.stderr}`);
  if (!existsSync(ARTIFACT)) throw new Error(`the build left no ${ARTIFACT}`);
}, 300_000);

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

/** A project of the node whose runs share the checkout (own worktree off), on a state base of its own. */
async function world() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "kodel-ms-")));
  const base = shortDir("kd-ms-");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q");
  git("config", "user.email", "t@example.com");
  git("config", "user.name", "T");
  mkdirSync(join(dir, ".kodel"), { recursive: true });
  writeFileSync(join(dir, ".kodel", "config.yaml"), "version: 1\nworktree:\n  mode: off\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");

  const bin = join(base, "bin");
  const placed = engineUnderTest("claude", bin, process.env, { version: false });
  if (!placed.ok) throw new Error(placed.reason);
  const environment = sessionEnvOf(bin, agentEnv(base));

  await addProject(base, { root: dir, id: "demo", env: environment });
  const config = join(base, "projects", "demo", "config.yaml");
  const self = { exec: "node", args: [ARTIFACT] };
  const sessions = new PipesSessionAdapter({
    base,
    root: managerPlaceInput(base).root,
    baseEnv: environment,
    holder: { exec: "node", args: [ARTIFACT, "session-holder", "holder"] },
    intermediate: { exec: "node", args: [ARTIFACT, "session-holder"] },
    ptyProbe: () => ({ ok: false as const, reason: "a manager needs no terminal" }),
  });
  const managers = createNodeManagers({
    base,
    environment,
    self,
    sessions,
    registry: () => readRegistry(base),
    exec: execIn(environment),
    uuid: randomUUID,
  });
  cleanups.push(async () => {
    for (const entry of await sessions.list().catch(() => [])) {
      await sessions.stop(entry.id).catch(() => {});
      await sessions.remove(entry.id).catch(() => {});
    }
    if (process.env.KODEL_AGENT_KEEP === "1") {
      console.log(`kept for inspection: ${dir} (state: ${base})`);
      return;
    }
    rmSync(dir, { recursive: true, force: true });
    rmSync(base, { recursive: true, force: true });
  });
  return { base, config, managers };
}

/** The events of a conversation from now until its next turn ends (or the time is up). */
async function nextTurn(
  managers: Awaited<ReturnType<typeof world>>["managers"],
  id: string,
  timeoutMs: number,
  act?: () => Promise<void>,
): Promise<SessionEvent[]> {
  const feed = await managers.events(id);
  const seen: SessionEvent[] = [];
  let started = act === undefined;
  try {
    await new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      const done = () => {
        clearTimeout(timer);
        resolve();
      };
      feed.onEvent((event) => {
        if (!started) return;
        seen.push(event);
        if (event.type === "turn.completed") done();
      });
      feed.onEnd(done);
      if (act !== undefined) {
        // what the feed replays of the turns before is passed over: only this turn counts
        setTimeout(() => {
          started = true;
          void act();
        }, 500);
      }
    });
  } finally {
    feed.close();
  }
  return seen;
}

const toolsOf = (events: SessionEvent[]) =>
  events
    .filter((e) => e.type === "tool.started")
    .map((e) => (e as Extract<SessionEvent, { type: "tool.started" }>).name);
const wordsOf = (events: SessionEvent[]) =>
  events
    .filter((e) => e.type === "message.completed")
    .map((e) => (e as Extract<SessionEvent, { type: "message.completed" }>).text)
    .join("\n");

describe("a manager of the node answers from the settings and proposes a change, with a real agent", () => {
  scenario(
    "9w9e_manager_answers_isolation_from_the_settings_and_proposes_a_card",
    async () => {
      const { base, config, managers } = await world();
      const view = await managers.start({
        text: "In project demo, do tasks run in isolation from each other and from my checkout?",
        model: MODEL,
      });
      const first = await nextTurn(managers, view.id, TURN_TIMEOUT_MS);
      const firstTools = toolsOf(first);
      const firstWords = wordsOf(first);
      console.log(
        `settings scenario, turn 1:\ntools: ${firstTools.join(", ")}\nwords:\n${firstWords}`,
      );
      expect(
        first.some((e) => e.type === "turn.completed"),
        "the first turn did not end",
      ).toBe(true);
      expect(
        firstTools.some((t) => /settings_(get|docs)$/.test(t)),
        `the manager did not read the settings: ${firstTools.join(", ")}`,
      ).toBe(true);

      const second = await nextTurn(managers, view.id, TURN_TIMEOUT_MS, () =>
        managers.send(view.id, {
          text: "Yes, turn it on: give each run its own worktree. Propose it.",
        }),
      );
      const shows = second.filter(
        (e): e is Extract<SessionEvent, { type: "ui.show" }> => e.type === "ui.show",
      );
      const secondTools = toolsOf(second);
      const why = `\ntools: ${secondTools.join(", ")}\ncards: ${shows.map((s) => s.uri).join(", ")}\nwords:\n${wordsOf(second)}`;
      console.log(`settings scenario, turn 2:${why}`);
      expect(
        secondTools.some((t) => t.endsWith("settings_propose_change")),
        `no settings_propose_change${why}`,
      ).toBe(true);
      expect(
        shows.some((s) => s.uri === CARD_URI),
        `no card of the settings proposal${why}`,
      ).toBe(true);
      const card = shows.find((s) => s.uri === CARD_URI);
      const rows = JSON.stringify(card?.snapshot ?? {});
      expect(rows, why).toContain("project.worktree.mode");
      // Nothing is applied before the person accepts: the config still says off.
      expect(readFileSync(config, "utf8")).toContain("mode: off");
      expect(existsSync(join(base, "settings", "history.jsonl"))).toBe(false);
    },
    TURN_TIMEOUT_MS * 2 + 120_000,
  );
});
