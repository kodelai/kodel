/** Makes the throwaway project of a feed scenario, and the options of its fake `claude`. */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FakeClaudeStreamOptions } from "../../fake-claude-stream";
import type { FeedScenario } from "./types";

export interface ScenarioProjectOptions {
  /** Lines of `.kodel/config.yaml` besides the scenario's own (`worktree: { mode: off }` in a test, say). */
  config?: string[];
}

/** The project config: tasks on, claude as an sdk worker, and what the scenario adds. */
export function scenarioConfig(scenario: FeedScenario, extra: string[] = []): string {
  return `${[
    "version: 1",
    "tasks:",
    "  enabled: true",
    "engines:",
    "  claude: { worker: sdk }",
    ...(scenario.config ?? []),
    ...extra,
  ].join("\n")}\n`;
}

/**
 * Writes the project into `dir` (an empty or missing folder): its files, the config, the pipeline, a git repository
 * with one commit (a pipeline must be committed to be started from the window).
 */
export function writeScenarioProject(
  dir: string,
  scenario: FeedScenario,
  options: ScenarioProjectOptions = {},
): void {
  mkdirSync(dir, { recursive: true });
  const put = (path: string, content: string) => {
    const full = join(dir, path);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content);
  };
  for (const [path, content] of Object.entries(scenario.files)) put(path, content);
  put(".kodel/config.yaml", scenarioConfig(scenario, options.config));
  put(`.kodel/pipelines/${scenario.pipeline.name}.yaml`, scenario.pipeline.yaml);
  put(".gitignore", ".kodel/runs\n.kodel/worktrees\n.kodel/tasks\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: dir, stdio: "ignore" });
  git("init", "-q", "-b", "main");
  git("config", "user.email", "scenario@example.com");
  git("config", "user.name", "Scenario");
  git("add", "-A");
  git("commit", "-q", "-m", `Scenario ${scenario.name}`);
}

/** The fake `claude` that plays the scenario, against the kodel server of its `--mcp-config`. */
export function scenarioFake(
  scenario: FeedScenario,
  options: { dir: string; pace?: number },
): FakeClaudeStreamOptions {
  return {
    dir: options.dir,
    mcp: true,
    ...(options.pace === undefined ? {} : { pace: options.pace }),
    ...(scenario.script.turns === undefined ? {} : { turns: scenario.script.turns }),
    ...(scenario.script.repeat === undefined ? {} : { repeat: scenario.script.repeat }),
    rest: scenario.script.rest,
  };
}
