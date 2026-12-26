/**
 * One call of the analyzer's agent on one task (TASK-JVAR). Like the reviewer of an agent check, the engine reads a
 * copy of the project's tree (no `.git`, no `.kodel`, no MCP or agent settings of the project), with only the tools
 * that read, and its last message is the analysis. Unlike it, the node starts it, not an agent of a run, so this
 * module also decides what reaches the engine: an environment of allowed variables (never the node's keys or tokens),
 * the engine's own sign-in for the sandbox, and the sandbox told which engine it starts.
 *
 * What the engine answers is untrusted. A call counts only when the engine says it finished without an error and
 * left a text that is not empty and not too long; the text is redacted before anyone keeps it. Whatever else happens
 * is a failure, said as one of two kinds: `engine` (the engine could not work: no sign-in, an API error, it did not
 * start), which is what pauses the analyzer, or `task` (this task could not be read: a time-out, an answer too long).
 */
import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { mkdir, open, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { type ProcessSandbox, redactText } from "@kodel-ai/pipeline-core";
import {
  type AnalysisUsage,
  type AnalyzedTask,
  type AnalyzerEngine,
  type AnalyzerSettings,
  analyzerPrompt,
} from "@kodel-ai/pipeline-core/analysis";
import { runCommand } from "../command";
import { SAFE_CONFIG } from "../git-run";
import { copyOfTree, extractUsage, MAX_REVIEW_OUTPUT_BYTES, REVIEW_DIR } from "../reviewer";
import { engineStartEnv } from "../sandbox/engines";

const run = promisify(execFile);

export const ANALYZER_TIMEOUT_MS = 600_000;
/** The turns of one claude call: enough to find where a change lands, not a run a task's text can stretch. */
export const ANALYZER_MAX_TURNS = 60;
/**
 * opencode's config for a call, kodel's own and no other: no MCP server, no plugin, and of its tools only those that
 * read (its `plan` agent only denies edits). Given in every mode, so the person's global config never loads.
 */
export const OPENCODE_ANALYZER_CONFIG = {
  $schema: "https://opencode.ai/config.json",
  mcp: {},
  plugin: [],
  permission: { edit: "deny", bash: "deny", webfetch: "deny" },
} as const;
/** The longest analysis kept. A longer one is a failure of the task, never cut: a cut text would look whole. */
export const ANALYSIS_TEXT_MAX_BYTES = 256 * 1024;
/** The longest problem kept about a failed call. */
const PROBLEM_MAX = 500;

/** A folder without its trailing slashes; a loop, not a regular expression, whatever the folder's shape. */
const trimSlashes = (folder: string): string => {
  let end = folder.length;
  while (end > 1 && folder[end - 1] === "/") end--;
  return folder.slice(0, end);
};

const quote = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * The shell command of one call: read-only, no MCP server, no settings of the project. `files` are relative to the
 * copy the command runs in.
 */
export function analyzerCommand(
  engine: AnalyzerEngine,
  files: { prompt: string; out: string },
  model?: string,
  effort?: string,
  /** Folders the engine must not read, outside its copy (the home, the state base): denied to claude's tools. */
  closed: readonly string[] = [],
): string {
  switch (engine) {
    case "claude": {
      // `--tools` leaves the engine only these tools (`--allowedTools` would only approve them); a deny of `Read`
      // holds for Grep and Glob too. Without the sandbox they are what keeps it out of the person's files.
      const deny = closed.map((folder) => `Read(/${trimSlashes(folder)}/**)`);
      const settings = JSON.stringify({ permissions: { deny } });
      return (
        `claude -p --output-format json --strict-mcp-config --mcp-config '{"mcpServers":{}}'` +
        ` --setting-sources user --tools Read,Grep,Glob --max-turns ${ANALYZER_MAX_TURNS}` +
        (deny.length === 0 ? "" : ` --settings ${quote(settings)}`) +
        (model === undefined ? "" : ` --model ${quote(model)}`) +
        (effort === undefined ? "" : ` --effort ${quote(effort)}`) +
        ` < ${quote(files.prompt)}`
      );
    }
    case "codex":
      return (
        `codex exec --sandbox read-only --skip-git-repo-check --ephemeral --ignore-rules -c 'mcp_servers={}'` +
        (effort === undefined ? "" : ` -c ${quote(`model_reasoning_effort="${effort}"`)}`) +
        (model === undefined ? "" : ` --model ${quote(model)}`) +
        ` -o ${quote(files.out)} - < ${quote(files.prompt)}`
      );
    case "opencode": {
      // opencode takes an effort only as a variant of a named model (`provider/model#variant`); the settings refuse
      // an effort without one.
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

/** Variables an engine may see; everything else of the node's environment stays out (its keys and tokens). */
const ALLOWED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LOGNAME",
  "SHELL",
  "TMPDIR",
  "TERM",
  "LANG",
  "TZ",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "all_proxy",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "XDG_STATE_HOME",
];

/** The engine's own sign-in, where the person gave it in the environment instead of a sign-in folder. */
const ENGINE_ENV: Readonly<Record<AnalyzerEngine, readonly string[]>> = {
  claude: [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CONFIG_DIR",
  ],
  codex: ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_HOME"],
  opencode: [],
};

/** The environment of one call: the allowed variables of `base`, the engine's sign-in, and nothing else. */
export function analyzerEnv(
  engine: AnalyzerEngine,
  base: Record<string, string | undefined>,
  stateBase: string,
  /** opencode: kodel's config folder for the call (`XDG_CONFIG_HOME` and `OPENCODE_CONFIG` point into it). */
  opencodeConfig?: string,
): Record<string, string> {
  const env: Record<string, string> = {};
  for (const name of [...ALLOWED_ENV, ...ENGINE_ENV[engine]]) {
    const value = base[name];
    if (value !== undefined) env[name] = value;
  }
  for (const name of Object.keys(base)) {
    if (name.startsWith("LC_") && base[name] !== undefined) env[name] = base[name] as string;
  }
  const own: Record<string, string> =
    engine === "opencode" && opencodeConfig !== undefined
      ? {
          XDG_CONFIG_HOME: opencodeConfig,
          OPENCODE_CONFIG: join(opencodeConfig, "opencode", "opencode.json"),
        }
      : {};
  return { ...env, ...own, ...engineStartEnv(stateBase, engine) };
}

/** The commit the agent reads: the remote's default branch when the checkout knows it, else what is checked out. */
export async function analysisCommit(repo: string): Promise<string> {
  for (const ref of ["refs/remotes/origin/HEAD", "HEAD"]) {
    try {
      const { stdout } = await run(
        "git",
        [...SAFE_CONFIG, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`],
        {
          cwd: repo,
        },
      );
      const commit = stdout.trim();
      if (/^[0-9a-f]{40,64}$/.test(commit)) return commit;
    } catch {
      // not this one
    }
  }
  throw new Error("the checkout has no commit to read");
}

export type AnalyzerCallResult =
  | { outcome: "done"; text: string; usage?: AnalysisUsage; commit: string; ms: number }
  | {
      outcome: "failed";
      failure: "engine" | "task";
      problem: string;
      usage?: AnalysisUsage;
      commit?: string;
      ms: number;
    }
  | { outcome: "stopped"; ms: number };

export interface AnalyzerCallInput {
  stateBase: string;
  /** The project's checkout. */
  repo: string;
  settings: AnalyzerSettings;
  task: AnalyzedTask;
  /** The node's environment; only the allowed variables of it reach the engine. */
  env: Record<string, string | undefined>;
  /** The sandbox of the node's agents (`commandSandbox`); none when the person turned it off. */
  sandbox?: () => ProcessSandbox | undefined;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** The commit to read; the default is `analysisCommit(repo)`. */
  commit?: string;
}

/** The end of an engine's output for a problem: redacted whole first, so a secret is not cut out of its pattern. */
const tailOf = (output: string): string => redactText(output).slice(-400);

/**
 * codex's answer file, in a folder the engine's processes may write: only a regular file, never through a link, and
 * at most the length of an analysis.
 */
async function answerFile(
  file: string,
): Promise<{ ok: true; text: string } | { ok: false; problem: string }> {
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    const info = await handle.stat();
    if (!info.isFile()) return { ok: false, problem: "the answer is not a file" };
    if (info.size > ANALYSIS_TEXT_MAX_BYTES) {
      return {
        ok: false,
        problem: `the answer is longer than ${ANALYSIS_TEXT_MAX_BYTES / 1024} KiB`,
      };
    }
    return { ok: true, text: await handle.readFile("utf8") };
  } catch {
    return { ok: true, text: "" };
  } finally {
    await handle?.close();
  }
}

/**
 * What claude is denied outside its copy: the person's home and kodel's state base, and on Linux `/proc` (a process's
 * environment is a file there). A folder that holds the copy is not closed: the copy must stay readable.
 */
export function closedFolders(copy: string, stateBase: string, home: string | undefined): string[] {
  const inside = (folder: string) => copy === folder || copy.startsWith(`${trimSlashes(folder)}/`);
  const folders = [home, stateBase, process.platform === "linux" ? "/proc" : undefined];
  return [
    ...new Set(folders.filter((f): f is string => f !== undefined && f !== "" && !inside(f))),
  ];
}

const problemOf = (text: string): string => {
  const one = redactText(text).replace(/\s+/g, " ").trim();
  return one.length <= PROBLEM_MAX ? one : `${one.slice(0, PROBLEM_MAX - 1)}…`;
};

/** One call of the analyzer's agent on one task. Never throws for what the engine does. */
export async function analyzeTask(input: AnalyzerCallInput): Promise<AnalyzerCallResult> {
  const started = Date.now();
  const ms = () => Date.now() - started;
  const { engine, model, effort, prompt } = input.settings;
  let commit: string;
  let copy: string;
  try {
    commit = input.commit ?? (await analysisCommit(input.repo));
    copy = await copyOfTree(input.repo, `${commit}^{tree}`, input.signal);
  } catch (error) {
    if (input.signal?.aborted) return { outcome: "stopped", ms: ms() };
    return {
      outcome: "failed",
      failure: "engine",
      problem: problemOf(`no copy of the tree: ${(error as Error).message}`),
      ms: ms(),
    };
  }
  try {
    const files = { prompt: `${REVIEW_DIR}/prompt.md`, out: `${REVIEW_DIR}/answer.md` };
    let opencodeConfig: string | undefined;
    try {
      await writeFile(join(copy, files.prompt), analyzerPrompt(prompt, input.task), { flag: "wx" });
      if (engine === "opencode") {
        opencodeConfig = join(copy, REVIEW_DIR, "config");
        await mkdir(join(opencodeConfig, "opencode"), { recursive: true });
        await writeFile(
          join(opencodeConfig, "opencode", "opencode.json"),
          JSON.stringify(OPENCODE_ANALYZER_CONFIG),
          { flag: "wx" },
        );
      }
    } catch (error) {
      return {
        outcome: "failed",
        failure: "engine",
        problem: problemOf(`the prompt cannot be written: ${(error as Error).message}`),
        commit,
        ms: ms(),
      };
    }
    let sandbox: ProcessSandbox | undefined;
    try {
      sandbox = input.sandbox?.();
    } catch (error) {
      return {
        outcome: "failed",
        failure: "engine",
        problem: problemOf(`the sandbox is unavailable: ${(error as Error).message}`),
        commit,
        ms: ms(),
      };
    }
    const closed = closedFolders(copy, input.stateBase, input.env.HOME);
    const result = await runCommand(analyzerCommand(engine, files, model, effort, closed), {
      cwd: copy,
      timeoutMs: input.timeoutMs ?? ANALYZER_TIMEOUT_MS,
      maxTailBytes: MAX_REVIEW_OUTPUT_BYTES,
      env: analyzerEnv(engine, input.env, input.stateBase, opencodeConfig),
      inheritEnv: false,
      ...(input.signal === undefined ? {} : { signal: input.signal }),
      ...(sandbox === undefined ? {} : { sandbox: () => ({ sandbox, area: copy, engine }) }),
    });
    if (result.aborted) return { outcome: "stopped", ms: ms() };
    const usage = extractUsage(result.tail);
    const withUsage = usage === undefined ? {} : { usage };
    if (result.timedOut) {
      const seconds = Math.round((input.timeoutMs ?? ANALYZER_TIMEOUT_MS) / 1000);
      return {
        outcome: "failed",
        failure: "task",
        problem: `timed out after ${seconds} s`,
        ...withUsage,
        commit,
        ms: ms(),
      };
    }
    let answer:
      | { ok: true; text: string }
      | { ok: false; failure: "engine" | "task"; problem: string };
    if (engine === "codex") {
      const read = await answerFile(join(copy, files.out));
      answer =
        result.exit !== 0
          ? {
              ok: false,
              failure: "engine",
              problem: `codex exited with ${result.exit}: ${tailOf(result.tail)}`,
            }
          : read.ok
            ? { ok: true, text: read.text }
            : { ok: false, failure: "task", problem: read.problem };
    } else if (engine === "claude") {
      answer = claudeAnswer(result.tail, result.exit, result.truncated);
    } else {
      answer = opencodeAnswer(result.tail, result.exit);
    }
    if (!answer.ok) {
      return {
        outcome: "failed",
        failure: answer.failure,
        problem: problemOf(answer.problem),
        ...withUsage,
        commit,
        ms: ms(),
      };
    }
    const text = answer.text.trim();
    if (text === "") {
      return {
        outcome: "failed",
        failure: "task",
        problem: "the engine answered with no text",
        ...withUsage,
        commit,
        ms: ms(),
      };
    }
    if (Buffer.byteLength(text) > ANALYSIS_TEXT_MAX_BYTES) {
      return {
        outcome: "failed",
        failure: "task",
        problem: `the answer is longer than ${ANALYSIS_TEXT_MAX_BYTES / 1024} KiB`,
        ...withUsage,
        commit,
        ms: ms(),
      };
    }
    return { outcome: "done", text: redactText(text), ...withUsage, commit, ms: ms() };
  } finally {
    await rm(copy, { recursive: true, force: true });
  }
}

type Answer =
  | { ok: true; text: string }
  | { ok: false; failure: "engine" | "task"; problem: string };

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const jsonLines = (output: string): Record<string, unknown>[] => {
  const out: Record<string, unknown>[] = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const value = record(JSON.parse(trimmed));
      if (value !== undefined) out.push(value);
    } catch {
      // not a line of JSON (stderr shares the output)
    }
  }
  return out;
};

/** claude's one result envelope: a text counts only with `subtype: success` and no `is_error`. */
export function claudeAnswer(output: string, exit: number, truncated: boolean): Answer {
  const envelope = jsonLines(output)
    .reverse()
    .find((value) => value.type === "result");
  if (envelope === undefined) {
    if (truncated) return { ok: false, failure: "task", problem: "the answer is too long to read" };
    return {
      ok: false,
      failure: "engine",
      problem: `claude exited with ${exit} and no result: ${tailOf(output)}`,
    };
  }
  const result = typeof envelope.result === "string" ? envelope.result : "";
  if (envelope.subtype === "success" && envelope.is_error !== true && exit === 0)
    return { ok: true, text: result };
  const subtype = typeof envelope.subtype === "string" ? envelope.subtype : "error";
  const why = result === "" ? subtype : result;
  // Out of turns or a prompt too long is about this task; an API or sign-in error is the engine's.
  const task = subtype === "error_max_turns" || /prompt is too long/i.test(why);
  return { ok: false, failure: task ? "task" : "engine", problem: `claude: ${why}` };
}

/** opencode's events: the last text part is the answer; an error event is the engine's. */
export function opencodeAnswer(output: string, exit: number): Answer {
  const events = jsonLines(output);
  const error = events.find((event) => event.type === "error");
  if (error !== undefined) {
    const detail = record(error.error);
    const message =
      typeof detail?.message === "string"
        ? detail.message
        : typeof record(detail?.data)?.message === "string"
          ? (record(detail?.data)?.message as string)
          : JSON.stringify(error).slice(0, 400);
    return { ok: false, failure: "engine", problem: `opencode: ${message}` };
  }
  if (exit !== 0)
    return {
      ok: false,
      failure: "engine",
      problem: `opencode exited with ${exit}: ${tailOf(output)}`,
    };
  let text: string | undefined;
  for (const event of events) {
    const part = record(event.part);
    if ((event.type === "text" || part?.type === "text") && typeof part?.text === "string")
      text = part.text;
  }
  return text === undefined
    ? { ok: false, failure: "task", problem: "opencode answered with no text" }
    : { ok: true, text };
}
