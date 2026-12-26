/**
 * A scripted fake `claude` that speaks stream-json (TASK-FHXB): a program that stands for `claude -p --input-format
 * stream-json --output-format stream-json`, for the tests that drive an sdk session through the real adapter, the
 * real holder or the built kodel, and for the scenarios of the run feed (TASK-PSJR, `docs/scenarios.md`). It is
 * written to a folder under the engine's own name, so a launcher finds it on `PATH` and starts it with the argv of the
 * real profile; it runs on plain Node.
 *
 * What it does: it answers the probes (`--version`, `auth status --json`); started as an sdk worker it logs its
 * start (argv, conversation, permission mode, model, the marks of its environment), answers `initialize` with its
 * version, and plays one scripted turn for each user message it reads, the way claude writes them: `system/init`,
 * partial text (`stream_event`), `assistant` and `user` messages with tool calls and results, `rate_limit_event`,
 * then a `result`. Which turn a message gets: the first turn of `turns` not played yet whose `match` (a regular
 * expression) matches the message, then the first of `repeat` that matches, then `rest`. A turn can:
 *
 * - `say` text (two partial pieces, or pieces of a few words when a `pace` is set, then the whole message);
 * - call a tool (`tool`), or a kodel tool (`kodel`): with `mcp: true` the call goes to the kodel server of its
 *   `--mcp-config`, for real; `$RUN` in the arguments is the run id the turn's message names (or the last one named),
 *   `$MESSAGE` the message, `$STEP` the step being worked;
 * - run a real command (`sh`), write (`write`) or edit (`edit`) a real file in the step's workdir, shown as the tool
 *   calls claude makes for them;
 * - start a `subagent` (a `Task` call whose steps carry `parent_tool_use_id`);
 * - `drive` the run: `pipeline_next_step`, then for each step handed out its playbook (`nodes`) or `do`, and
 *   `pipeline_complete_step`, until an answer is not a step; open steps of a fork in parallel mode go to one subagent
 *   each (`pipeline_take_step`, the playbook, `pipeline_complete_step` with the claim token), their events
 *   interleaved;
 * - `askPerson` (`pipeline_ask`), `proposeChange` (`pipeline_propose_change`), `report` (`pipeline_report_result`);
 * - `ask` a permission over the protocol (`can_use_tool`), or be refused one (`deny`, as claude reports a tool its
 *   permissions do not allow);
 * - `fail` the turn, `hang` until it is interrupted, `wait`, report `limits`, write an `unknown` event and a broken
 *   line, `exit` (the agent is gone), change the `pace`.
 *
 * Its input closing ends it. Every line it reads is logged (`FakeClaudeStream.events()`).
 */
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { readEventLog } from "./event-log";

/** One question of `askPerson`, as `pipeline_ask` takes it (`docs/questions.md`). */
export interface FakeClaudeQuestion {
  id: string;
  question: string;
  context?: string;
  options: { id: string; label: string; leads_to?: string }[];
  recommendation?: string;
}

/** What the agent does with a step handed to it: the steps, then the hand-in (unless `complete: false`). */
export type FakeClaudePlaybook =
  | FakeClaudeStep[]
  | {
      steps: FakeClaudeStep[];
      /** `false`: the step is left without a hand-in, and the drive stops (the agent ends its turn). */
      complete?: false;
      summary?: string;
      outcome?: string;
    };

export type FakeClaudeStep =
  | { say: string }
  | {
      tool: string;
      input?: Record<string, unknown>;
      output?: string;
      error?: boolean;
      parent?: boolean;
    }
  | { kodel: string; args?: Record<string, unknown>; parent?: boolean }
  | {
      drive: true;
      /** A shell command run in the step's workdir for a step with no playbook. */
      do?: string;
      /**
       * The playbook of each step, by `slug`; `slug#2` is the second attempt only, `slug:answered` (or
       * `slug#2:answered`) the step handed back after the person answered its question, `*` any other step.
       */
      nodes?: Record<string, FakeClaudePlaybook>;
      /** Declares on `pipeline_next_step` that it can start subagents (`subagents: {can: true}`). */
      subagents?: boolean;
    }
  | { ask: string; input?: Record<string, unknown> }
  | { hang: true }
  | { wait: number }
  | { limits: number }
  | { unknown: true }
  | {
      exit: number;
      /** Only the first process that reaches it exits; one started after (a restart) goes on. */
      once?: boolean;
    }
  | { sh: string; description?: string }
  | { write: string; content: string }
  | { edit: string; old: string; new: string }
  | {
      subagent: {
        title: string;
        prompt?: string;
        type?: string;
        steps: FakeClaudeStep[];
        result?: string;
      };
    }
  | { askPerson: { message: string; questions?: FakeClaudeQuestion[] } }
  | { proposeChange: { pipeline: string; summary: string } }
  | {
      report: {
        rows: Record<string, unknown>[];
        completeness?: "complete" | "partial" | "not_run" | "tool_error";
        incomplete_reason?: string;
        metrics?: Record<string, number>;
      };
    }
  | { fail: string }
  | { deny: string; input?: Record<string, unknown>; message?: string }
  | { pace: number };

export interface FakeClaudeTurn {
  /** A regular expression the user message must match for this turn to be played; absent, any message. */
  match?: string;
  steps: FakeClaudeStep[];
  /** The turn ends in an error result. */
  error?: boolean;
  cost?: number;
  /** Milliseconds between the events of this turn; the script's `pace` by default. */
  pace?: number;
}

export interface FakeClaudeStreamOptions {
  /** The folder the program is written to: put it first on `PATH`. */
  dir: string;
  /** The program's name. */
  name?: string;
  /** The Node that runs it. */
  node?: string;
  /** What `--version` says and `initialize` answers. */
  version?: string;
  /** Each played once, for the first message that matches it, in order. */
  turns?: FakeClaudeTurn[];
  /** Played for every message that matches one, after `turns`. */
  repeat?: FakeClaudeTurn[];
  /** Every other message; by default it drives the run (`drive`) and says so. */
  rest?: FakeClaudeTurn;
  /** Calls of kodel tools go to the server of `--mcp-config`; without it they are answered `{}`. */
  mcp?: boolean;
  /** Milliseconds between emitted events, to watch a scenario live; 0 (the default) emits at once. */
  pace?: number;
  /**
   * A message that comes while a turn runs is played inside that turn, at its next step, without a result of its
   * own (as an engine that takes messages into a running turn); without it the message waits for the turn's end.
   */
  steer?: boolean;
  /** Other commands beside it: a name and the argv it stands for (`kodel: ["node", "<artifact>"]`). */
  shims?: Record<string, readonly string[]>;
}

export interface FakeClaudeStart {
  pid: number;
  argv: string[];
  cwd: string;
  session?: string;
  resumed: boolean;
  permissionMode?: string;
  model?: string;
  engine: string | null;
}

export interface FakeClaudeStream {
  bin: string;
  program: string;
  /** Every line of the log, oldest first: `start`, `turn`, `kodel`, `answer`, `interrupt`, `end`. */
  events(): Record<string, unknown>[];
  starts(): FakeClaudeStart[];
}

const quote = (part: string): string => `'${part.replaceAll("'", `'\\''`)}'`;

const SCRIPT = String.raw`import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { createInterface } from "node:readline";

const config = JSON.parse(readFileSync(new URL("./fake-claude-stream.json", import.meta.url), "utf8"));
const argv = process.argv.slice(2);
if (argv[0] === "--version") {
  process.stdout.write(config.version + " (Claude Code)\n");
  process.exit(0);
}
if (argv[0] === "auth" && argv[1] === "status") {
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: "fake" }) + "\n");
  process.exit(0);
}
const valueOf = (flag) => {
  const at = argv.indexOf(flag);
  return at >= 0 ? argv[at + 1] : undefined;
};
const log = (entry) => {
  try {
    appendFileSync(config.log, JSON.stringify({ pid: process.pid, ...entry }) + "\n");
  } catch {}
};
const resumed = valueOf("--resume") !== undefined;
const session = valueOf("--resume") ?? valueOf("--session-id") ?? "00000000-0000-4000-8000-000000000000";
log({
  event: "start",
  argv,
  cwd: process.cwd(),
  session,
  resumed,
  permissionMode: valueOf("--permission-mode"),
  model: valueOf("--model"),
  engine: process.env.KODEL_ENGINE ?? null,
});
if (!argv.includes("-p") || valueOf("--input-format") !== "stream-json") {
  process.stderr.write("fake claude: started without -p --input-format stream-json\n");
  process.exit(2);
}
process.stdout.on("error", () => {});
let n = 0;
const id = (prefix) => prefix + "_" + String(++n).padStart(4, "0");
const emit = (event) => {
  try {
    process.stdout.write(JSON.stringify(event) + "\n");
  } catch {}
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

// The kodel server of --mcp-config, over stdio or HTTP, started once at the first call.
let server;
let starting;
const startServer = async () => {
  const parsed = JSON.parse(valueOf("--mcp-config") ?? "{}");
  const entry = parsed.mcpServers && parsed.mcpServers.kodel;
  if (!entry) throw new Error("no kodel server in --mcp-config");
  if (entry.type === "http") {
    // kodel's server served by the holder (TASK-M4CA): Streamable HTTP, \${VAR} in a header expanded as claude does.
    const headers = {};
    for (const [k, v] of Object.entries(entry.headers ?? {})) {
      headers[k] = String(v).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => process.env[name] ?? "");
    }
    let sessionId;
    let next = 0;
    const post = async (message) => {
      const response = await fetch(entry.url, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(sessionId ? { "mcp-session-id": sessionId } : {}),
        },
        body: JSON.stringify(message),
      });
      sessionId = response.headers.get("mcp-session-id") ?? sessionId;
      const text = await response.text();
      if (message.id === undefined) return undefined;
      if ((response.headers.get("content-type") ?? "").includes("text/event-stream")) {
        for (const line of text.split("\n")) {
          if (!line.startsWith("data:")) continue;
          try {
            const data = JSON.parse(line.slice(5));
            if (data.id === message.id) return data;
          } catch {}
        }
        return { error: { message: "no answer in the stream" } };
      }
      try {
        return JSON.parse(text);
      } catch {
        return { error: { message: "HTTP " + response.status + ": " + text.slice(0, 200) } };
      }
    };
    const request = (method, params) => post({ jsonrpc: "2.0", id: ++next, method, params });
    await request("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "fake-claude", version: config.version },
    });
    await post({ jsonrpc: "2.0", method: "notifications/initialized" });
    log({ event: "mcp", transport: "http", url: entry.url });
    return { child: undefined, request };
  }
  const child = spawn(entry.command, entry.args ?? [], {
    env: { ...process.env, ...(entry.env ?? {}) },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const waiting = new Map();
  let next = 0;
  let rest = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    rest += chunk;
    let at;
    while ((at = rest.indexOf("\n")) >= 0) {
      const line = rest.slice(0, at);
      rest = rest.slice(at + 1);
      let message;
      try {
        message = JSON.parse(line);
      } catch {
        continue;
      }
      const pending = waiting.get(message.id);
      if (pending) {
        waiting.delete(message.id);
        pending(message);
      }
    }
  });
  child.stderr.on("data", () => {});
  const request = (method, params) =>
    new Promise((done) => {
      const at = ++next;
      waiting.set(at, done);
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: at, method, params }) + "\n");
    });
  const made = { child, request };
  server = made;
  await request("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "fake-claude", version: config.version },
  });
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  return made;
};
const callKodel = async (name, args) => {
  if (!config.mcp) return {};
  if (server === undefined) {
    starting ??= startServer();
    server = await starting;
  }
  const answer = await server.request("tools/call", { name, arguments: args });
  const text = ((answer.result && answer.result.content) || []).map((c) => c.text ?? "").join("");
  let value;
  try {
    value = JSON.parse(text);
  } catch {
    value = { text };
  }
  if (answer.error) value = { error: answer.error.message };
  return value;
};

let interrupted = false;
let wake;
const answers = new Map();
// What the process remembers across turns: the run, where the last step was worked, the claims of its workers.
let lastRun;
let lastWorkdir = process.cwd();
const claims = new Map();
const steered = [];

const pause = async (ctx) => {
  if (ctx.pace > 0) await sleep(ctx.pace);
};
const out = async (ctx, event) => {
  emit(event);
  await pause(ctx);
};
const initEvent = () => ({
  type: "system",
  subtype: "init",
  cwd: process.cwd(),
  session_id: session,
  tools: [
    "Task",
    "Bash",
    "Glob",
    "Grep",
    "Read",
    "Edit",
    "Write",
    "mcp__kodel__pipeline_next_step",
    "mcp__kodel__pipeline_take_step",
    "mcp__kodel__pipeline_complete_step",
    "mcp__kodel__pipeline_ask",
    "mcp__kodel__pipeline_report_result",
    "mcp__kodel__pipeline_propose_change",
  ],
  mcp_servers: [{ name: "kodel", status: config.mcp ? "connected" : "pending" }],
  model: valueOf("--model") ?? "fake-model",
  permissionMode: valueOf("--permission-mode") ?? "default",
  claude_code_version: config.version,
  uuid: id("u"),
});
const assistant = (ctx, content, parent) =>
  out(ctx, {
    type: "assistant",
    message: { id: id("msg"), type: "message", role: "assistant", model: "fake-model", content },
    parent_tool_use_id: parent === undefined ? ctx.parent : parent,
    session_id: session,
    uuid: id("u"),
  });
const toolResult = (ctx, toolUseId, text, isError, parent) =>
  out(ctx, {
    type: "user",
    message: { role: "user", content: [{ tool_use_id: toolUseId, type: "tool_result", content: text, is_error: isError }] },
    parent_tool_use_id: parent === undefined ? ctx.parent : parent,
    session_id: session,
    uuid: id("u"),
  });
const toolCall = async (ctx, name, input, output, isError) => {
  const toolUseId = id("toolu");
  await assistant(ctx, [{ type: "tool_use", id: toolUseId, name, input }]);
  await toolResult(ctx, toolUseId, output, isError);
  return toolUseId;
};
const say = async (ctx, text) => {
  let pieces;
  if (ctx.pace > 0) {
    const words = text.split(/(?<=\s)/);
    pieces = [];
    for (let i = 0; i < words.length; i += 3) pieces.push(words.slice(i, i + 3).join(""));
  } else {
    const half = Math.ceil(text.length / 2);
    pieces = [text.slice(0, half), text.slice(half)];
  }
  for (const piece of pieces) {
    if (piece === "") continue;
    await out(ctx, {
      type: "stream_event",
      event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: piece } },
      parent_tool_use_id: ctx.parent,
      session_id: session,
      uuid: id("u"),
    });
  }
  await assistant(ctx, [{ type: "text", text }]);
};
const fill = (value, ctx) => {
  if (typeof value === "string") {
    return value
      .split("$RUN").join(ctx.run ?? "")
      .split("$MESSAGE").join(ctx.message ?? "")
      .split("$STEP").join(ctx.node ? ctx.node.slug : "")
      .split("$WORKDIR").join(ctx.workdir ?? "");
  }
  if (Array.isArray(value)) return value.map((v) => fill(v, ctx));
  if (value !== null && typeof value === "object") {
    const copy = {};
    for (const [k, v] of Object.entries(value)) copy[k] = fill(v, ctx);
    return copy;
  }
  return value;
};
const kodel = async (ctx, name, args, parent) => {
  const toolUseId = id("toolu");
  const full = "mcp__kodel__" + name;
  const under = parent === undefined ? ctx.parent : parent;
  await assistant(ctx, [{ type: "tool_use", id: toolUseId, name: full, input: args }], under);
  const answer = await callKodel(name, args);
  log({ event: "kodel", name, args, parent: under ?? null, answer });
  // A run it started itself is the run of the messages that do not name one.
  if (name === "pipeline_start" && typeof answer.run_id === "string") {
    lastRun = answer.run_id;
    ctx.run = answer.run_id;
  }
  await toolResult(ctx, toolUseId, [{ type: "text", text: JSON.stringify(answer) }], answer.error !== undefined, under);
  return answer;
};
const child = (ctx, parent) => ({
  run: ctx.run,
  message: ctx.message,
  parent,
  pace: ctx.pace,
  workdir: ctx.workdir,
  node: undefined,
  claim: undefined,
  stop: undefined,
  turn: ctx.turn,
});
const where = (ctx, path) => (isAbsolute(path) ? path : join(ctx.workdir, path));
const keyOf = (answer) => Object.keys(answer).filter((key) => key !== "ok")[0] ?? "nothing";

const playbookOf = (step, node) => {
  const books = step.nodes ?? {};
  const answered = node.question !== undefined || node.answered_question !== undefined;
  const keys = [
    ...(answered ? [node.slug + "#" + node.attempt + ":answered", node.slug + ":answered"] : []),
    node.slug + "#" + node.attempt,
    node.slug,
    "*",
  ];
  for (const key of keys) {
    const book = books[key];
    if (book !== undefined) return Array.isArray(book) ? { steps: book } : book;
  }
  return undefined;
};

/** Works one step handed out (to this lane): its playbook, then the hand-in. */
const work = async (step, ctx, node, claim) => {
  ctx.node = { slug: node.slug, attempt: node.attempt };
  ctx.claim = claim;
  ctx.stop = undefined;
  if (typeof node.workdir === "string") {
    ctx.workdir = node.workdir;
    lastWorkdir = node.workdir;
  }
  const book = playbookOf(step, node);
  if (book !== undefined) await playSteps(book.steps, ctx);
  else if (step.do !== undefined) {
    const ran = spawnSync("sh", ["-c", step.do], { cwd: ctx.workdir, stdio: "ignore" });
    log({ event: "do", status: ran.status });
  }
  if (ctx.stop === "asked") return "asked";
  if (interrupted || ctx.turn.failed !== undefined) return "failed";
  if (book !== undefined && book.complete === false) {
    ctx.stop = "stopped";
    return "stopped";
  }
  ctx.handedIn = await kodel(ctx, "pipeline_complete_step", {
    run_id: ctx.run,
    node_slug: node.slug,
    attempt: node.attempt,
    ...(claim === undefined ? {} : { claim_token: claim }),
    ...(book && book.summary !== undefined ? { summary: fill(book.summary, ctx) } : {}),
    ...(book && book.outcome !== undefined ? { outcome: book.outcome } : {}),
  });
  return "done";
};

/** A worker of a fork: a Task subagent that takes its step, works it and hands it in with its claim. */
const worker = async (step, ctx, open, index) => {
  if (index > 0 && ctx.pace > 0) await sleep(index * ctx.pace);
  const task = id("toolu");
  await assistant(ctx, [
    {
      type: "tool_use",
      id: task,
      name: "Task",
      input: {
        description: "Work step " + open.slug,
        prompt: "Take step " + open.slug + " of run " + ctx.run + " with pipeline_take_step, do it, and hand it in.",
        subagent_type: "general-purpose",
      },
    },
  ]);
  const lane = child(ctx, task);
  const held = claims.get(open.slug);
  const took = await kodel(lane, "pipeline_take_step", {
    run_id: ctx.run,
    node_slug: open.slug,
    ...(held === undefined ? {} : { claim_token: held }),
  });
  let report;
  if (typeof took.claim_token !== "string") report = "Not taken (" + (took.status ?? keyOf(took)) + ").";
  else {
    claims.set(open.slug, took.claim_token);
    const node = { ...(took.step ?? {}), slug: took.node_slug ?? open.slug, attempt: took.attempt ?? open.attempt };
    const outcome = await work(step, lane, node, took.claim_token);
    if (outcome === "done") claims.delete(open.slug);
    report =
      outcome === "done"
        ? "Step " + open.slug + " is handed in."
        : outcome === "asked"
          ? "Step " + open.slug + " asked the person and waits for the answer."
          : "Step " + open.slug + " is not handed in (" + outcome + ").";
  }
  await toolResult(ctx, task, [{ type: "text", text: report }], false);
};

const drive = async (step, ctx) => {
  let last = "nothing";
  let answer;
  let running = 0;
  for (let i = 0; i < 40 && !interrupted && ctx.stop === undefined && ctx.turn.failed === undefined; i++) {
    answer = await kodel(ctx, "pipeline_next_step", {
      run_id: ctx.run,
      ...(running > 0 ? { wait_s: 5 } : {}),
      ...(step.subagents ? { subagents: { can: true } } : {}),
    });
    if (answer.node === undefined) {
      last = keyOf(answer);
      // The engine works a step of its own (a command): wait for it a few times, as an agent is told to.
      if (last === "running" && running < 6) {
        running++;
        continue;
      }
      break;
    }
    running = 0;
    // A hand-in held for a person (a change of the pipeline waits behind the step) hands the same step out again:
    // the agent stops there, as it was told in the hand-in's answer.
    const held = ctx.handedIn && ctx.handedIn.next && ctx.handedIn.next.waiting;
    if (held && ctx.handedNode && answer.node.slug === ctx.handedNode.slug && answer.node.attempt === ctx.handedNode.attempt) {
      answer = { waiting: held };
      last = "waiting";
      break;
    }
    ctx.handedIn = undefined;
    const steps = answer.node.steps;
    const parallel = answer.node.execution && answer.node.execution.mode === "parallel";
    if (Array.isArray(steps) && steps.length > 1 && parallel) {
      const free = steps.filter((s) => s.taken_by === undefined || claims.has(s.slug));
      if (free.length === 0) {
        last = "node (every open step is held)";
        break;
      }
      await Promise.all(free.map((open, index) => worker(step, ctx, open, index)));
      continue;
    }
    // A step a worker of this process took and left (it asked the person) is handed in with the worker's claim.
    const claim = claims.get(answer.node.slug);
    const outcome = await work(step, ctx, answer.node, claim);
    ctx.handedNode = { slug: answer.node.slug, attempt: answer.node.attempt };
    if (outcome === "done") claims.delete(answer.node.slug);
    else {
      last = outcome;
      break;
    }
  }
  if (ctx.turn.failed !== undefined || interrupted || last === "asked") return;
  const waiting = answer && answer.waiting;
  const reason = last === "waiting" && waiting && waiting.reason ? " (" + waiting.reason + ")" : "";
  await say(ctx, "The run of " + ctx.run + " is at: " + last + reason + ".");
};

const askPerson = async (spec, ctx) => {
  const args = {
    run_id: ctx.run,
    ...(ctx.node ? { node_slug: ctx.node.slug, attempt: ctx.node.attempt } : {}),
    ...(ctx.claim === undefined ? {} : { claim_token: ctx.claim }),
    message: fill(spec.message, ctx),
    ...(spec.questions === undefined ? {} : { questions: fill(spec.questions, ctx) }),
  };
  const answer = await kodel(ctx, "pipeline_ask", args);
  ctx.stop = "asked";
  if (ctx.parent === null) {
    await say(ctx, answer.error === undefined ? "I asked the person and wait for the answer." : "The question was refused: " + answer.error);
  }
};

const play = async (step, ctx) => {
  if (step.say !== undefined) await say(ctx, fill(step.say, ctx));
  else if (step.tool !== undefined) {
    const toolUseId = id("toolu");
    const parent = step.parent ? "toolu_parent" : undefined;
    await assistant(ctx, [{ type: "tool_use", id: toolUseId, name: step.tool, input: fill(step.input ?? {}, ctx) }], parent);
    await toolResult(ctx, toolUseId, fill(step.output ?? "", ctx), step.error === true, parent);
  } else if (step.kodel !== undefined) {
    if (step.parent) {
      const task = id("toolu");
      await assistant(ctx, [{ type: "tool_use", id: task, name: "Task", input: { description: "a subagent", prompt: "call kodel" } }]);
      await kodel(ctx, step.kodel, fill(step.args, ctx), task);
      await toolResult(ctx, task, [{ type: "text", text: "the subagent is done" }], false);
    } else await kodel(ctx, step.kodel, fill(step.args ?? {}, ctx));
  } else if (step.drive) await drive(step, ctx);
  else if (step.sh !== undefined) {
    const command = fill(step.sh, ctx);
    const ran = spawnSync("sh", ["-c", command], { cwd: ctx.workdir, encoding: "utf8" });
    log({ event: "sh", command, status: ran.status });
    const output = ((ran.stdout ?? "") + (ran.stderr ?? "")).trimEnd();
    await toolCall(
      ctx,
      "Bash",
      { command, ...(step.description === undefined ? {} : { description: step.description }) },
      ran.status === 0 ? output : "Exit code " + ran.status + "\n" + output,
      ran.status !== 0,
    );
  } else if (step.write !== undefined) {
    const path = where(ctx, fill(step.write, ctx));
    const content = fill(step.content, ctx);
    const existed = existsSync(path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
    await toolCall(
      ctx,
      "Write",
      { file_path: path, content },
      existed ? "The file " + path + " has been updated." : "File created successfully at: " + path,
      false,
    );
  } else if (step.edit !== undefined) {
    const path = where(ctx, fill(step.edit, ctx));
    const before = existsSync(path) ? readFileSync(path, "utf8") : undefined;
    const old = fill(step.old, ctx);
    const replacement = fill(step.new, ctx);
    const found = before !== undefined && before.includes(old);
    if (found) writeFileSync(path, before.replace(old, replacement));
    await toolCall(
      ctx,
      "Edit",
      { file_path: path, old_string: old, new_string: replacement },
      found ? "The file " + path + " has been updated." : "String to replace not found in file.",
      !found,
    );
  } else if (step.subagent !== undefined) {
    const spec = step.subagent;
    const task = id("toolu");
    await assistant(ctx, [
      {
        type: "tool_use",
        id: task,
        name: "Task",
        input: { description: fill(spec.title, ctx), prompt: fill(spec.prompt ?? spec.title, ctx), subagent_type: spec.type ?? "general-purpose" },
      },
    ]);
    const lane = child(ctx, task);
    lane.node = ctx.node;
    lane.claim = ctx.claim;
    await playSteps(spec.steps ?? [], lane);
    await toolResult(ctx, task, [{ type: "text", text: fill(spec.result ?? "Done.", ctx) }], false);
  } else if (step.askPerson !== undefined) await askPerson(step.askPerson, ctx);
  else if (step.proposeChange !== undefined) {
    await kodel(ctx, "pipeline_propose_change", {
      run_id: ctx.run,
      pipeline: step.proposeChange.pipeline,
      summary: fill(step.proposeChange.summary, ctx),
    });
  } else if (step.report !== undefined) {
    const spec = step.report;
    await kodel(ctx, "pipeline_report_result", {
      run_id: ctx.run,
      ...(ctx.node ? { node_slug: ctx.node.slug, attempt: ctx.node.attempt } : {}),
      completeness: spec.completeness ?? "complete",
      ...(spec.incomplete_reason === undefined ? {} : { incomplete_reason: spec.incomplete_reason }),
      rows: fill(spec.rows, ctx),
      ...(spec.metrics === undefined ? {} : { metrics: spec.metrics }),
    });
  } else if (step.fail !== undefined) {
    ctx.turn.failed = fill(step.fail, ctx);
    log({ event: "fail", message: ctx.turn.failed });
  } else if (step.deny !== undefined) {
    const input = fill(step.input ?? {}, ctx);
    const toolUseId = id("toolu");
    await assistant(ctx, [{ type: "tool_use", id: toolUseId, name: step.deny, input }]);
    const message = step.message ?? "Claude requested permissions to use " + step.deny + ", but you haven't granted it yet.";
    await toolResult(ctx, toolUseId, message, true);
    ctx.turn.denials.push({ tool_name: step.deny, tool_use_id: toolUseId, tool_input: input });
  } else if (step.pace !== undefined) ctx.pace = step.pace;
  else if (step.ask !== undefined) {
    const requestId = id("perm");
    const answered = new Promise((done) => answers.set(requestId, done));
    emit({
      type: "control_request",
      request_id: requestId,
      request: { subtype: "can_use_tool", tool_name: step.ask, input: step.input ?? {}, permission_suggestions: [] },
    });
    const answer = await answered;
    log({ event: "answer", request_id: requestId, answer });
    const toolUseId = id("toolu");
    await assistant(ctx, [{ type: "tool_use", id: toolUseId, name: step.ask, input: step.input ?? {} }]);
    await toolResult(ctx, toolUseId, (answer.response && answer.response.message) || "denied", true);
  } else if (step.hang) {
    await new Promise((done) => {
      wake = done;
    });
  } else if (step.wait !== undefined) {
    await Promise.race([sleep(step.wait), new Promise((done) => (wake = done))]);
  } else if (step.limits !== undefined) {
    await out(ctx, {
      type: "rate_limit_event",
      // as claude 2.1.332 says it: the use of each window in unifiedWindows, none at the top
      rate_limit_info: { status: "allowed", resetsAt: 1795003600, rateLimitType: "five_hour", unifiedWindows: { five_hour: { utilization: step.limits, resetsAt: 1795003600, status: "allowed" } } },
      uuid: id("u"),
      session_id: session,
    });
  } else if (step.unknown) {
    emit({ type: "fake_event_of_a_newer_claude", session_id: session });
    try {
      process.stdout.write("{\"type\":\"assistant\",\n");
    } catch {}
  } else if (step.exit !== undefined) {
    // once: the agent is gone the first time only; the process started after it (a restart) goes on.
    const marker = config.log + ".exited";
    if (step.once && existsSync(marker)) return;
    if (step.once) writeFileSync(marker, "");
    log({ event: "exit", code: step.exit });
    if (server && server.child) server.child.kill();
    process.exit(step.exit);
  }
};

const playSteps = async (steps, ctx) => {
  for (const step of steps) {
    if (interrupted || ctx.stop !== undefined || ctx.turn.failed !== undefined) break;
    if (ctx.parent === null) await drainSteered(ctx);
    await play(step, ctx);
  }
};

const used = new Set();
const pickTurn = (text) => {
  const matches = (turn) => turn.match === undefined || new RegExp(turn.match).test(text);
  const turns = config.turns ?? [];
  for (let i = 0; i < turns.length; i++) {
    if (used.has(i) || !matches(turns[i])) continue;
    used.add(i);
    return turns[i];
  }
  for (const turn of config.repeat ?? []) if (matches(turn)) return turn;
  return config.rest ?? { steps: [{ drive: true }] };
};
const runOf = (text) => {
  const run = (/r_[a-z0-9]+_[a-z0-9]+/.exec(text) ?? [])[0] ?? lastRun;
  lastRun = run;
  return run;
};

// A message taken into the turn that runs (config.steer): its turn's steps, at the next step of the main lane.
const drainSteered = async (ctx) => {
  while (steered.length > 0 && !interrupted) {
    const text = steered.shift();
    const turn = pickTurn(text);
    log({ event: "steered", text });
    const lane = { ...ctx, message: text, run: runOf(text), stop: undefined };
    await playSteps(turn.steps, lane);
  }
};

// claude's total_cost_usd is what the conversation cost so far, not one turn
let spent = 0;
const runTurn = async (text) => {
  const turn = pickTurn(text);
  interrupted = false;
  const run = runOf(text);
  log({ event: "turn", text, run });
  const ctx = {
    run,
    message: text,
    parent: null,
    pace: turn.pace ?? config.pace ?? 0,
    workdir: lastWorkdir,
    node: undefined,
    claim: undefined,
    stop: undefined,
    turn: { denials: [], failed: undefined },
  };
  emit(initEvent());
  await playSteps(turn.steps, ctx);
  await drainSteered(ctx);
  wake = undefined;
  if (interrupted) {
    emit({ type: "user", message: { role: "user", content: [{ type: "text", text: "[Request interrupted by user]" }] }, parent_tool_use_id: null, session_id: session, uuid: id("u") });
    emit({ type: "result", subtype: "error_during_execution", is_error: true, duration_ms: 10, num_turns: 1, session_id: session, total_cost_usd: spent, usage: { input_tokens: 1, output_tokens: 1 }, permission_denials: ctx.turn.denials, uuid: id("u") });
    return;
  }
  const failed = turn.error === true || ctx.turn.failed !== undefined;
  emit({
    type: "result",
    subtype: failed ? "error_during_execution" : "success",
    is_error: failed,
    duration_ms: 10,
    num_turns: 1,
    result: ctx.turn.failed ?? "",
    ...(ctx.turn.failed === undefined ? {} : { errors: [ctx.turn.failed] }),
    session_id: session,
    total_cost_usd: (spent += turn.cost ?? 0.01),
    usage: { input_tokens: 10, output_tokens: 5 },
    permission_denials: ctx.turn.denials,
    uuid: id("u"),
  });
};

const queue = [];
let busy = false;
let closed = false;
const pump = async () => {
  if (busy) return;
  busy = true;
  while (queue.length > 0) await runTurn(queue.shift());
  busy = false;
  if (closed) finish();
};
const finish = () => {
  log({ event: "end" });
  if (server && server.child) server.child.kill();
  process.exit(0);
};
const lines = createInterface({ input: process.stdin });
lines.on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    log({ event: "bad_input", line });
    return;
  }
  if (message.type === "control_request") {
    const subtype = message.request && message.request.subtype;
    log({ event: "control", subtype });
    if (subtype === "interrupt") {
      interrupted = true;
      if (wake) wake();
    }
    emit({
      type: "control_response",
      response: {
        subtype: "success",
        request_id: message.request_id,
        response: subtype === "initialize" ? { commands: [], claude_code_version: config.version } : {},
      },
    });
  } else if (message.type === "control_response") {
    const done = answers.get(message.response && message.response.request_id);
    if (done) done(message.response);
  } else if (message.type === "user") {
    const content = message.message && message.message.content;
    const text = typeof content === "string" ? content : JSON.stringify(content);
    if (config.steer && busy) steered.push(text);
    else {
      queue.push(text);
      void pump();
    }
  } else log({ event: "bad_input", line });
});
lines.on("close", () => {
  closed = true;
  if (!busy) finish();
});
`;

/** Writes the fake `claude` into `options.dir`, and answers how a test finds and reads it. */
export function writeFakeClaudeStream(options: FakeClaudeStreamOptions): FakeClaudeStream {
  const { dir } = options;
  const name = options.name ?? "claude";
  const node = options.node ?? "node";
  mkdirSync(dir, { recursive: true });
  const script = join(dir, "fake-claude-stream.mjs");
  const log = join(dir, "fake-claude-stream.log");
  writeFileSync(script, SCRIPT);
  writeFileSync(
    join(dir, "fake-claude-stream.json"),
    JSON.stringify({
      log,
      version: options.version ?? "2.1.332",
      mcp: options.mcp === true,
      turns: options.turns ?? [],
      ...(options.repeat === undefined ? {} : { repeat: options.repeat }),
      ...(options.rest === undefined ? {} : { rest: options.rest }),
      ...(options.pace === undefined ? {} : { pace: options.pace }),
      ...(options.steer === undefined ? {} : { steer: options.steer }),
    }),
  );
  const executable = (file: string, lines: string[]): string => {
    const path = join(dir, file);
    writeFileSync(path, `${["#!/bin/sh", ...lines].join("\n")}\n`);
    chmodSync(path, 0o755);
    return path;
  };
  const program = executable(name, [`exec ${quote(node)} ${quote(script)} "$@"`]);
  for (const [shim, argv] of Object.entries(options.shims ?? {})) {
    executable(shim, [`exec ${argv.map(quote).join(" ")} "$@"`]);
  }
  const events = (): Record<string, unknown>[] => readEventLog(log);
  return {
    bin: dir,
    program,
    events,
    starts: () =>
      events()
        .filter((entry) => entry.event === "start")
        .map(({ event: _event, ...start }) => start as unknown as FakeClaudeStart),
  };
}
