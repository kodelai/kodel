/**
 * One call of the Dispatcher's engine (TASK-NBWQ). Unlike the analyzer's, it reads no code: the engine runs in an empty
 * folder of its own, with no tool it could use there (claude gets none; codex a read-only sandbox of an empty folder;
 * opencode the analyzer's config that denies edits, shell and the web), no MCP server and no settings of the project.
 * The environment is the analyzer's: allowed variables and the engine's own sign-in, never the node's keys.
 *
 * What the engine answers is untrusted: the caller checks it outside the model (`checkDispatchAnswer`). Here it is only
 * read: a call counts when the engine says it finished without an error and left a text.
 */
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ProcessSandbox, redactText } from "@kodel-ai/pipeline-core";
import type { AnalysisUsage } from "@kodel-ai/pipeline-core/analysis";
import type { DispatcherEngine } from "@kodel-ai/pipeline-core/queue";
import {
  analyzerEnv,
  claudeAnswer,
  OPENCODE_ANALYZER_CONFIG,
  opencodeAnswer,
} from "../analysis/runner";
import { runCommand } from "../command";
import { extractUsage, MAX_REVIEW_OUTPUT_BYTES } from "../reviewer";

export const DISPATCHER_TIMEOUT_MS = 300_000;
const ANSWER_MAX_BYTES = 256 * 1024;

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

export type DispatcherCallResult =
  | { outcome: "done"; text: string; usage?: AnalysisUsage; ms: number }
  | { outcome: "failed"; problem: string; usage?: AnalysisUsage; ms: number }
  | { outcome: "stopped"; ms: number };

export interface DispatcherCallInput {
  stateBase: string;
  engine: DispatcherEngine;
  model?: string;
  effort?: string;
  /** The whole prompt (`dispatchPrompt`). */
  prompt: string;
  env: Record<string, string | undefined>;
  sandbox?: () => ProcessSandbox | undefined;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** The shell command of one call, in its empty folder. */
export function dispatcherCommand(
  engine: DispatcherEngine,
  files: { prompt: string; out: string },
  model?: string,
  effort?: string,
): string {
  switch (engine) {
    case "claude":
      return (
        `claude -p --output-format json --strict-mcp-config --mcp-config '{"mcpServers":{}}'` +
        ` --setting-sources user --tools "" --max-turns 2` +
        (model === undefined ? "" : ` --model ${quote(model)}`) +
        (effort === undefined ? "" : ` --effort ${quote(effort)}`) +
        ` < ${quote(files.prompt)}`
      );
    case "codex":
      return (
        `codex exec --sandbox read-only --skip-git-repo-check --ephemeral --ignore-rules -c 'mcp_servers={}'` +
        (effort === undefined ? "" : ` -c ${quote(`model_reasoning_effort="${effort}"`)}`) +
        (model === undefined ? "" : ` --model ${quote(model)}`) +
        ` -o ${quote(files.out)} - < ${quote(files.prompt)}`
      );
    case "opencode": {
      const named =
        model === undefined ? undefined : effort === undefined ? model : `${model}#${effort}`;
      return (
        `opencode run --standalone --agent plan --format json --file ${quote(files.prompt)}` +
        (named === undefined ? "" : ` --model ${quote(named)}`) +
        ` ${quote("Follow the instructions in the attached file.")}`
      );
    }
  }
}

async function readAnswer(file: string): Promise<string> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile() || info.size > ANSWER_MAX_BYTES) return "";
    return await handle.readFile("utf8");
  } catch {
    return "";
  } finally {
    await handle?.close();
  }
}

export async function callDispatcher(input: DispatcherCallInput): Promise<DispatcherCallResult> {
  const started = Date.now();
  const ms = () => Date.now() - started;
  const folder = await mkdtemp(join(tmpdir(), "kodel-dispatch-"));
  try {
    const files = { prompt: "prompt.md", out: "answer.md" };
    await writeFile(join(folder, files.prompt), input.prompt, { flag: "wx", mode: 0o600 });
    let opencodeConfig: string | undefined;
    if (input.engine === "opencode") {
      opencodeConfig = join(folder, "config");
      await mkdir(join(opencodeConfig, "opencode"), { recursive: true });
      await writeFile(
        join(opencodeConfig, "opencode", "opencode.json"),
        JSON.stringify(OPENCODE_ANALYZER_CONFIG),
        { flag: "wx" },
      );
    }
    let sandbox: ProcessSandbox | undefined;
    try {
      sandbox = input.sandbox?.();
    } catch (error) {
      return {
        outcome: "failed",
        problem: `the sandbox is unavailable: ${(error as Error).message}`,
        ms: ms(),
      };
    }
    const result = await runCommand(
      dispatcherCommand(input.engine, files, input.model, input.effort),
      {
        cwd: folder,
        timeoutMs: input.timeoutMs ?? DISPATCHER_TIMEOUT_MS,
        maxTailBytes: MAX_REVIEW_OUTPUT_BYTES,
        env: analyzerEnv(input.engine, input.env, input.stateBase, opencodeConfig),
        inheritEnv: false,
        ...(input.signal === undefined ? {} : { signal: input.signal }),
        ...(sandbox === undefined
          ? {}
          : {
              sandbox: () => ({
                sandbox: sandbox as ProcessSandbox,
                area: folder,
                engine: input.engine,
              }),
            }),
      },
    );
    if (result.aborted) return { outcome: "stopped", ms: ms() };
    const usage = extractUsage(result.tail);
    const withUsage = usage === undefined ? {} : { usage };
    if (result.timedOut) {
      return { outcome: "failed", problem: "the dispatcher timed out", ...withUsage, ms: ms() };
    }
    const answer =
      input.engine === "codex"
        ? result.exit !== 0
          ? {
              ok: false as const,
              problem: `codex exited with ${result.exit}: ${redactText(result.tail).slice(-400)}`,
            }
          : { ok: true as const, text: await readAnswer(join(folder, files.out)) }
        : input.engine === "claude"
          ? claudeAnswer(result.tail, result.exit, result.truncated)
          : opencodeAnswer(result.tail, result.exit);
    if (!answer.ok)
      return { outcome: "failed", problem: redactText(answer.problem), ...withUsage, ms: ms() };
    const text = answer.text.trim();
    if (text === "")
      return {
        outcome: "failed",
        problem: "the engine answered with no text",
        ...withUsage,
        ms: ms(),
      };
    return { outcome: "done", text: redactText(text), ...withUsage, ms: ms() };
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}
