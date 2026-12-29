/**
 * The board of the workspace's home: the tasks and the runs of the projects in five columns, the way a person
 * reads them. Pure, so a test reads it without a browser.
 *
 * - Backlog: open tasks no run works on, which the node would not start by itself (no rule takes it, the task waits
 *   for a person's approval, or another task holds it back).
 * - Queue: open tasks the node starts by itself, in its order (`ProjectView.autostart.queue`); while the queue is
 *   stopped (a pause, the node's setting, a limit) the column says why and its cards say it short.
 * - Running: runs at work. Waiting for me: runs at a gate or a pause, failed runs, and running runs whose agent ended
 *   outside a wait (`agentExited`: nothing drives them until the person restarts the agent or cancels the run), or
 *   whose agent stopped at its step (`agentStopped`: nothing wakes it until the person writes to it).
 *   Done: finished runs, and tasks done or closed in their tracker that no run worked on, newest first, at most
 *   `DONE_SHOWN` in all (a task by when it last changed, else when it was made). A task still open whose newest run was
 *   canceled is one card, the task's, in its column: its canceled runs are not in Done beside it.
 *
 * A failed run and a run whose agent ended are errors (`cardError`): the card is drawn red.
 */
import type {
  AutostartPause,
  AutostartView,
  QueueView,
  Session,
  TaskRow,
} from "@kodel-ai/node-client";
import { connectorsOfRefusal } from "@kodel-ai/pipeline-core";
import { isNoStartRule } from "@kodel-ai/pipeline-core/serve";
import { type ConnectorNeed, needsLong, needsShort } from "./connector-needs";
import { runStateText, runTitleOf } from "./workspace-model";

export type Column = "backlog" | "queue" | "running" | "waiting" | "done";

export const COLUMNS: readonly { id: Column; title: string }[] = [
  { id: "backlog", title: "Backlog" },
  { id: "queue", title: "Queue" },
  { id: "running", title: "Running" },
  { id: "waiting", title: "Waiting for me" },
  { id: "done", title: "Done" },
];

/** How many cards the Done column shows: finished runs and tasks done with no run, the newest. */
export const DONE_SHOWN = 20;

/** A card: a task no run works on, or a run (with the task it is for, when it has one). */
export type Card =
  | {
      kind: "task";
      project: string;
      task: TaskRow;
      /** Done: the task is done or closed in its tracker, and no run of it is on the board. */
      column: "backlog" | "queue" | "done";
      /** Why a ready task does not start now, short: the queue is paused, full, or no rule takes it. */
      stop?: string;
      /** Its last run was canceled: the task is open again, and this card stands for both. */
      canceled?: boolean;
      /** The pull request of its last run was closed without a merge: the task is open again, and held (F25). */
      prClosed?: boolean;
      /** In the Queue (TASK-NBWQ): pinned, and who put it in. */
      pinned?: boolean;
      by?: "person" | "manager" | "autostart" | "dispatcher";
      /** In the Backlog: the task is held (by whom or why, in the node's words). */
      held?: string;
    }
  | {
      kind: "run";
      project: string;
      run: Session;
      column: "running" | "waiting" | "done";
      /** The title of the run's task, when the project lists it: a run's own title is a slug of its branch. */
      taskTitle?: string;
      /** Another run of the same task is on the board: the card says when it ran, to tell them apart. */
      twin?: boolean;
    };

/** A column of the board with cards: it narrows with the room, down to a width a card still reads at. */
export const BOARD_COLUMN = "minmax(112px, 260px)";

/** The words a card is headed with: the task's title, else the run's. */
export const cardTitle = (c: Card): string =>
  c.kind === "task" ? c.task.title : (c.taskTitle ?? runTitleOf(c.run));

/** What the board reads of one project. `tasks` is absent where tasks are off or not read yet. */
export interface BoardProject {
  id: string;
  /** Whether and why the node starts this project's tasks by itself; absent from an older node. */
  autostart?: AutostartView;
  sessions: Session[];
  tasks?: TaskRow[];
}

const runColumn = (s: Session): "running" | "waiting" | "done" =>
  s.status === "running"
    ? s.agentExited === undefined && s.agentStopped === undefined
      ? "running"
      : "waiting"
    : s.status === "waiting" || s.status === "failed" || s.status === "unreadable"
      ? "waiting"
      : "done";

/** A task nothing holds back: open, approved, its links let go. */
const ready = (t: TaskRow): boolean =>
  t.state === "todo" && !t.waitsForApproval && (t.blockedBy?.length ?? 0) === 0;

/** Whether the task is in the node's Queue (TASK-NBWQ): only what the node says; a project that says none has none. */
const queued = (p: BoardProject, t: TaskRow): boolean =>
  p.autostart?.queue?.includes(t.key) === true;

export function boardOf(projects: readonly BoardProject[]): Record<Column, Card[]> {
  const board: Record<Column, Card[]> = {
    backlog: [],
    queue: [],
    running: [],
    waiting: [],
    done: [],
  };
  for (const p of projects) {
    const tasks = new Map((p.tasks ?? []).map((t) => [t.key, t]));
    const working = new Set<string>();
    // The newest run of each task: a task still open whose newest run was canceled is one card, the task's, in its
    // column; its canceled runs do not stand in Done beside it.
    const newest = new Map<string, Session>();
    for (const run of p.sessions) {
      if (run.taskKey === undefined) continue;
      const seen = newest.get(run.taskKey);
      if (seen === undefined || run.since > seen.since) newest.set(run.taskKey, run);
    }
    const reopened = new Set<string>();
    for (const [key, run] of newest) {
      const task = tasks.get(key);
      if (run.status === "canceled" && task !== undefined && task.state !== "done")
        reopened.add(key);
    }
    for (const run of p.sessions) {
      const column = runColumn(run);
      if (column !== "done" && run.taskKey !== undefined) working.add(run.taskKey);
      if (column === "done" && run.taskKey !== undefined && reopened.has(run.taskKey)) continue;
      const title = run.taskKey === undefined ? undefined : tasks.get(run.taskKey)?.title;
      board[column].push({
        kind: "run",
        project: p.id,
        run,
        column,
        ...(title === undefined ? {} : { taskTitle: title }),
      });
    }
    const ran = new Set(p.sessions.flatMap((s) => (s.taskKey === undefined ? [] : [s.taskKey])));
    for (const task of p.tasks ?? []) {
      if (task.state === "done") {
        // A run of it stands for it on the board; one closed in its tracker without a run is a card of its own.
        if (!ran.has(task.key))
          board.done.push({ kind: "task", project: p.id, task, column: "done" });
        continue;
      }
      if (working.has(task.key)) continue;
      const canceled = reopened.has(task.key) ? { canceled: true } : {};
      if (queued(p, task)) {
        const member = p.autostart?.members?.find((m) => m.key === task.key);
        // The pause of the whole queue is said on Running's lane, not on each card: a card says only why it waits.
        const stop = member?.why;
        board.queue.push({
          kind: "task",
          project: p.id,
          task,
          column: "queue",
          ...(stop === undefined ? {} : { stop }),
          ...(member === undefined ? {} : { pinned: member.pinned, by: member.by }),
          ...canceled,
        });
      } else {
        // Why Autostart does not take it, as the node says (TASK-NBWQ); a node of before says nothing, and then a ready
        // task its queue does not have is one no rule takes.
        const said = p.autostart?.why_not?.[task.key];
        const left =
          said === undefined &&
          p.autostart?.why_not === undefined &&
          ready(task) &&
          p.autostart?.queue !== undefined &&
          p.autostart.why === undefined;
        const stop = said ?? (left ? "no rule starts it" : undefined);
        board.backlog.push({
          kind: "task",
          project: p.id,
          task,
          column: "backlog",
          ...(stop === undefined ? {} : { stop }),
          ...(said?.startsWith("held") || said?.startsWith("run ") ? { held: said } : {}),
          ...(p.autostart?.holds?.[task.key] === "pr_closed" ? { prClosed: true } : {}),
          ...canceled,
        });
      }
    }
  }
  // The Queue in the node's order, the Backlog in the order the node gives it (TASK-NBWQ); the tracker's otherwise.
  const orderOf = new Map<string, number>();
  const placeOf = new Map<string, number>();
  for (const p of projects) {
    for (const [i, key] of (p.autostart?.queue ?? []).entries()) orderOf.set(`${p.id}\n${key}`, i);
    for (const [key, place] of Object.entries(p.autostart?.places ?? {})) {
      placeOf.set(`${p.id}\n${key}`, place);
    }
  }
  const keyOf = (c: Card) => (c.kind === "task" ? `${c.project}\n${c.task.key}` : "");
  const byMap = (map: Map<string, number>) => (a: Card, b: Card) =>
    (map.get(keyOf(a)) ?? Number.MAX_SAFE_INTEGER) - (map.get(keyOf(b)) ?? Number.MAX_SAFE_INTEGER);
  board.queue.sort(byMap(orderOf));
  if (placeOf.size > 0) board.backlog.sort(byMap(placeOf));
  const since = (c: Card) => (c.kind === "run" ? c.run.since : (c.task.changedAt ?? 0));
  // What waits the longest comes first; what ran last is on top of Done.
  board.waiting.sort((a, b) => since(a) - since(b));
  board.running.sort((a, b) => since(b) - since(a));
  board.done = board.done.sort((a, b) => since(b) - since(a)).slice(0, DONE_SHOWN);
  const runsOf = new Map<string, number>();
  const all = [...board.running, ...board.waiting, ...board.done];
  const taskOf = (c: Card) =>
    c.kind === "run" && c.run.taskKey !== undefined ? `${c.project}\n${c.run.taskKey}` : undefined;
  for (const c of all) {
    const k = taskOf(c);
    if (k !== undefined) runsOf.set(k, (runsOf.get(k) ?? 0) + 1);
  }
  for (const c of all) {
    const k = taskOf(c);
    if (c.kind === "run" && k !== undefined && (runsOf.get(k) ?? 0) > 1) c.twin = true;
  }
  return board;
}

/** When a run was last moved, short: `21:04` today, `Dec 7, 21:04` before. */
export function whenText(ms: number, now: number = Date.now()): string {
  const d = new Date(ms);
  const clock = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  if (new Date(now).toDateString() === d.toDateString()) return clock;
  return `${d.toLocaleString("en", { month: "short" })} ${d.getDate()}, ${clock}`;
}

/** The task a card is about, if any: what a click opens on the right. */
export const taskOfCard = (c: Card): string | undefined =>
  c.kind === "task" ? c.task.key : c.run.taskKey;

/** The words at the foot of a card: where it stands. */
export function cardNote(c: Card): string {
  if (c.kind === "task") {
    // A last run that was canceled holds the task: its ⏸ says so on hover, the card says nothing more (TASK-NBWQ).
    return taskNote(c);
  }
  const note =
    c.run.status === "running" && c.run.agentExited !== undefined
      ? agentExitedText(c.run)
      : c.run.status === "running" && c.run.agentStopped !== undefined
        ? agentStoppedText(c.run)
        : runStateText(c.run);
  return c.twin ? `${note} · ${whenText(c.run.since)}` : note;
}

/**
 * The longer words of a card's note, for its tooltip: how a task that waits for the person's approval gets started.
 * The window cannot approve a task (the approval is a command of the person's terminal); it can start one by hand.
 */
export function cardNoteHint(c: Card): string | undefined {
  if (c.kind === "task" && c.prClosed === true) {
    return "The pull request of its last run was closed without a merge, so the task is open again and Autostart leaves it: start it by hand, or let go of the hold (⏸) to give it back to Autostart.";
  }
  if (c.kind !== "task" || !c.task.waitsForApproval) return undefined;
  return `The node starts this task on its own once you approve it: Approve… opens it beside the board to read and approve (or kodel task approve ${c.task.key} in a terminal). Start runs it now without the approval.`;
}

/**
 * The words of a task's card: only what its column does not say already (TASK-NBWQ). A queued task says why it waits;
 * a held one says nothing: its ⏸ gives the reason on hover.
 */
function taskNote(c: Extract<Card, { kind: "task" }>): string {
  if (c.task.waitsForApproval) return "waits for your approval";
  if ((c.task.blockedBy?.length ?? 0) > 0) return `blocked by ${c.task.blockedBy?.join(", ")}`;
  // A turned-down pull request is said on the card: the task looks ready, and only a person starts it again (F25).
  if (c.prClosed === true) return "PR closed unmerged";
  // A hold of any kind is the card's ⏸, with its reason on hover: no words for it.
  if (c.stop !== undefined && c.held === undefined) return c.stop;
  if (c.column === "queue") return "";
  if (c.column === "done") return `${c.task.status} · no run`;
  return c.task.state === "progress" ? "in progress" : "";
}

/**
 * The colour of a card's status: a task's column; a run's state, where green is only for a run that passed (a
 * canceled one is neutral, a failed one red, though both sit in their column with the others).
 */
export function cardTone(c: Card): string {
  if (c.kind === "task") return c.column;
  switch (c.run.status) {
    case "failed":
    case "unreadable":
      return "failed";
    case "canceled":
      return "canceled";
    default:
      return c.column;
  }
}

/** `agent exited (1): <its last error>`: what a run whose agent ended outside a wait says. */
export function agentExitedText(r: Session): string {
  const gone = r.agentExited;
  if (gone === undefined) return "";
  return `agent ${gone.label}${gone.line === undefined ? "" : `: ${gone.line}`}`;
}

/** `17:37`: when the agent of a run stopped at its step, in the time of this device; empty when it did not. */
export function agentStoppedClock(r: Session): string {
  if (r.agentStopped === undefined) return "";
  const d = new Date(r.agentStopped.at);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

/** `waiting for you · the agent stopped (17:37)`: what a run whose agent ended its turn at its step says. */
export function agentStoppedText(r: Session): string {
  if (r.agentStopped === undefined) return "";
  return `waiting for you · the agent stopped (${agentStoppedClock(r)})`;
}

/** Whether a card is an error: a failed run, or a run whose agent ended outside a wait. */
export const cardError = (c: Card): boolean =>
  c.kind === "run" &&
  (c.run.status === "failed" || (c.run.status === "running" && c.run.agentExited !== undefined));

/** What the head of the Queue column says, and what its Start/Stop acts on. */
export interface QueueHead {
  /** The pause the button lifts or makes: the node's on the board of every project, else the project's (or the node's,
   * while the node's holds it). Absent: no button (the node's setting is off, or nothing is known yet). */
  target?: { scope: "node" } | { scope: "project"; project: string };
  /** Whether the target is paused now: the button says Start, else Stop. */
  paused: boolean;
  /** When it was paused (and who, which the board does not show: a pause is a person's, not a problem). */
  pause?: AutostartPause;
  /** One line under the title when the queue does not start everything it holds; its full text in `detail`. */
  line?: string;
  detail?: string;
  /**
   * On the board of every project: each project that does not start, why, and whether its own pause holds it (then
   * Start of that project lifts it; the node's button pauses or resumes every project).
   */
  projects?: { id: string; why: string; paused: boolean }[];
  /** A problem that stops the starts, for the banner over the board: what happened and what to do (TASK-NBWQ). */
  problem?: StopProblem;
  /** On the board of every project: the one project whose problem the banner says. */
  problem_project?: string;
}

/** Why the starts stop, in the board's words: one short line for the lane, the whole of it and what to do for its banner. */
export interface StopProblem {
  /** Why, by a code of the list of usage data; the words are never sent. */
  code: string;
  /** The engine the code is about. */
  engine?: string;
  short: string;
  long: string;
  /**
   * What fixes it: turn the queue on again, a command to run on the node's machine (the node's own field, never a
   * piece of its sentence), or start past an engine's limit.
   */
  action?: { kind: "resume" } | { kind: "command"; command: string } | { kind: "pass_limit" };
  /** The node's Readiness page says more: the environment refuses the start (an engine not signed in, not found). */
  readiness?: boolean;
  /** The project's rules start nothing (no `serve.start` rule, or `[]`): the settings of its pipelines set them. */
  rules?: boolean;
  /** The pipelines need connectors they cannot have: Node → Connectors (or the project's) fixes it (F33). */
  connectors?: ConnectorNeed[];
}

const two = (n: number): string => String(n).padStart(2, "0");
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `15:04`, or `16 Dec 15:04` when that is not today: a time of this device. */
export const timeWords = (at: number, now: number): string => {
  const d = new Date(at);
  const today = new Date(now);
  const time = `${two(d.getHours())}:${two(d.getMinutes())}`;
  const same =
    d.getFullYear() === today.getFullYear() &&
    d.getMonth() === today.getMonth() &&
    d.getDate() === today.getDate();
  return same ? time : `${d.getDate()} ${MONTHS[d.getMonth()] ?? ""} ${time}`;
};

/** The command the node names for the person, only in the shape it may have; anything else is not offered to copy. */
const commandOf = (command: string | undefined): string | undefined =>
  command !== undefined && /^kodel agent login [a-z0-9-]+$/.test(command) ? command : undefined;

/** The board's words for why a project's starts stop, from the node's: short for the lane, whole for the banner. */
export function stopProblem(a: AutostartView, now: number = Date.now()): StopProblem | undefined {
  const stop = a.stop;
  if (stop?.kind === "limit") {
    const until = stop.until === undefined ? "" : ` until ${timeWords(stop.until, now)}`;
    return {
      code: "engine_limit",
      short: `Engine limit${until}`,
      long: `An agent hit its engine's usage limit: ${stop.line}. Nothing new starts${until}; then the node starts that agent again by itself.`,
      action: { kind: "pass_limit" },
    };
  }
  if (stop?.kind === "launch") {
    const command = commandOf(stop.command);
    const again =
      stop.until === undefined ? "" : ` It is tried again at ${timeWords(stop.until, now)}.`;
    return {
      code: "not_started",
      short: "Agent did not start",
      long: `The last agent did not start: ${stop.line.replace(/^the agent's command was not started: /, "")}.${again} No new task starts until it does.`,
      ...(command === undefined ? {} : { action: { kind: "command", command } }),
    };
  }
  if (stop?.kind === "dead" || a.why?.includes("in a row ended outside a wait") === true) {
    return {
      code: "agents_failed",
      short: "Paused: agents failed",
      long: "Three agents in a row ended before they reached a step that waits for you, so the node paused this project. Open their runs to see why, then turn the queue on again.",
      action: { kind: "resume" },
    };
  }
  const why = a.why;
  if (why === undefined) return undefined;
  const needs = connectorsOfRefusal(why);
  if (needs !== undefined) {
    return {
      code: "connectors",
      short: needsShort(needs),
      long: needsLong(needs),
      connectors: needs,
    };
  }
  const command = stop?.kind === "blocked" ? commandOf(stop.command) : undefined;
  const signIn = /\b(\w+) is not signed in for the agents' sandbox/.exec(why);
  // A reason short enough for the lane is said as it is; a long one gets a few words, and the whole of it in the banner.
  const shortWhy = why.replace(/; nothing is started$/, "");
  return {
    code:
      stop?.code ??
      (why.startsWith("no pipeline loads")
        ? "no_pipeline"
        : isNoStartRule(why)
          ? "no_rule"
          : "not_ready"),
    ...(stop?.engine === undefined ? {} : { engine: stop.engine }),
    short:
      signIn?.[1] !== undefined
        ? `${signIn[1]} is not signed in`
        : shortWhy.length <= 48
          ? shortWhy
          : "Cannot start tasks",
    long: why,
    ...(command === undefined ? {} : { action: { kind: "command", command } }),
    ...(stop?.kind === "blocked" || signIn !== null ? { readiness: true } : {}),
    ...(isNoStartRule(why) ? { rules: true } : {}),
  };
}

/**
 * `Paused · 20:37` (`Node paused` for the node's): what the head of the Queue says of a pause. A pause is a person's
 * choice, not a problem, so it is not named who made it; a queue stopped by a problem says why in `line` instead.
 */
export const pauseLine = (node: boolean, pause: AutostartPause, clock: (at: number) => string) =>
  `${node ? "Node paused" : "Paused"} · ${clock(pause.at)}`;

const fullWords = (f: NonNullable<AutostartView["full"]>): string =>
  f.workers >= f.max_workers
    ? `limit reached: ${f.workers} of ${f.max_workers} agents at work`
    : `limit reached: ${f.workers + f.waiting} of ${f.max_open} runs are open`;

/** What happens to a task the person makes now, by the project's Autostart. Pure. */
export function newTaskWords(a: AutostartView | undefined): string {
  if (a === undefined) return "Waits on the board.";
  const auto = a.autostart;
  if (!a.setting || auto?.enabled === false || auto?.hold_new === true || auto?.new_off === true)
    return "Starts when you start it.";
  // Something stops the starts for now (a pause, a limit, no pipeline): the board says what.
  return a.on ? "Starts automatically." : "Waits on the board.";
}

/**
 * The head of the Queue column for the projects on the board: one project (`all` false) or every one. Pure.
 */
export function queueHead(projects: readonly BoardProject[], all: boolean): QueueHead {
  const known = projects.flatMap((p) =>
    p.autostart === undefined ? [] : [{ id: p.id, a: p.autostart }],
  );
  const first = known[0];
  if (first === undefined) return { paused: false };
  if (!first.a.setting) {
    return {
      paused: true,
      line: "autostart is off in the node's settings",
      detail: "autostart: false in the node's projects.yaml: no task starts on its own",
    };
  }
  const node = first.a.node_paused;
  if (node !== undefined) return { target: { scope: "node" }, paused: true, pause: node };
  if (all) {
    const stopped = known.filter((k) => k.a.paused !== undefined || k.a.why !== undefined);
    const full = known.filter((k) => k.a.why === undefined && k.a.full !== undefined);
    const projects = [
      ...stopped.map((k) => ({
        id: k.id,
        why: k.a.paused === undefined ? (stopProblem(k.a)?.short ?? k.a.why ?? "") : "paused",
        paused: k.a.paused !== undefined,
      })),
      ...full.map((k) => ({
        id: k.id,
        why: k.a.full === undefined ? "" : fullWords(k.a.full),
        paused: false,
      })),
    ];
    const lines = projects.map((p) => `${p.id}: ${p.why}`);
    const [one] = lines;
    // One project that a problem stops: its banner over the board says why in full, as on that project's board.
    const only = stopped.length === 1 && full.length === 0 ? stopped[0] : undefined;
    const problem =
      only !== undefined && only.a.paused === undefined ? stopProblem(only.a) : undefined;
    return {
      target: { scope: "node" },
      paused: false,
      ...(problem === undefined || only === undefined ? {} : { problem, problem_project: only.id }),
      ...(one === undefined
        ? {}
        : {
            line: lines.length === 1 ? one : `${lines.length} projects do not start`,
            detail: lines.join("\n"),
            projects,
          }),
    };
  }
  const own = first.a;
  if (own.paused !== undefined) {
    return {
      target: { scope: "project", project: first.id },
      paused: true,
      pause: own.paused,
    };
  }
  // A pause after dead workers is lifted by the switch, as a person's pause is.
  const dead =
    own.stop?.kind === "dead" || own.why?.includes("in a row ended outside a wait") === true;
  const problem = stopProblem(own);
  if (problem !== undefined) {
    return {
      target: { scope: "project", project: first.id },
      paused: dead,
      line: problem.short,
      detail: problem.long,
      problem,
    };
  }
  const why = own.full === undefined ? undefined : fullWords(own.full);
  return {
    target: { scope: "project", project: first.id },
    paused: dead,
    ...(why === undefined ? {} : { line: why, detail: why }),
  };
}

/**
 * Whether the board shows "Where do your tasks come from?" in place of its columns (TASK-NXKZ): it is narrowed to one
 * project, and that project has read its tasks and has none in any state, no run or session, and no source but
 * kodel's own. A board of every project never shows it, even when one of them is empty.
 */
export function boardIsEmpty(input: {
  all: boolean;
  tasks: readonly unknown[] | undefined;
  sessions: number;
  sources: readonly { kind: string }[] | undefined;
}): boolean {
  return (
    !input.all &&
    input.tasks !== undefined &&
    input.tasks.length === 0 &&
    input.sessions === 0 &&
    input.sources !== undefined &&
    input.sources.every((s) => s.kind === "local")
  );
}

/** The one project the board is of: the filter's, or the only one the node serves under "All projects" (G-06). */
export const boardProject = (
  filter: { all: true } | { all: false; project: string },
  served: readonly string[],
): string | undefined =>
  filter.all ? (served.length === 1 ? served[0] : undefined) : filter.project;

/** Where the board leaves the kind of source the person picked, for the settings to open its form with. */
export const PENDING_SOURCE_KEY = "kodel.pendingSource";

/**
 * What the board's read of the tasks follows besides the runs: what the node says of each task of the projects shown
 * (`why_not`, the kinds of its holds). A task the node moved with no run changing (a pull request closed and its task
 * given back, F25 of the GitHub e2e) changes it, and the tasks are read again.
 */
export function tasksReadKey(
  projects: readonly { id: string; autostart?: AutostartView }[],
  shown: readonly string[],
): string {
  return projects
    .filter((p) => shown.includes(p.id))
    .map(
      (p) =>
        `${p.id}:${JSON.stringify(p.autostart?.why_not ?? {})}:${JSON.stringify(p.autostart?.holds ?? {})}`,
    )
    .join("\n");
}

/**
 * Reads the tasks of a project one at a time, and shows every answer while the project is still wanted: an answer is
 * never dropped because the runs changed while it was on its way (a tracker that takes longer to answer than the runs
 * take to change would leave the board without tasks). A read asked while one is on its way is made once, after it.
 * A read that fails shows nothing; the next one is asked as usual.
 */
export function tasksReader<R>(
  read: (project: string) => Promise<R[] | undefined>,
  show: (project: string, rows: R[] | undefined) => void,
  wanted: (project: string) => boolean,
): (project: string) => void {
  const reads = new Map<string, { again: boolean }>();
  const ask = (project: string): void => {
    const busy = reads.get(project);
    if (busy !== undefined) {
      busy.again = true;
      return;
    }
    const mine = { again: false };
    reads.set(project, mine);
    read(project)
      .then(
        (rows) => {
          if (wanted(project)) show(project, rows);
        },
        () => undefined,
      )
      .finally(() => {
        reads.delete(project);
        if (mine.again && wanted(project)) ask(project);
      });
  };
  return ask;
}

/**
 * The tasks of the board after one read of a project's: a read that failed keeps the rows shown (one bad answer does
 * not empty the Backlog), and `undefined` (tasks off) stays only where nothing was read yet.
 */
export function tasksAfterRead<R>(
  old: ReadonlyMap<string, R[] | undefined>,
  project: string,
  rows: R[] | undefined,
): ReadonlyMap<string, R[] | undefined> {
  if (rows === undefined && old.get(project) !== undefined) return old;
  return new Map(old).set(project, rows);
}

/** Whether an empty Queue offers Autostart: settings that cannot be read are repaired, not turned on. */
export const offersAutostart = (view: Pick<QueueView, "autostart">): boolean =>
  !view.autostart.enabled && view.autostart.readable;
