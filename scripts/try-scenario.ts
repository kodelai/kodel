#!/usr/bin/env bun
// A scenario of the run feed on an isolated node, with a fake agent in place of claude (a person's command):
//
//   bun scripts/try-scenario.ts <scenario> [--fresh] [--port <n>] [--pace <ms>]
//   bun scripts/try-scenario.ts --list
//
// It makes a throwaway project /tmp/kodel-scenarios/<scenario> (git, the files, `.kodel/config.yaml` with tasks on and
// claude as an sdk worker, the scenario's pipeline), writes the fake `claude` that plays the scenario
// (packages/testkit/src/scenarios/feed, docs/scenarios.md), and starts this worktree's node with scripts/try-node.ts
// with the fakes first on PATH, so the node's background agents are the fake. Once the node has the project it adds the
// scenario's task to it. The person pairs with the printed link and starts the task in the window (board, the task,
// Start). One node serves every scenario started this way; each project gets the fake of its own scenario.
//
// --fresh removes every scenario project and starts the node's state over (try-node --fresh: pair again).
// Neither ~/.kodel nor this repository's .kodel is touched: the state is /tmp/kodel-try/<worktree> (try-node's).
// It runs commands that are a person's (`project add`, `project pause`, `daemon run`) at this terminal, as try-node
// does; an agent does not run this script (AGENTS.md).
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { openTaskService } from "../packages/local/src";
import { writeFakeClaudeStream } from "../packages/testkit/src/fake-claude-stream";
import {
  FEED_SCENARIOS,
  type FeedScenario,
  feedScenario,
  scenarioFake,
  writeScenarioProject,
} from "../packages/testkit/src/scenarios/feed";
import { slug } from "./try-node";

const REPO = resolve(import.meta.dir, "..");
const MAIN = join(REPO, "packages/cli/src/main.ts");
const TRY_NODE = join(REPO, "scripts/try-node.ts");
const HOME = "/tmp/kodel-scenarios";
const FAKES = join(HOME, ".fakes");
const BIN = join(HOME, "bin");
/** try-node's state folder for this worktree. */
const STATE = join("/tmp/kodel-try", slug(basename(REPO)));
const DEFAULT_PACE = 300;

interface Options {
  scenario: FeedScenario;
  fresh: boolean;
  port?: number;
  pace: number;
}

function list(): string {
  return FEED_SCENARIOS.map((s) => `  ${s.name.padEnd(10)} ${s.title}`).join("\n");
}

function usage(message?: string): never {
  if (message) process.stderr.write(`try-scenario: ${message}\n`);
  process.stderr.write(
    `usage: bun scripts/try-scenario.ts <scenario> [--fresh] [--port <n>] [--pace <ms>]\n\nscenarios:\n${list()}\n`,
  );
  process.exit(2);
}

function parse(argv: string[]): Options {
  let name: string | undefined;
  let fresh = false;
  let port: number | undefined;
  let pace = DEFAULT_PACE;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--list") {
      process.stdout.write(`${list()}\n`);
      process.exit(0);
    } else if (arg === "--fresh") fresh = true;
    else if (arg === "--port") {
      port = Number(argv[++i]);
      if (!Number.isInteger(port) || port < 1 || port > 65535) usage("--port takes a port number");
    } else if (arg === "--pace") {
      pace = Number(argv[++i]);
      if (!Number.isInteger(pace) || pace < 0) usage("--pace takes milliseconds");
    } else if (arg === "-h" || arg === "--help") usage();
    else if (arg.startsWith("-")) usage(`unknown option ${arg}`);
    else if (name === undefined) name = arg;
    else usage(`one scenario at a time (${name}, ${arg})`);
  }
  if (name === undefined) usage("name a scenario");
  const scenario = feedScenario(name);
  if (scenario === undefined) usage(`no scenario "${name}"`);
  return { scenario, fresh, ...(port === undefined ? {} : { port }), pace };
}

/**
 * The `claude` the node finds first on PATH: it starts the fake of the scenario whose project the agent works in (the
 * main repository of a worktree too), and the last one written for a probe from anywhere else.
 */
function writeDispatcher(): void {
  mkdirSync(BIN, { recursive: true });
  const path = join(BIN, "claude");
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      `fakes='${FAKES}'`,
      "common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null)",
      'name=""',
      'if [ -n "$common" ]; then name=$(basename "$(dirname "$common")"); fi',
      'if [ -z "$name" ] || [ ! -x "$fakes/$name/claude" ]; then name=$(cat "$fakes/.last" 2>/dev/null); fi',
      'exec "$fakes/$name/claude" "$@"',
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
}

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

/**
 * The scenarios' folder is ours alone: its `bin` goes first on PATH with no sandbox, so a folder another user made
 * (or one others may write into) would run their program as us. Made 0700; refused when it is not ours.
 */
function ownHome(): string | undefined {
  mkdirSync(HOME, { recursive: true, mode: 0o700 });
  const st = statSync(HOME);
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return `${HOME} belongs to another user`;
  if ((st.mode & 0o022) !== 0)
    return `${HOME} may be written by others (mode ${(st.mode & 0o777).toString(8)})`;
  return undefined;
}

async function main(): Promise<number> {
  const options = parse(process.argv.slice(2));
  const { scenario } = options;
  const project = join(HOME, scenario.name);
  // try-node --fresh removes its state too; done here first, so the old registry is not taken for the new one.
  if (options.fresh) {
    rmSync(HOME, { recursive: true, force: true });
    rmSync(STATE, { recursive: true, force: true });
  }

  const unsafe = ownHome();
  if (unsafe !== undefined) {
    process.stderr.write(`try-scenario: ${unsafe}; remove it or make it yours (mode 700)\n`);
    return 1;
  }

  const made = !existsSync(join(project, ".git"));
  if (made) writeScenarioProject(project, scenario);

  // The fake of this scenario, written again each time (its log and its marks start empty).
  const fakeDir = join(FAKES, scenario.name);
  rmSync(fakeDir, { recursive: true, force: true });
  const fake = writeFakeClaudeStream(scenarioFake(scenario, { dir: fakeDir, pace: options.pace }));
  writeFileSync(join(FAKES, ".last"), `${scenario.name}\n`);
  writeDispatcher();

  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${BIN}:${process.env.PATH ?? ""}`,
    KODEL_STATE_DIR: STATE,
    // The fake needs no sign-in of claude, which an agent's OS sandbox asks for (docs/sandbox.md); a stand of the
    // person's choosing still can set another mode.
    KODEL_SANDBOX: process.env.KODEL_SANDBOX ?? "none",
  };
  delete env.KODEL_ENGINE;
  const registry = join(STATE, "projects.yaml");
  const registered = () =>
    existsSync(registry) &&
    readFileSync(registry, "utf8").includes(`kodel-scenarios/${scenario.name}`);

  // try-node registers the project it is given only into a new state; into a kept one this script adds it.
  if (!options.fresh && existsSync(registry) && !registered()) {
    const kodel = (args: string[]) =>
      spawnSync("bun", [MAIN, ...args], { cwd: project, env, stdio: "inherit" }).status;
    // The id try-node gives a project it registers: the folder's name.
    if (kodel(["project", "add", "--id", slug(scenario.name)]) !== 0) return 1;
    if (kodel(["project", "pause", slug(scenario.name)]) !== 0) return 1;
  }

  process.stdout.write(
    [
      `scenario   ${scenario.name}: ${scenario.title}`,
      `project    ${project}${made ? " (new)" : " (kept)"}`,
      `fake       ${fake.program} (log ${join(fakeDir, "fake-claude-stream.log")}, pace ${options.pace} ms)`,
      "",
    ].join("\n"),
  );

  const node = spawn(
    "bun",
    [
      TRY_NODE,
      "--project",
      project,
      ...(options.fresh ? ["--fresh"] : []),
      ...(options.port === undefined ? [] : ["--port", String(options.port)]),
    ],
    { env, stdio: "inherit" },
  );
  process.on("SIGINT", () => undefined);
  process.on("SIGTERM", () => node.kill("SIGTERM"));
  const exited = new Promise<number>((done) => node.on("exit", (code) => done(code ?? 0)));

  // The task, once the node has the project (the tasks are kept under the node's state).
  let ready = false;
  for (let i = 0; i < 600 && node.exitCode === null; i++) {
    if (registered()) {
      ready = true;
      break;
    }
    await sleep(100);
  }
  if (ready) {
    try {
      const opened = await openTaskService({ storeRoot: join(project, ".kodel"), env });
      const created = (await opened.service.create(scenario.task)) as {
        ok: boolean;
        key?: string;
        task?: { key?: string };
        message?: string;
      };
      const key = created.key ?? created.task?.key ?? "(see the board)";
      process.stdout.write(
        [
          "",
          `task       ${key}: ${scenario.task.title}`,
          "",
          "In the window (the pairing link is above):",
          ...scenario.guide.map((line, i) => `  ${i + 1}. ${line}`),
          "",
        ].join("\n"),
      );
      if (!created.ok)
        process.stderr.write(`try-scenario: the task was not made: ${created.message ?? ""}\n`);
    } catch (error) {
      process.stderr.write(`try-scenario: the task was not made: ${(error as Error).message}\n`);
    }
  } else if (node.exitCode === null) {
    process.stderr.write("try-scenario: the node did not register the project within a minute\n");
  }
  const code = await exited;
  // The node's background agents run in processes of their own and may outlive it.
  process.stdout.write(
    `\nThe stand stopped. Agents it started may still run: ${join(STATE, "kodel")} agent ls\n`,
  );
  return code;
}

if (import.meta.main) process.exit(await main());
