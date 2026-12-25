/**
 * The sessions a person starts by hand, with no run (the web UI's Worker mode): a coding agent of `worker: sdk` in a
 * worktree, a first message, a stream, an interrupt and a stop. A session that went to sleep (its holder ended it, idle:
 * `sdk.idle_stop_ms`) or was stopped is continued by the next message, in a new session that takes its name and resumes
 * the engine's conversation; its stream shows every session of that chain in order. This is the node's side of
 * `GET|POST /workers`: what
 * the routes in `handler.ts` call, behind ports so that the rules are tested without a socket, a git or an agent.
 *
 * What it decides, and what it does not: it decides nothing for the person about any run. The agent it starts has the
 * tools of a worker (never a decision tool), no pipeline and no gate, and no one wakes it (`wake` is the holder's, and
 * only for the agent of a run). It starts on a person's request, or on a manager's whose project allows it
 * (`decisions.agent.start_task`, `manager_session_start`); the engine's settings it uses are the ones `check` compared
 * with the commit and the caller had confirmed (a manager never confirms: it is refused where there is anything to),
 * handed on as they were compared.
 */
import { randomInt } from "node:crypto";
import {
  type ChatFileStore,
  DEFAULT_WORKER_ENGINE,
  type EnginesAgainstHead,
  engineDiffs,
  engineFingerprint,
  type WorkerSettings,
} from "@kodel-ai/local";
import type { EngineDiff, EngineFactsView, WorkerEngine, WorkerView } from "@kodel-ai/node-client";
import {
  MODEL_NAME,
  modelOfFeed,
  type SessionAdapter,
  SessionError,
  type SessionEvent,
  type SessionListEntry,
  type SessionWorker,
  type Started,
  type StopVia,
  sdkCapabilities,
  sessionTaskDraft,
  sessionTurnState,
  type TaskDraft,
} from "@kodel-ai/pipeline-core";
import { stateLabel } from "../agent-commands";
import { AGENT_PROFILES, settingsFor, workerMechanismOf } from "../agent-profiles";
import { ATTACHMENT_ENGINES, type ChatAttach, chatAttach, prepareFiles } from "../chat-files-send";
import { plain } from "../plain";
import {
  type ContinueSessionInput,
  type StartSessionInput,
  WORKER_ID_PATTERN,
  workerSessionNameOf,
  workerSessionWidOf,
} from "../worker-launcher";
import { startedOf } from "../worker-launcher-session";
import {
  type AgentLink,
  type AgentTarget,
  agentOver,
  redactDeep,
  type ScreenLink,
  type WebAgent,
} from "./agent";

export type { EngineDiff, WorkerEngine, WorkerView } from "@kodel-ai/node-client";

/** How many ended sessions the list keeps beside the live ones. */
export const ENDED_SESSIONS_LISTED = 20;
/** The longest title of a session, in characters. */
export const TITLE_CHARS = 80;

/** What a person asked a session to be started with. */
export interface StartWorkerInput {
  /** The first message, as written. */
  text: string;
  task?: string;
  /** Absent: the default engine. */
  engine?: string;
  /** `same`: the worktree of the task's open run, if it has one. */
  branch: "same" | "own";
  /** The manager session that asked for it (`spec.parent`): the link its wake-up follows. */
  parent?: string;
  /** Who started it; a person at the page when absent. */
  startedBy?: Started;
  /**
   * Files of the first message, uploaded to a draft the window made (`docs/attachments.md`, "The first message"): they
   * go to the engine with the first turn and are the session's own after it.
   */
  files?: { project: string; draft: string; ids: string[] };
}

/**
 * The settings of the chosen engine as they stood when they were compared with the commit. `diffs` is what the person
 * must confirm (nothing when the block is the committed one); `fingerprint` changes when what they saw would.
 */
export interface WorkerStartCheck {
  engine: string;
  settings: WorkerSettings | undefined;
  diffs: EngineDiff[];
  fingerprint: string;
}

export type WorkerCheckResult =
  | ({ ok: true } & WorkerStartCheck)
  | { ok: false; code: "bad_request" | "not_found" | "refused"; message: string };

export type WorkerStartResult =
  | { ok: true; worker: WorkerView }
  | {
      ok: false;
      code: "run_ambiguous" | "no_worktree" | "not_found" | "refused";
      message: string;
    };

export type WorkerAct =
  | { ok: true }
  | { ok: false; code: "not_found" | "not_running"; reason: string };

export interface WorkerSessions {
  /** The live sessions and the last twenty that ended, the live ones first. */
  list(): Promise<WorkerView[]>;
  /** The same list, each with the session that started it (`parent`), when one did. */
  records(): Promise<{ view: WorkerView; parent?: string }[]>;
  /** What the feed of a session kept (completed events only), redacted; nothing for a session that is not ours. */
  feed(wid: string): Promise<{ view: WorkerView; events: SessionEvent[] } | undefined>;
  get(wid: string): Promise<WorkerView | undefined>;
  /** The engines a session can be started with, or why they cannot be told. */
  engines(): Promise<{ ok: true; engines: WorkerEngine[] } | { ok: false; reason: string }>;
  check(input: StartWorkerInput): Promise<WorkerCheckResult>;
  start(input: StartWorkerInput, checked: WorkerStartCheck): Promise<WorkerStartResult>;
  events: (
    wid: string,
    opts: Parameters<WebAgent["agentEvents"]>[1],
  ) => Promise<(Awaited<ReturnType<WebAgent["agentEvents"]>> & { agent: WorkerView }) | undefined>;
  interrupt(wid: string): Promise<WorkerAct>;
  /**
   * `files`: the pending files (by id) the message carries, of this project's session; the text may then be empty.
   * They are copied for the agent first, and a send that fails leaves them pending.
   */
  send(wid: string, text: string, files?: { project: string; ids: string[] }): Promise<WorkerAct>;
  /** The files a session's chat takes, of this project: upload, list, remove. */
  attach(project: string): ChatAttach;
  /** The live screen of a plugin's sidecar in the session; nothing for a session that is not running. */
  screen(wid: string, plugin: string): Promise<ScreenLink | undefined>;
  /** The model from the next turn on; a session that is over takes it when it is continued. */
  setModel(
    wid: string,
    model: string,
  ): Promise<WorkerAct | { ok: false; code: "not_supported"; reason: string }>;
  /** A person's stop; `via` says the path (the page by default, `manager` for a manager's). */
  stop(wid: string, via?: StopVia): Promise<WorkerAct>;
  /**
   * Ties a session started without a task to one afterwards (TS5): every session of its chain from the newest on
   * (a continuation keeps it), with a note on the task.
   */
  linkTask(wid: string, typed: string, by?: "person" | "agent"): Promise<WorkerLinkResult>;
  /** A task drafted from the session (what the person asked, the branch); nothing for a session that is not ours. */
  taskDraft(wid: string): Promise<TaskDraft | undefined>;
}

export type WorkerLinkResult =
  | { ok: true; key: string; already: boolean; warning?: string }
  | {
      ok: false;
      code: "not_found" | "no_tasks" | "task_not_found" | "already_linked" | "not_supported";
      reason: string;
    };

/** A directory made for a session, as the provider says it (`GitWorktreeProvider.prepareSession`). */
export interface WorkerWorkdir {
  path: string;
  branch: string;
  created: boolean;
  shared: boolean;
  /** The node's record of the folder (TASK-WS). */
  workspace?: string;
}

export interface WorkerSessionsDeps {
  adapter: AgentLink["adapter"] &
    Pick<SessionAdapter, "list" | "stop" | "feed" | "setModel" | "linkTask">;
  /** The launcher's start of a session with no run. */
  startSession(input: StartSessionInput): Promise<{ id: string; name: string }>;
  /** The launcher's continuation of one that is over; absent: a message to it is refused. */
  continueSession?(input: ContinueSessionInput): Promise<{ id: string; name: string }>;
  worktrees: {
    prepareSession(input: {
      wid: string;
      sharedWith?: string;
      task?: string;
    }): Promise<WorkerWorkdir | undefined>;
    discard(workdir: WorkerWorkdir): Promise<void>;
  };
  /** The open runs of a task, with the folder each works in (nothing for one that works in the root). */
  openRuns(task: string): Promise<{ runId: string; workdir?: string }[]>;
  /** Whether a task exists; `off` when this project keeps no tasks. */
  taskExists(key: string): Promise<"found" | "missing" | "off">;
  /** The `engines` block of the working copy against the commit. Throws when the working copy does not load. */
  engines(): Promise<EnginesAgainstHead>;
  /** The engines found on the node's machine; absent: every engine counts as found. */
  installed?(): Promise<string[]>;
  /**
   * What the node knows of each engine's program, as `kodel agent doctor` checks it: on its PATH, its version, signed
   * in (for the sandbox of the agents when there is one). Absent: `installed` alone says, and the sign-in is unknown.
   */
  facts?(): Promise<Record<string, EngineFactsView>>;
  /**
   * The tracker, for a session tied to a task afterwards (TS5): the key as it resolves it (throws for one that is
   * not there), and a note on the task that names the session (a warning when it could not be written). Absent: this
   * project keeps no tasks.
   */
  tasks?: {
    resolve(typed: string): Promise<string>;
    note(key: string, text: string): Promise<string | undefined>;
  };
  /** The project's redaction. */
  redact: (text: string) => string;
  /** Where the files attached to messages are kept; absent: this node takes none. */
  chatFiles?: ChatFileStore;
  /** The plugins with a screen beside a session (`live_screen`); absent: none. */
  screens?(): Promise<{ plugin: string; title: string }[]>;
  /** A new id; random unless a test gives one. */
  newWid?: () => string;
}

const ID_CHARS = "0123456789abcdefghijklmnopqrstuvwxyz";

/** `w` and eight characters of `[0-9a-z]`: the name of a session, its branch and its folder. */
export function newWorkerId(): string {
  let wid = "w";
  for (let i = 0; i < 8; i++) wid += ID_CHARS[randomInt(ID_CHARS.length)];
  return wid;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters taken out
const CONTROLS = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * The title of a session: the first line of the first message that has words, cut at 80 characters (never inside one),
 * with the control characters taken out and the project's redaction applied. The cut is made before the redaction would
 * have a half of a secret to look at, so the text is redacted whole first and cut after.
 */
export function titleOf(text: string, redact: (text: string) => string): string {
  const line =
    text
      .split(/\r?\n/)
      .map((l) => l.replace(CONTROLS, " ").trim())
      .find((l) => l !== "") ?? "";
  return Array.from(redact(line)).slice(0, TITLE_CHARS).join("").trim();
}

const isLive = (entry: SessionListEntry): boolean =>
  entry.problem === undefined &&
  (entry.status.state === "starting" ||
    entry.status.state === "running" ||
    entry.status.childAlive === true);

export function workerSessions(deps: WorkerSessionsDeps): WorkerSessions {
  const newWid = deps.newWid ?? newWorkerId;
  /** The model a person chose for a session while it did not run, by `wid`: the session that continues it takes it. */
  const chosenModels = new Map<string, string>();

  /** The sessions started by hand: a name of ours, a `worker` record, an sdk session, a record that can be read. */
  const ours = (entry: SessionListEntry): entry is SessionListEntry & { worker: SessionWorker } =>
    entry.problem === undefined &&
    entry.worker !== undefined &&
    entry.mode === "sdk" &&
    entry.name !== undefined &&
    workerSessionWidOf(entry.name) !== undefined;

  const viewOf = (entry: SessionListEntry & { worker: SessionWorker }): WorkerView => {
    const started = startedOf(entry.id);
    return {
      id: entry.id,
      name: entry.name ?? workerSessionNameOf("?"),
      mode: "sdk",
      ...(entry.agent?.engine === undefined ? {} : { engine: entry.agent.engine }),
      state: entry.status.state,
      // What the engine declared is in the stream's `agent` event; a list shows no control it cannot vouch for.
      capabilities: sdkCapabilities(),
      ...(deps.chatFiles !== undefined &&
      ATTACHMENT_ENGINES.has(entry.agent?.engine ?? "") &&
      entry.mode === "sdk" &&
      entry.cwd !== undefined
        ? { attachments: true }
        : {}),
      wid: workerSessionWidOf(entry.name ?? "") ?? "",
      ...(entry.worker.task === undefined ? {} : { task: entry.worker.task }),
      title: deps.redact(entry.worker.title),
      branch: deps.redact(entry.worker.branch),
      shared: entry.worker.shared,
      started_at: started,
      last_at: entry.status.lastOutputAt ?? entry.status.since ?? started,
    };
  };

  const find = async (
    wid: string,
  ): Promise<(SessionListEntry & { worker: SessionWorker }) | undefined> => {
    if (!WORKER_ID_PATTERN.test(wid)) return undefined;
    const found = await deps.adapter.list({ name: workerSessionNameOf(wid) });
    // The newest record of the name: a name can have been used by one session only, but be strict about what is ours.
    return found.filter(ours).sort((a, b) => (a.id < b.id ? 1 : -1))[0];
  };

  /** Every session of a name, oldest first: the first one and each that continued it. */
  const chainOf = async (
    wid: string,
  ): Promise<(SessionListEntry & { worker: SessionWorker })[]> => {
    if (!WORKER_ID_PATTERN.test(wid)) return [];
    const found = await deps.adapter.list({ name: workerSessionNameOf(wid) });
    return found.filter(ours).sort((a, b) => (a.id < b.id ? -1 : 1));
  };

  const targetOf = async (wid: string): Promise<AgentTarget | undefined> => {
    const entry = await find(wid);
    if (entry === undefined) return undefined;
    return {
      id: entry.id,
      name: entry.name ?? "",
      state: entry.status.state,
      label: stateLabel(entry),
      ...(entry.agent?.engine === undefined ? {} : { engine: entry.agent.engine }),
      ...(entry.status.build === undefined ? {} : { build: entry.status.build }),
    };
  };

  const chat = agentOver(
    { adapter: deps.adapter, redact: deps.redact },
    targetOf,
    (wid) => `there is no session ${wid} started by hand`,
  );

  const missing = (wid: string): WorkerAct => ({
    ok: false,
    code: "not_found",
    reason: `there is no session ${wid} started by hand`,
  });

  const notOurs = (wid: string): WorkerLinkResult => ({
    ok: false,
    code: "not_found",
    reason: `there is no session ${wid} started by hand`,
  });

  const act = async (
    wid: string,
    what: () => Promise<{ ok: true } | { ok: false; reason: string }>,
  ): Promise<WorkerAct> => {
    if ((await find(wid)) === undefined) return missing(wid);
    const done = await what();
    return done.ok ? done : { ok: false, code: "not_running", reason: done.reason };
  };

  /** The engines of the working copy that are `worker: sdk`, the default first; `all`: installed or not. */
  const sdkEngines = async (found: EnginesAgainstHead, all = false): Promise<string[]> => {
    const installed =
      all || deps.installed === undefined ? undefined : new Set(await deps.installed());
    const usable = Object.values(AGENT_PROFILES)
      .filter(
        (p) =>
          p.mechanisms.includes("sdk") &&
          workerMechanismOf(settingsFor(found.engines, p.name)) === "sdk" &&
          (installed === undefined || installed.has(p.name)),
      )
      .map((p) => p.name);
    return [
      ...usable.filter((n) => n === DEFAULT_WORKER_ENGINE),
      ...usable.filter((n) => n !== DEFAULT_WORKER_ENGINE).sort(),
    ];
  };

  /** The facts of each engine: the probe's, else whether it is installed with the sign-in unknown. */
  const factsOf = async (names: string[]): Promise<Record<string, EngineFactsView>> => {
    const probed = (await deps.facts?.().catch(() => undefined)) ?? {};
    // The probe of the PATH runs again only for an engine the facts do not say.
    const installed =
      deps.installed === undefined || names.every((name) => probed[name] !== undefined)
        ? undefined
        : new Set(await deps.installed());
    return Object.fromEntries(
      names.map((name) => [
        name,
        probed[name] ?? {
          installed: installed === undefined || installed.has(name),
          signed_in: "unknown" as const,
        },
      ]),
    );
  };

  const messageOf = (error: unknown): string =>
    error instanceof Error ? error.message : String(error);

  const chatStore = (): ChatFileStore => {
    if (deps.chatFiles === undefined) throw new Error("this node keeps no attached files");
    return deps.chatFiles;
  };

  /** The message to the session: into its stream when it runs, else a new session that continues it. */
  const sendPrepared = async (
    entry: SessionListEntry & { worker: SessionWorker },
    wid: string,
    text: string,
    prepared: Awaited<ReturnType<typeof prepareFiles>> | undefined,
  ): Promise<WorkerAct> => {
    if (isLive(entry)) {
      return act(wid, () =>
        chat.agentSend(
          wid,
          text,
          prepared === undefined ? undefined : { attachments: prepared.attachments },
        ),
      );
    }
    // Over (asleep, or stopped): continued in a new session that resumes the engine's conversation.
    const conversation = entry.agent?.session;
    const engine = entry.agent?.engine;
    if (deps.continueSession === undefined || conversation === undefined || engine === undefined) {
      return {
        ok: false,
        code: "not_running",
        reason: `${entry.name} is ${stateLabel(entry)} and cannot be continued`,
      };
    }
    if (entry.cwd === undefined) {
      return {
        ok: false,
        code: "not_running",
        reason: `${entry.name} is ${stateLabel(entry)}: its folder is not known`,
      };
    }
    // The model it ran with last, or the one a person chose while it slept.
    let model = chosenModels.get(wid);
    if (model === undefined && deps.adapter.feed !== undefined) {
      model = modelOfFeed(await deps.adapter.feed(entry.id, 0).catch(() => []));
    }
    try {
      await deps.continueSession({
        wid,
        workdir: entry.cwd,
        // The new session's holder gives the files to the engine with its first turn, as with any message.
        text,
        ...(prepared === undefined ? {} : { files: prepared.attachments }),
        previous: { id: entry.id, conversation, engine },
        worker: entry.worker,
        ...(entry.parent === undefined ? {} : { parent: entry.parent }),
        ...(model === undefined ? {} : { model }),
        // the effort it started with, as its record keeps it (PSCR-C1)
        ...(entry.agent?.effort === undefined ? {} : { effort: entry.agent.effort }),
      });
      chosenModels.delete(wid);
    } catch (error) {
      return {
        ok: false,
        code: "not_running",
        reason: `${entry.name} could not be continued: ${plain(deps.redact(messageOf(error)))}`,
      };
    }
    return { ok: true };
  };

  /** A diff as it goes to a page: the words of git and the file's path redacted. */
  const cleanDiff = (diff: EngineDiff): EngineDiff => ({
    ...diff,
    ...(diff.reason === undefined ? {} : { reason: plain(deps.redact(diff.reason)) }),
  });

  const get = async (wid: string): Promise<WorkerView | undefined> => {
    const entry = await find(wid);
    if (entry === undefined) return undefined;
    const agent = await chat.agentSession(wid);
    return {
      ...viewOf(entry),
      ...(agent === undefined ? {} : { capabilities: agent.capabilities }),
    };
  };

  const listed = async (): Promise<(SessionListEntry & { worker: SessionWorker })[]> => {
    // One row a session: the newest record of a name (the ones before it are the conversation it continues).
    const newest = new Map<string, SessionListEntry & { worker: SessionWorker }>();
    for (const entry of (await deps.adapter.list()).filter(ours)) {
      const name = entry.name ?? "";
      const known = newest.get(name);
      if (known === undefined || known.id < entry.id) newest.set(name, entry);
    }
    const entries = [...newest.values()];
    const live = entries.filter(isLive).sort((a, b) => (a.id < b.id ? 1 : -1));
    const ended = entries
      .filter((e) => !isLive(e))
      .sort((a, b) => (a.id < b.id ? 1 : -1))
      .slice(0, ENDED_SESSIONS_LISTED);
    return [...live, ...ended];
  };

  /**
   * How each live session's turn stood when its feed was last read, by the time of its last output: a window asks for
   * the list every few seconds while a session lives, and the feed is read again only once the session wrote more.
   */
  const turns = new Map<string, { at: number; phase: "working" | "idle" }>();

  /**
   * A live session's view with how its turn stands, read from its feed: a session that waits for the person's next
   * message is told from one that works. A feed that cannot be read leaves the view as it is.
   */
  const withTurn = async (
    entry: SessionListEntry & { worker: SessionWorker },
  ): Promise<WorkerView> => {
    const view = viewOf(entry);
    if (!isLive(entry) || deps.adapter.feed === undefined) {
      turns.delete(entry.id);
      return view;
    }
    const at = entry.status.lastOutputAt ?? entry.status.since ?? 0;
    const known = turns.get(entry.id);
    if (known !== undefined && known.at === at && at !== 0) return { ...view, turn: known.phase };
    try {
      const { phase } = sessionTurnState(await deps.adapter.feed(entry.id, 0));
      turns.set(entry.id, { at, phase });
      return { ...view, turn: phase };
    } catch {
      return view;
    }
  };

  return {
    async list() {
      return await Promise.all((await listed()).map(withTurn));
    },

    async records() {
      return (await listed()).map((entry) => ({
        view: viewOf(entry),
        ...(entry.parent === undefined ? {} : { parent: entry.parent }),
      }));
    },

    async feed(wid) {
      const entry = await find(wid);
      if (entry === undefined) return undefined;
      let events: SessionEvent[] = [];
      if (deps.adapter.feed !== undefined) {
        try {
          events = await deps.adapter.feed(entry.id, 0);
        } catch {
          // A feed that cannot be read is an empty conversation, as the page shows it.
        }
      }
      return {
        view: viewOf(entry),
        events: events.map((event) => redactDeep(event, deps.redact) as SessionEvent),
      };
    },

    async get(wid) {
      const view = await get(wid);
      if (view === undefined || deps.screens === undefined) return view;
      const screens = await deps.screens().catch(() => []);
      return screens.length === 0 ? view : { ...view, screens };
    },

    async engines() {
      let found: EnginesAgainstHead;
      try {
        found = await deps.engines();
      } catch (error) {
        return { ok: false, reason: plain(deps.redact(messageOf(error))) };
      }
      const asking = new Set(engineDiffs(found).map((d) => d.engine));
      const names = await sdkEngines(found, true);
      const facts = await factsOf(names);
      const views = names.map((name): WorkerEngine => {
        const known = facts[name] ?? { installed: true, signed_in: "unknown" as const };
        const why = !known.installed
          ? `${name} is not installed on the node's machine`
          : known.signed_in === "no"
            ? `${name} is not signed in: run \`${known.login ?? `kodel agent login ${name}`}\``
            : undefined;
        return {
          name,
          ...(asking.has(name) ? { needs_confirm: true as const } : {}),
          ...(known.login === undefined ? {} : { login: known.login }),
          installed: known.installed,
          ...(known.version === undefined ? {} : { version: known.version }),
          signed_in: known.signed_in,
          ready: why === undefined,
          ...(why === undefined ? {} : { why }),
          // TODO(PSCR-C1): the efforts each engine takes, from the per-engine effort table.
        };
      });
      const ready = views.filter((v) => v.ready).map((v) => v.name);
      const first = ready.includes(DEFAULT_WORKER_ENGINE) ? DEFAULT_WORKER_ENGINE : ready[0];
      return {
        ok: true,
        engines: views.map((v) => (v.name === first ? { ...v, default: true } : v)),
      };
    },

    async check(input) {
      if (input.task !== undefined) {
        const known = await deps.taskExists(input.task).catch(() => "off" as const);
        if (known === "off") {
          return { ok: false, code: "refused", message: "this project keeps no tasks" };
        }
        if (known === "missing") {
          return { ok: false, code: "not_found", message: `there is no task ${input.task}` };
        }
      }
      let found: EnginesAgainstHead;
      try {
        found = await deps.engines();
      } catch (error) {
        return {
          ok: false,
          code: "refused",
          message: `the engines block of the working copy cannot be loaded: ${plain(deps.redact(messageOf(error)))}`,
        };
      }
      const names = await sdkEngines(found);
      const engine =
        input.engine ?? (names.includes(DEFAULT_WORKER_ENGINE) ? DEFAULT_WORKER_ENGINE : names[0]);
      if (engine === undefined || !names.includes(engine)) {
        return {
          ok: false,
          code: "bad_request",
          message:
            engine === undefined
              ? "no engine that can start a session is installed on the node's machine (claude, codex or opencode)"
              : `${engine} is not an engine a session can be started with (worker: sdk)`,
        };
      }
      return {
        ok: true,
        engine,
        settings: settingsFor(found.engines, engine),
        diffs: engineDiffs(found)
          .filter((d) => d.engine === engine)
          .map(cleanDiff),
        fingerprint: engineFingerprint(found, engine),
      };
    },

    async start(input, checked) {
      const wid = newWid();
      let sharedWith: string | undefined;
      if (input.task !== undefined && input.branch === "same") {
        const open = await deps.openRuns(input.task);
        if (open.length > 1) {
          return {
            ok: false,
            code: "run_ambiguous",
            message: `task ${input.task} has ${open.length} open runs (${open.map((r) => r.runId).join(", ")}): say which one by starting in a branch of its own, or end one`,
          };
        }
        sharedWith = open[0]?.workdir;
      }
      let workdir: WorkerWorkdir | undefined;
      try {
        workdir = await deps.worktrees.prepareSession({
          wid,
          ...(sharedWith === undefined ? {} : { sharedWith }),
          ...(input.task === undefined ? {} : { task: input.task }),
        });
      } catch (error) {
        return {
          ok: false,
          code: "refused",
          message: plain(deps.redact(messageOf(error))),
        };
      }
      if (workdir === undefined) {
        return {
          ok: false,
          code: "no_worktree",
          message:
            "this project has no worktrees (worktree.mode is off, or it is not a git repository): a session needs a folder of its own",
        };
      }
      const worker: SessionWorker = {
        ...(input.task === undefined ? {} : { task: input.task }),
        title: titleOf(input.text, deps.redact),
        branch: workdir.branch,
        shared: workdir.shared,
      };
      const draft =
        input.files === undefined || input.files.ids.length === 0
          ? undefined
          : ({ kind: "draft", draft: input.files.draft } as const);
      let prepared: Awaited<ReturnType<typeof prepareFiles>> | undefined;
      try {
        if (draft !== undefined && input.files !== undefined) {
          if (!ATTACHMENT_ENGINES.has(checked.engine)) {
            throw new Error(`${checked.engine} takes no attached files yet`);
          }
          prepared = await prepareFiles(chatStore(), draft, workdir.path, input.files.ids);
        }
        await deps.startSession({
          wid,
          workdir: workdir.path,
          text: input.text,
          engine: checked.engine,
          settings: checked.settings,
          worker,
          ...(prepared === undefined ? {} : { files: prepared.attachments }),
          ...(input.parent === undefined ? {} : { parent: input.parent }),
          ...(input.startedBy === undefined ? {} : { startedBy: input.startedBy }),
        });
      } catch (error) {
        await prepared?.undo();
        let note = "";
        if (workdir.created) {
          // Taken away only while the record of the session is not there: a record is what points at the folder.
          const left = await deps.adapter
            .list({ name: workerSessionNameOf(wid) })
            .catch(() => undefined);
          if (left !== undefined && left.length === 0) {
            await deps.worktrees.discard(workdir).catch(() => undefined);
          } else {
            note = ` (its worktree ${workdir.path} stays: a record of the session exists or could not be looked at)`;
          }
        }
        return {
          ok: false,
          code: "refused",
          message: `${plain(deps.redact(messageOf(error)))}${note}`,
        };
      }
      if (prepared !== undefined && draft !== undefined && input.files !== undefined) {
        await prepared.done().catch(() => undefined);
        // the session shows and saves its first files as its own; the holder reads the draft's
        await chatStore()
          .share(draft, { kind: "worker", project: input.files.project, wid }, input.files.ids)
          .catch(() => undefined);
      }
      const view = await get(wid);
      if (view === undefined) {
        return {
          ok: false,
          code: "refused",
          message: `the session ${workerSessionNameOf(wid)} was started but its record cannot be read: kodel agent ls`,
        };
      }
      return { ok: true, worker: view };
    },

    screen: (wid, plugin) => chat.agentScreen(wid, plugin),

    async events(wid, opts) {
      const chain = await chainOf(wid);
      const entry = chain[chain.length - 1];
      if (entry === undefined) return undefined;
      // Where the feed starts: after the cursor's event in its session, from the beginning of every later session; a
      // cursor of a session this chain does not have starts the whole feed.
      const at =
        opts.from === undefined ? -1 : chain.findIndex((row) => row.id === opts.from?.session);
      const headFrom = at === chain.length - 1 ? opts.from : undefined;
      const earlier: { session: string; events: SessionEvent[] }[] = [];
      for (let i = Math.max(at, 0); i < chain.length - 1; i++) {
        const row = chain[i] as SessionListEntry;
        const after = i === at ? (opts.from?.seq ?? 0) : 0;
        let events: SessionEvent[] = [];
        if (deps.adapter.feed !== undefined) {
          events = await deps.adapter.feed(row.id, after).catch(() => []);
        }
        earlier.push({
          session: row.id,
          events: events
            .filter((e) => e.seq > after && (opts.native || e.type !== "native"))
            .map((e) => redactDeep(e, deps.redact) as SessionEvent),
        });
      }
      const stream = await chat.agentEvents(wid, {
        native: opts.native,
        ...(headFrom === undefined ? {} : { from: headFrom }),
      });
      if (stream === undefined) return undefined;
      return {
        ...stream,
        // The earlier sessions first, each event with its own session; then the latest one's, as it comes.
        onEvent: (listener) => {
          for (const part of earlier) for (const e of part.events) listener(e, part.session);
          stream.onEvent(listener);
        },
        agent: {
          ...viewOf(entry),
          capabilities: stream.agent.capabilities,
          state: stream.agent.state,
        },
      };
    },

    // A session that is not ours is not there for these: the same answer as for one that never was.
    interrupt: (wid) => act(wid, () => chat.agentInterrupt(wid)),
    attach: (project) =>
      chatAttach(
        () => deps.chatFiles,
        async (wid) => {
          const entry = await find(wid);
          if (entry === undefined) {
            return {
              ok: false,
              code: "not_found",
              reason: `there is no session ${wid} started by hand`,
            } as const;
          }
          const engine = entry.agent?.engine;
          if (engine === undefined || !ATTACHMENT_ENGINES.has(engine)) {
            return {
              ok: false,
              code: "unsupported",
              reason: `${engine ?? "this session's engine"} takes no attached files yet`,
            } as const;
          }
          // The record of the session says how it is driven: a terminal session reads no attached file.
          if (entry.mode !== "sdk") {
            return {
              ok: false,
              code: "unsupported",
              reason: "this session is driven in a terminal and takes no attached files",
            } as const;
          }
          if (entry.cwd === undefined) {
            return { ok: false, code: "unsupported", reason: "its folder is not known" } as const;
          }
          return { ok: true, owner: { kind: "worker", project, wid } } as const;
        },
      ),
    async send(wid, text, files) {
      const entry = await find(wid);
      if (entry === undefined) return missing(wid);
      const ids = files?.ids ?? [];
      // Files for the agent: copied into its folder first; a send that fails takes them back.
      let prepared: Awaited<ReturnType<typeof prepareFiles>> | undefined;
      if (files !== undefined && ids.length > 0) {
        const owner = { kind: "worker", project: files.project, wid } as const;
        const engine = entry.agent?.engine;
        if (engine === undefined || !ATTACHMENT_ENGINES.has(engine) || entry.cwd === undefined) {
          return {
            ok: false,
            code: "not_running",
            reason: `${engine ?? "this session's engine"} takes no attached files yet`,
          };
        }
        try {
          prepared = await prepareFiles(chatStore(), owner, entry.cwd, ids);
        } catch (error) {
          return {
            ok: false,
            code: "not_running",
            reason: plain(deps.redact(messageOf(error))),
          };
        }
      }
      let done: WorkerAct;
      try {
        done = await sendPrepared(entry, wid, text, prepared);
      } catch (error) {
        await prepared?.undo();
        // A holder of an older build that takes no files: said plainly, with the files still waiting.
        if (error instanceof SessionError && error.code === "UNSUPPORTED") {
          return { ok: false, code: "not_running", reason: plain(deps.redact(error.message)) };
        }
        throw error;
      }
      if (prepared !== undefined) {
        if (done.ok) await prepared.done().catch(() => undefined);
        else await prepared.undo();
      }
      return done;
    },

    async setModel(wid, model) {
      const entry = await find(wid);
      if (entry === undefined) return missing(wid);
      if (!MODEL_NAME.test(model)) {
        return { ok: false, code: "not_supported", reason: "that is not the name of a model" };
      }
      if (isLive(entry) && deps.adapter.setModel !== undefined) {
        const events =
          deps.adapter.feed === undefined
            ? []
            : await deps.adapter.feed(entry.id, 0).catch(() => []);
        const started = events.find((e) => e.type === "session.started");
        if (started?.type === "session.started" && !started.capabilities.setModel) {
          return {
            ok: false,
            code: "not_supported",
            reason: `${entry.agent?.engine ?? "this engine"} cannot change its model`,
          };
        }
        try {
          await deps.adapter.setModel(entry.id, model);
          return { ok: true };
        } catch (error) {
          const code = (error as { code?: string }).code;
          if (code !== "NOT_RUNNING" && code !== "NOT_FOUND" && code !== "NOT_ATTACHABLE")
            throw error;
          // gone since the list was read: kept for the session that continues it
        }
      }
      chosenModels.set(wid, model);
      return { ok: true };
    },

    async linkTask(wid, typed, by = "person") {
      const entry = await find(wid);
      if (entry === undefined) return notOurs(wid);
      if (deps.tasks === undefined) {
        return { ok: false, code: "no_tasks", reason: "this project keeps no tasks" };
      }
      if (deps.adapter.linkTask === undefined) {
        return { ok: false, code: "not_supported", reason: "sessions cannot be linked here" };
      }
      let key: string;
      try {
        key = await deps.tasks.resolve(typed);
      } catch (error) {
        return {
          ok: false,
          code: "task_not_found",
          reason: plain(deps.redact(messageOf(error))),
        };
      }
      if (entry.worker.task !== undefined) {
        return entry.worker.task === key
          ? { ok: true, key, already: true }
          : {
              ok: false,
              code: "already_linked",
              reason: `${entry.name} is already tied to task ${entry.worker.task}; a session belongs to one task`,
            };
      }
      try {
        await deps.adapter.linkTask(entry.id, key, by);
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "UNSUPPORTED") {
          return { ok: false, code: "already_linked", reason: plain(messageOf(error)) };
        }
        if (code === "NOT_FOUND") return notOurs(wid);
        throw error;
      }
      const warning = await deps.tasks
        .note(key, `session ${entry.name} (branch ${entry.worker.branch}) was linked to this task`)
        .catch((error: unknown) => `the task was not updated: ${messageOf(error)}`);
      return {
        ok: true,
        key,
        already: false,
        ...(warning === undefined ? {} : { warning: plain(deps.redact(warning)) }),
      };
    },

    async taskDraft(wid) {
      const chain = await chainOf(wid);
      const newest = chain.at(-1);
      if (newest === undefined) return undefined;
      const messages: string[] = [];
      if (deps.adapter.feed !== undefined) {
        for (const entry of chain) {
          const events = await deps.adapter.feed(entry.id, 0).catch(() => []);
          for (const event of events) {
            if (event.type === "message.person") messages.push(deps.redact(event.text));
          }
        }
      }
      return sessionTaskDraft({
        name: newest.name ?? workerSessionNameOf(wid),
        title: deps.redact(newest.worker.title),
        branch: deps.redact(newest.worker.branch),
        messages,
        files: [],
      });
    },

    async stop(wid, via = "web") {
      const entry = await find(wid);
      if (entry === undefined) return missing(wid);
      if (!isLive(entry)) {
        return { ok: false, code: "not_running", reason: `${entry.name} is ${stateLabel(entry)}` };
      }
      try {
        await deps.adapter.stop(entry.id, { by: "person", via });
      } catch (error) {
        const code = (error as { code?: string }).code;
        if (code === "NOT_RUNNING" || code === "NOT_FOUND") {
          return { ok: false, code: "not_running", reason: `${entry.name} is not running` };
        }
        throw error;
      }
      return { ok: true };
    },
  };
}
