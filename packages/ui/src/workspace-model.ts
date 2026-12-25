/**
 * The workspace of a wide screen (the desktop app, the web UI on a computer): where the page is, the sessions in
 * its left column and the windows of its right one. Pure, so a test reads it without a browser.
 */
import type { ManagerView, Session, WorkerView } from "@kodel-ai/node-client";

/** What the centre of the workspace shows. A task or a run's panel is not a place: it opens a window on the right. */
export type WsRoute =
  /** The Inbox: what waits for the person, in every project. */
  | { kind: "home" }
  /** The board of the project picked on the left. */
  | { kind: "board" }
  | { kind: "run"; id: string }
  /** The task screen of a run: its feed. Its panel is a window of the right column. */
  | { kind: "work"; project: string; run: string }
  | { kind: "step"; id: string; index: number | "journal" }
  | { kind: "manager"; id: string }
  | { kind: "worker"; project: string; wid: string }
  | { kind: "tasks" }
  /** A project's settings, at one section of their menu (`settings-menu.ts`); its first one without. */
  | { kind: "settings"; project: string; section?: string }
  /** The node's settings, at one section of the same menu. */
  | { kind: "readiness"; section?: string }
  | { kind: "node-add" }
  | { kind: "task-new"; project?: string }
  | { kind: "onboarding" }
  /** The pipelines of the project picked on the left; one pipeline; a new one; an agent's proposal. */
  | { kind: "pipelines" }
  | { kind: "pipeline"; project: string; name: string }
  | { kind: "pipeline-new"; project?: string }
  | { kind: "proposal"; project: string; name: string }
  /**
   * Plugins: the catalog (Browse) or the plugins developed on the node (Develop), New plugin filled from an agent's
   * proposal; one plugin developed on the node, at one of its conversations or at the latest.
   */
  | { kind: "plugins"; tab?: PluginsTab; proposal?: string }
  | { kind: "plugin"; id: string; session?: string };

/** Where an address leads: a place in the centre, or a task or a run's panel to open on the right. */
export type WsTarget =
  | { route: WsRoute }
  | { task: string; project?: string }
  | { run: string; project: string };

/** The address of a pipeline of `project`. */
export const pipelineHash = (project: string, name: string): string =>
  `#/pipeline/${encodeURIComponent(project)}/${encodeURIComponent(name)}`;

/** The address of an agent's proposal of a pipeline. */
export const proposalHash = (project: string, name: string): string =>
  `#/proposal/${encodeURIComponent(project)}/${encodeURIComponent(name)}`;

/** The tabs of Plugins, with their titles. Installed comes with installing from the catalog (TASK-Y5R7). */
export type PluginsTab = "browse" | "installed" | "develop";
export const PLUGINS_TABS: readonly (readonly [PluginsTab, string])[] = [
  ["browse", "Browse"],
  ["installed", "Installed"],
  ["develop", "Develop"],
];

/** The address of Plugins, at one of its tabs (Browse without one). */
export const pluginsHash = (tab?: PluginsTab): string =>
  tab === undefined ? "#/plugins" : `#/plugins/${tab}`;

/** The address of the Plugins window with New plugin filled from an agent's proposal. */
export const pluginProposalHash = (proposal: string): string =>
  `#/plugins/proposal/${encodeURIComponent(proposal)}`;

/** The address of a plugin developed on the node, at one of its conversations or at the latest. */
export const pluginHash = (id: string, session?: string): string =>
  `#/plugin/${encodeURIComponent(id)}${session === undefined ? "" : `/${encodeURIComponent(session)}`}`;

/** The address of a session started by hand. */
export const workerHash = (project: string, wid: string): string =>
  `#/worker/${encodeURIComponent(project)}/${encodeURIComponent(wid)}`;

/** The address of the task screen of a run of `project`. */
export const workHash = (project: string, run: string): string =>
  `#/work/${encodeURIComponent(project)}/${encodeURIComponent(run)}`;

/** The address that opens the window of a run's panel beside the place, which stays (a board card's status). */
export const runWindowHash = (project: string, run: string): string =>
  `${workHash(project, run)}/run`;

/** The address of a task's window; with its project, so a board of every project opens the right one. */
export const taskHash = (key: string, project?: string): string =>
  `#/task/${encodeURIComponent(key)}${project === undefined ? "" : `?project=${encodeURIComponent(project)}`}`;

const decode = (part: string): string | undefined => {
  try {
    return decodeURIComponent(part);
  } catch {
    return undefined;
  }
};

/**
 * The place an address names. The addresses of the narrow screens lead to the same things here (`#/runs` is the
 * home, `#/task/<key>` a window), so a link a shared screen makes works in both.
 */
export function targetOf(hash: string): WsTarget {
  const step = /^#\/run\/([^/]+)\/(?:step\/(\d+)|(journal))$/.exec(hash);
  if (step?.[1]) {
    const id = decode(step[1]);
    if (id !== undefined) {
      return { route: { kind: "step", id, index: step[3] ? "journal" : Number(step[2]) } };
    }
  }
  const task = /^#\/task\/([^/?]+)(?:\?project=([^&]+))?$/.exec(hash);
  if (task?.[1]) {
    const key = decode(task[1]);
    const project = task[2] === undefined ? undefined : decode(task[2]);
    if (key !== undefined && (task[2] === undefined || project !== undefined)) {
      return project === undefined ? { task: key } : { task: key, project };
    }
  }
  const work = /^#\/work\/([^/]+)\/([^/]+)(?:(\/run)|\/review\/([^/]+))?$/.exec(hash);
  if (work?.[1] && work[2]) {
    const project = decode(work[1]);
    const run = decode(work[2]);
    if (project !== undefined && run !== undefined) {
      if (work[3] !== undefined) return { run, project };
      // The review of a gate had an address of its own once; it is done in the feed now.
      return { route: { kind: "work", project, run } };
    }
  }
  const worker = /^#\/worker\/([^/]+)\/([^/]+)$/.exec(hash);
  if (worker?.[1] && worker[2]) {
    const project = decode(worker[1]);
    const wid = decode(worker[2]);
    if (project !== undefined && wid !== undefined) {
      return { route: { kind: "worker", project, wid } };
    }
  }
  const one = /^#\/(run|manager)\/([^/]+)$/.exec(hash);
  if (one?.[1] && one[2]) {
    const id = decode(one[2]);
    if (id !== undefined) {
      return { route: one[1] === "run" ? { kind: "run", id } : { kind: "manager", id } };
    }
  }
  const pipe = /^#\/(pipeline|proposal)\/([^/]+)\/([^/]+)$/.exec(hash);
  if (pipe?.[2] && pipe[3]) {
    const project = decode(pipe[2]);
    const name = decode(pipe[3]);
    if (project !== undefined && name !== undefined) {
      return { route: { kind: pipe[1] === "proposal" ? "proposal" : "pipeline", project, name } };
    }
  }
  if (hash === "#/pipelines") return { route: { kind: "pipelines" } };
  if (hash === "#/plugins") return { route: { kind: "plugins" } };
  const tab = /^#\/plugins\/(browse|installed|develop)$/.exec(hash)?.[1];
  if (tab === "browse" || tab === "installed" || tab === "develop")
    return { route: { kind: "plugins", tab } };
  const fromProposal = /^#\/plugins\/proposal\/([^/]+)$/.exec(hash);
  if (fromProposal?.[1]) {
    const proposal = decode(fromProposal[1]);
    if (proposal !== undefined) return { route: { kind: "plugins", proposal } };
  }
  const plugin = /^#\/plugin\/([^/]+)(?:\/([^/]+))?$/.exec(hash);
  if (plugin?.[1]) {
    const id = decode(plugin[1]);
    const session = plugin[2] === undefined ? undefined : decode(plugin[2]);
    if (id !== undefined && (plugin[2] === undefined || session !== undefined)) {
      return {
        route: session === undefined ? { kind: "plugin", id } : { kind: "plugin", id, session },
      };
    }
  }
  const fresh = /^#\/pipeline-new(?:\/([^/]+))?$/.exec(hash);
  if (fresh) {
    const project = fresh[1] === undefined ? undefined : decode(fresh[1]);
    return {
      route: project === undefined ? { kind: "pipeline-new" } : { kind: "pipeline-new", project },
    };
  }
  const settings = /^#\/settings\/([^/]+)(?:\/([a-z-]+))?$/.exec(hash);
  if (settings?.[1]) {
    const project = decode(settings[1]);
    if (project !== undefined)
      return {
        route:
          settings[2] === undefined
            ? { kind: "settings", project }
            : { kind: "settings", project, section: settings[2] },
      };
  }
  if (hash === "#/tasks") return { route: { kind: "tasks" } };
  if (hash === "#/board") return { route: { kind: "board" } };
  // The node's settings; `#/readiness` is its older address, still opened by links made before.
  if (hash === "#/node" || hash === "#/readiness") return { route: { kind: "readiness" } };
  const node = /^#\/node\/([a-z-]+)$/.exec(hash);
  if (node?.[1]) return { route: { kind: "readiness", section: node[1] } };
  if (hash === "#/node-add") return { route: { kind: "node-add" } };
  const made = /^#\/task-new(?:\/([^/]+))?$/.exec(hash);
  if (made) {
    const project = made[1] === undefined ? undefined : decode(made[1]);
    return { route: project === undefined ? { kind: "task-new" } : { kind: "task-new", project } };
  }
  if (hash === "#/onboarding") return { route: { kind: "onboarding" } };
  return { route: { kind: "home" } };
}

/** The address of a place, the one `targetOf` reads back. */
export function hashOf(route: WsRoute): string {
  switch (route.kind) {
    case "home":
      return "#/";
    case "board":
      return "#/board";
    case "run":
      return `#/run/${encodeURIComponent(route.id)}`;
    case "step":
      return `#/run/${encodeURIComponent(route.id)}/${
        route.index === "journal" ? "journal" : `step/${route.index}`
      }`;
    case "work":
      return workHash(route.project, route.run);
    case "manager":
      return `#/manager/${encodeURIComponent(route.id)}`;
    case "worker":
      return workerHash(route.project, route.wid);
    case "tasks":
      return "#/tasks";
    case "settings":
      return settingsHash(route.project, route.section);
    case "readiness":
      return route.section === undefined ? "#/node" : `#/node/${route.section}`;
    case "node-add":
      return "#/node-add";
    case "task-new":
      return route.project === undefined
        ? "#/task-new"
        : `#/task-new/${encodeURIComponent(route.project)}`;
    case "onboarding":
      return "#/onboarding";
    case "pipelines":
      return "#/pipelines";
    case "pipeline":
      return pipelineHash(route.project, route.name);
    case "proposal":
      return proposalHash(route.project, route.name);
    case "pipeline-new":
      return route.project === undefined
        ? "#/pipeline-new"
        : `#/pipeline-new/${encodeURIComponent(route.project)}`;
    case "plugins":
      return route.proposal === undefined
        ? pluginsHash(route.tab)
        : pluginProposalHash(route.proposal);
    case "plugin":
      return pluginHash(route.id, route.session);
  }
}

/** The work of the left column: one entry a task, its latest run, and one a run of no task. */
export interface WorkEntry {
  project: string;
  run: Session;
}

/** A run that no longer works or waits: done, canceled, failed, or one the node cannot read. */
const ended = (s: Session) => s.status !== "running" && s.status !== "waiting";

/**
 * The newest first: a run's id sorts by its start time (`r_<time in base 36>_…`); a run that waits or works stays
 * above the ended ones.
 */
const byWork = (a: WorkEntry, b: WorkEntry) =>
  Number(ended(a.run)) - Number(ended(b.run)) ||
  (a.run.id < b.run.id ? 1 : a.run.id > b.run.id ? -1 : 0);

/**
 * The work of the projects, as one feed a task: the latest run of each task, and each run of no task. The agents a
 * run started are not listed one by one: the run's entry leads to its feed, where all of them are. A task whose run
 * failed and that was started again is listed by its new run, so the failure leaves the list.
 */
export function workOf(runs: ReadonlyMap<string, { sessions: readonly Session[] }>): WorkEntry[] {
  const out: WorkEntry[] = [];
  for (const [project, got] of runs) {
    const latest = new Map<string, Session>();
    for (const run of got.sessions) {
      if (run.taskKey === undefined) {
        out.push({ project, run });
        continue;
      }
      // The run that still works or waits is the task's current one, whatever an ended run's id says.
      const known = latest.get(run.taskKey);
      if (known === undefined || byWork({ project, run }, { project, run: known }) < 0) {
        latest.set(run.taskKey, run);
      }
    }
    for (const run of latest.values()) out.push({ project, run });
  }
  return out.sort(byWork);
}

/** One line of Work: a run (a task's latest, or one of no task), or a session a person opened by hand. */
export type WorkItem =
  | { kind: "run"; project: string; run: Session; at: number }
  | {
      kind: "session";
      project: string;
      worker: WorkerView;
      /** How many older sessions on the same task this one stands for. */
      folded: number;
      at: number;
    };

/** The groups of Work, in the order the column shows them. */
export interface WorkGroups {
  waiting: WorkItem[];
  failed: WorkItem[];
  working: WorkItem[];
  done: WorkItem[];
}

/** How many lines of Working the column shows before "More". Waiting and Failed are always shown whole. */
export const WORKING_SHOWN = 5;

/** How many managers the column shows before "More", the latest first. */
export const MANAGERS_SHOWN = 5;

/** How long an ended run or session stays in Work, unless the person set it (`app.work.keep_days`). */
export const WORK_KEEP_DAYS = 2;

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Whether a line of Work is the person's. A node has one person for now, so everything on it is theirs; with more
 * people this is where a run started by someone else, or a session someone else opened, is left out.
 */
export const isMine = (_item: WorkItem): boolean => true;

const groupOfRun = (run: Session): keyof WorkGroups => {
  switch (dotOf(run)) {
    case "wait":
      return "waiting";
    case "fail":
      return "failed";
    case "run":
      return "working";
    default:
      return "done";
  }
};

/**
 * Where a session opened by hand stands: working while its agent takes a turn, waiting for the person once the turn
 * ended (`turn: idle`), failed when its holder was lost, done when it exited or was stopped. A node that does not say
 * how its turn stands (an older one) has a live session working.
 */
const groupOfSession = (w: WorkerView): keyof WorkGroups => {
  if (w.state === "running" || w.state === "starting") {
    return w.turn === "idle" ? "waiting" : "working";
  }
  return w.state === "lost" ? "failed" : "done";
};

/**
 * Work: the runs (`workOf`) and the sessions a person opened by hand, of every project, in one list a group. A
 * session on a task stands for the older ones on the same task. What ended (done, failed) stays for `keepDays`, the
 * newest first in each group.
 */
export function workGroupsOf(
  runs: ReadonlyMap<string, { sessions: readonly Session[] }>,
  workers: ReadonlyMap<string, readonly WorkerView[]>,
  now: number,
  keepDays: number = WORK_KEEP_DAYS,
): WorkGroups {
  const groups: WorkGroups = { waiting: [], failed: [], working: [], done: [] };
  const since = now - keepDays * DAY_MS;
  const put = (group: keyof WorkGroups, item: WorkItem) => {
    if (!isMine(item)) return;
    if ((group === "done" || group === "failed") && item.at < since) return;
    groups[group].push(item);
  };
  for (const entry of workOf(runs)) {
    put(groupOfRun(entry.run), {
      kind: "run",
      project: entry.project,
      run: entry.run,
      at: entry.run.since,
    });
  }
  for (const [project, list] of workers) {
    const byTask = new Map<string, WorkItem & { kind: "session" }>();
    for (const worker of [...list].sort((a, b) => b.last_at - a.last_at)) {
      const head = worker.task === undefined ? undefined : byTask.get(worker.task);
      if (head !== undefined) {
        head.folded += 1;
        continue;
      }
      const item: WorkItem & { kind: "session" } = {
        kind: "session",
        project,
        worker,
        folded: 0,
        at: worker.last_at,
      };
      if (worker.task !== undefined) byTask.set(worker.task, item);
      put(groupOfSession(worker), item);
    }
  }
  for (const list of Object.values(groups) as WorkItem[][]) list.sort((a, b) => b.at - a.at);
  return groups;
}

/** The address a line of Work opens: a run's task screen, or the session. */
export const workItemHash = (item: WorkItem): string =>
  item.kind === "run"
    ? workHash(item.project, item.run.id)
    : workerHash(item.project, item.worker.wid);

/**
 * The left column below the project: the manager sessions of the node, the latest first, and Work. Neither depends on
 * the project picked: a manager may look after several, and Work lists the person's work of all of them.
 */
export function leftColumnOf(
  managers: readonly ManagerView[] | null | undefined,
  workers: ReadonlyMap<string, readonly WorkerView[]>,
  runs: ReadonlyMap<string, { sessions: readonly Session[] }>,
  now: number,
  keepDays: number = WORK_KEEP_DAYS,
): { managers: ManagerView[]; work: WorkGroups } {
  return {
    managers: [...(managers ?? [])].sort((a, b) => b.last_at - a.last_at),
    work: workGroupsOf(runs, workers, now, keepDays),
  };
}

/** The project a run belongs to, as the node's lists have it. */
export function projectOfRun(
  runs: ReadonlyMap<string, { sessions: Session[] }>,
  id: string,
): string | undefined {
  for (const [project, got] of runs) {
    if (got.sessions.some((s) => s.id === id)) return project;
  }
  return undefined;
}

/**
 * The colour of a session's dot: what it asks of the person first. Green is only for a run that passed: a canceled
 * one is neutral (`off`), a failed one red.
 */
export type Dot = "wait" | "fail" | "run" | "done" | "off";

export function dotOf(s: Session): Dot {
  switch (s.status) {
    case "waiting":
      return "wait";
    case "failed":
    case "unreadable":
      return "fail";
    case "running":
      // Its agent ended outside a wait, or stopped at its step: the person is wanted.
      return s.agentExited !== undefined ? "fail" : s.agentStopped !== undefined ? "wait" : "run";
    case "done":
      return "done";
    case "canceled":
      return "off";
  }
}

/** The words the engine puts in a waiting run's `step` instead of a step's slug. */
const NEED_WORDS = new Set(["approve", "answer", "paused", "pipeline edit", "hand edit"]);

/**
 * The step a run is at, by its slug. A waiting run's `step` is the engine's word for what waits (`approve`, `paused`),
 * not a step: the gate or the pause the person decides names it.
 */
export function runStepOf(s: Session): string | undefined {
  if (s.status !== "waiting") return s.step || undefined;
  return (
    s.decisions?.[0]?.node ??
    /«([^»]+)»/.exec(s.headline ?? "")?.[1] ??
    (NEED_WORDS.has(s.step) ? undefined : s.step || undefined)
  );
}

/** Where a run stands, in the words a person reads on its card and in its task's window: `waiting for you · plan`. */
export function runStateText(s: Session): string {
  const at = (word: string) => {
    const step = runStepOf(s);
    return step ? `${word} · ${step}` : word;
  };
  switch (s.status) {
    case "waiting":
      switch (s.need) {
        case "paused":
          return at("paused");
        case "pipeline_edit":
          return "pipeline change";
        case "hand_edit":
          return "edited by hand";
        case "answer":
          return at("question for you");
        default:
          return at("waiting for you");
      }
    case "failed":
      return at("failed");
    case "unreadable":
      return "can't be read";
    case "running":
      return s.step;
    case "canceled":
      return "canceled";
    case "done":
      return "done";
  }
}

/**
 * What a panel right of the centre shows (panels-model.ts): a task (its card, runs, sessions and comments), a run's
 * panel (its steps, changes, time and actions), whose id is the run's, a file a run changed or kept, whose id is
 * `fileWinId`, or a step of a pipeline, whose id is `stepWinId`, or where a run or a session works (its Workspace),
 * whose id is `run:<id>` or `session:<wid>`. With its project: two projects may each have a task of the same key.
 */
export interface WinRef {
  kind:
    | "task"
    | "run"
    | "file"
    | "step"
    | "workspace"
    | "files"
    | "history"
    | "wfile"
    | "plugin"
    /** A plugin of the catalog (TASK-Y5R7), by its id: the node's, no project. */
    | "catalog-plugin"
    /** The change of a run's pipeline that waits for the person, by the run's id. */
    | "pipeline-change"
    /** A plugin installed on the node (TASK-Y5R7, task 5), by its id: its one record, no project. */
    | "installed-plugin"
    /** A panel of a plugin (TASK-RDET part 3): `<run> <plugin> <name> <args as a query>`, by `panelWinId`. */
    | "plugin-panel"
    /** A skill of the project or the node in its form (`docs/skills.md`): `new`, or its ref (`project.x`, `node.x`). */
    | "skill"
    /** A skill an agent proposed (`docs/skills.md`, "Proposals"), by its id: the node's, no project. */
    | "skill-proposal"
    /** The live screen of a plugin's sidecar (the browser beside an agent), by `screenWinId`. */
    | "screen";
  id: string;
  project?: string;
}

/**
 * A file of a run as its window shows it: a path the run changed, or an attachment's key (`/attachment:<name>@<v>`);
 * with `since`, its changes since the run reached that gate, else since the run's start.
 */
export interface FileRef {
  run: string;
  path: string;
  since?: { node: string; attempt: number };
}

const FILE_SEP = "\u001f";

/** The id of a file's window: the same file over the same window of changes is one window. */
export const fileWinId = (f: FileRef): string =>
  [f.run, f.path, f.since ? `${f.since.node}:${f.since.attempt}` : ""].join(FILE_SEP);

/** The file a window's id names; none for an id that is not one. */
export function fileRefOf(id: string): FileRef | undefined {
  const [run, path, since, ...rest] = id.split(FILE_SEP);
  if (!run || !path || since === undefined || rest.length > 0) return undefined;
  if (since === "") return { run, path };
  const at = since.lastIndexOf(":");
  const attempt = Number(since.slice(at + 1));
  if (at <= 0 || !Number.isInteger(attempt)) return undefined;
  return { run, path, since: { node: since.slice(0, at), attempt } };
}

/** The id of a step's window: the pipeline and the step. */
export const stepWinId = (pipeline: string, slug: string): string =>
  `${pipeline}${FILE_SEP}${slug}`;

/** The pipeline and the step a step window's id names. */
export function stepRefOf(id: string): { pipeline: string; slug: string } | undefined {
  const [pipeline, slug, ...rest] = id.split(FILE_SEP);
  if (!pipeline || !slug || rest.length > 0) return undefined;
  return { pipeline, slug };
}

/** The name a file's window is titled with: the file's own, or an attachment's without its version. */
export function fileName(path: string): string {
  const bare = path.startsWith("/attachment:")
    ? path.slice("/attachment:".length).replace(/@\d+$/, "")
    : path;
  return bare.slice(bare.lastIndexOf("/") + 1);
}

/** The version of an attachment's key (`/attachment:<name>@<v>`); undefined for a project file. */
export function attachmentVersion(path: string): number | undefined {
  if (!path.startsWith("/attachment:")) return undefined;
  const m = /@(\d+)$/.exec(path);
  return m?.[1] === undefined ? undefined : Number(m[1]);
}

/**
 * An attachment shown at a version older than the latest the run kept: the two versions and the latest's key, to
 * say so and to open the latest. Undefined for a project file, or for the latest itself.
 */
export function olderVersionOf(
  path: string,
  artifacts: readonly { name: string; fileId?: string }[],
): { shown: number; latest: number; latestPath: string } | undefined {
  const shown = attachmentVersion(path);
  if (shown === undefined) return undefined;
  const name = path.slice("/attachment:".length).replace(/@\d+$/, "");
  const latestPath = artifacts.find((a) => a.name === name)?.fileId;
  const latest = latestPath === undefined ? undefined : attachmentVersion(latestPath);
  if (latestPath === undefined || latest === undefined || latest <= shown) return undefined;
  return { shown, latest, latestPath };
}

/** The window an address opens beside the place, or none for an address of a place. */
export function windowOf(target: WsTarget): WinRef | undefined {
  if ("task" in target) {
    return {
      kind: "task",
      id: target.task,
      ...(target.project === undefined ? {} : { project: target.project }),
    };
  }
  if ("run" in target) return { kind: "run", id: target.run, project: target.project };
  return undefined;
}

/**
 * The runs of a task as its source lists them, and after them the runs of the node's stream tied to it that the
 * source does not list yet: a task's tracker (GitHub) learns of a run later than the node, and until then the card
 * offered Start for a task autostart had already begun (F34).
 */
export function withStreamedRuns(
  runs: readonly string[],
  taskKey: string,
  sessions: readonly Session[] | undefined,
): string[] {
  const mine = (sessions ?? []).filter((s) => s.taskKey === taskKey);
  // An open run is the latest one, listed or not: a task has one open run at most, and a tracker may have missed
  // an earlier run that finished (F34).
  const open = new Set(
    mine.filter((s) => s.status === "running" || s.status === "waiting").map((s) => s.id),
  );
  const unlisted = mine.filter((s) => !runs.includes(s.id) && !open.has(s.id)).map((s) => s.id);
  return [...runs.filter((r) => !open.has(r)), ...unlisted, ...open];
}

/**
 * The runs of a task as its window shows them: the latest, which its Open leads to, and the earlier ones, folded into
 * one line that says how they ended. A task keeps its runs oldest first.
 */
export function taskRunsOf(
  runs: readonly string[],
  sessions: readonly Session[] | undefined,
): { latest: string | undefined; earlier: string[]; ended: string } {
  const latest = runs.at(-1);
  const earlier = runs.slice(0, -1).reverse();
  const words: string[] = [];
  for (const id of earlier) {
    const status = sessions?.find((s) => s.id === id)?.status;
    const word = status === "done" ? "completed" : status;
    if (word !== undefined && !words.includes(word)) words.push(word);
  }
  return { latest, earlier, ended: words.join(", ") };
}

/**
 * A comment kodel wrote on a task for a run (`started by run …`, `run … canceled`), as a grey line of the window
 * ("Run started"); undefined for a person's comment, which is shown as it is. A comment with an author is a person's.
 */
export function systemCommentOf(c: { text: string; by?: string }): string | undefined {
  if (c.by !== undefined && c.by !== "") return undefined;
  const text = c.text.trim();
  const started = /^(started|restarted) by run \S+$/.exec(text);
  if (started) return `Run ${started[1]}`;
  if (/^done: run \S+ completed$/.test(text)) return "Run completed, task done";
  const ended = /^run \S+ (\w+)$/.exec(text);
  if (ended) return `Run ${ended[1]}`;
  return undefined;
}

/** The address of the settings of a project. */
export const settingsHash = (project: string, section?: string): string =>
  `#/settings/${encodeURIComponent(project)}${section === undefined ? "" : `/${section}`}`;

/** The address of a section of the node's settings. */
export const nodeSettingsHash = (section: string): string => `#/node/${section}`;

/** Whether a run's title is a slug of its branch (`percent-coupons-lose-a-cent-on-multi-lin`), not words. */
export const isSlugTitle = (title: string): boolean =>
  /^[a-z0-9]+(?:-[a-z0-9]+)+$/.test(title.trim());

/** The projects whose listed work has a task run headed by a slug: their tasks are read for the titles. */
export function slugTaskProjects(work: readonly WorkEntry[]): string[] {
  return [
    ...new Set(
      work
        .filter((w) => w.run.taskKey !== undefined && isSlugTitle(w.run.title))
        .map((w) => w.project),
    ),
  ].sort();
}

/**
 * The words a run is shown with (F22): a run of a task whose own title is a slug of its branch is headed by the task's
 * title, as the project lists it now, else as the run was given it; any other run by its own title.
 */
export function runTitleOf(
  run: Pick<Session, "title" | "taskKey" | "taskTitle">,
  tasks?: readonly { key: string; title: string }[],
): string {
  if (run.taskKey === undefined || !isSlugTitle(run.title)) return run.title;
  const listed = tasks?.find((t) => t.key === run.taskKey)?.title.trim();
  return listed || run.taskTitle?.trim() || run.title;
}

/** The words a work entry is listed with: its task's title when the run's own is a slug. */
export function workTitle(
  entry: WorkEntry,
  tasks: ReadonlyMap<string, readonly { key: string; title: string }[] | undefined>,
): string {
  return runTitleOf(entry.run, tasks.get(entry.project));
}

/**
 * The row of the left column the open place is: a run, a manager, a task's work or a session; nothing for every other
 * place (the board, a project's settings, the node's), so no row looks open there.
 */
export function leftCurrentOf(route: WsRoute): string | undefined {
  switch (route.kind) {
    case "run":
    case "step":
    case "manager":
      return route.id;
    case "work":
      return route.run;
    case "worker":
      return `${route.project}/${route.wid}`;
    default:
      return undefined;
  }
}

/** A plugin's panel as a window's id: the run it shows, the plugin, the panel's name and its arguments. */
export interface PluginPanelRef {
  run: string;
  plugin: string;
  name: string;
  args: Record<string, string>;
}

export const panelWinId = (r: PluginPanelRef): string =>
  `${r.run} ${r.plugin} ${r.name} ${new URLSearchParams(r.args).toString()}`;

export function panelRefOf(id: string): PluginPanelRef | undefined {
  const [run, plugin, name, query] = id.split(" ");
  if (!run || !plugin || !name) return undefined;
  return { run, plugin, name, args: Object.fromEntries(new URLSearchParams(query ?? "")) };
}
