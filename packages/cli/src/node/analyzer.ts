/**
 * The analyzer of the node (TASK-JVAR): for every project whose person turned it on, it keeps the top `ahead` tasks
 * of the Backlog analyzed, so the prioritizer always has them, and it analyzes the tasks a person asks for.
 *
 * It only annotates. It never changes a task, writes nothing to the tracker, starts no run and puts nothing in front
 * of the person: what it keeps is under the state base (`@kodel-ai/local`, `analysis/store.ts`). One call of an
 * agent at a time on the whole node, outside the places of the executor.
 *
 * What it reads by itself is bounded three ways: a task it read in the last hour is not read again by itself (an edit
 * loop), at most `10 × ahead` calls of its own in 24 hours (then it stops until the person changes its settings or
 * asks for an analysis), and three engine failures in a row stop it the same way.
 */

import {
  type AnalyzerCallInput,
  type AnalyzerCallResult,
  analysisPromptHash,
  analysisRecordStamp,
  analysisTaskHash,
  analyzeTask,
  appendLedgerLine,
  engineSignedIn,
  readAnalysisRecord,
  readAnalyzerSettings,
  readLedger,
  setAnalyzerSettings,
  writeAnalysisRecord,
} from "@kodel-ai/local";
import type { ProcessSandbox } from "@kodel-ai/pipeline-core";
import {
  ANALYZER_DEFAULT_PROMPT,
  type AnalysisRecord,
  type AnalyzedTask,
  type AnalyzerSettings,
  type AnalyzerSettingsPatch,
  analysisIsFresh,
  DEFAULT_ANALYZER_SETTINGS,
  type LedgerLine,
} from "@kodel-ai/pipeline-core/analysis";

/** Every task of a project is kept under one source name: keys are unique within a project. */
export const ANALYSIS_SOURCE = "tasks";
/** How often the node looks whether the Backlog needs an analysis. */
export const ANALYZER_TICK_MS = 60_000;
/** A task the analyzer read by itself is not read again by itself sooner. */
export const ANALYZER_COOLDOWN_MS = 60 * 60_000;
/** A task whose call failed is not tried again by itself sooner. */
export const ANALYZER_RETRY_MS = 24 * 60 * 60_000;
/** Calls of its own in 24 hours, as a multiple of `ahead`, before the analyzer stops. */
export const ANALYZER_CAP_FACTOR = 10;
/** Engine failures in a row before the analyzer stops. */
export const ANALYZER_BROKEN_IN_A_ROW = 3;
/** The most keys one request may ask for. */
export const ANALYZER_REQUEST_MAX = 500;

const DAY_MS = 24 * 60 * 60_000;

/** One task of a project's Backlog, in order. */
export interface BacklogTask {
  key: string;
  /** When the task last changed in its tracker (milliseconds). */
  changedAt?: number;
}

/** What the analyzer needs of one project the node serves. */
export interface AnalyzerProject {
  id: string;
  /** The project's checkout. */
  root: string;
  /** The project's folder relative to the state base (`projects/<id>`). */
  folder(): Promise<string>;
  /** The Backlog in its order; `undefined` when the tasks cannot be read now. */
  backlog(): Promise<BacklogTask[] | undefined>;
  /** One task as the agent reads it, with when it last changed; `undefined` when it is gone. */
  task(key: string): Promise<(AnalyzedTask & { updatedAt?: string }) | undefined>;
  /** The project's own redaction (its rules besides kodel's); absent: kodel's alone, as the runner applied it. */
  redact?: (text: string) => string;
}

export interface AnalyzerServiceDeps {
  base: string;
  env: Record<string, string | undefined>;
  now(): number;
  projects(): AnalyzerProject[];
  /** The sandbox of the node's agents; absent where agents run without one. */
  sandbox?: () => ProcessSandbox | undefined;
  /** A project's analysis changed: the pages are told. */
  changed?(id: string): void;
  log(line: string): void;
  /** For tests: the call of the agent. */
  analyze?: (input: AnalyzerCallInput) => Promise<AnalyzerCallResult>;
  tickMs?: number;
}

/** Why the analyzer of a project does not read by itself now. */
export interface AnalyzerStop {
  /** `held`: a person pressed Stop; `cap`: the calls of 24 hours reached the cap (it lifts as they age out). */
  kind: "broken" | "cap" | "held";
  why: string;
  at: string;
}

/** One task of the Backlog as the window shows it. */
export interface AnalysisMark {
  key: string;
  status: "none" | "done" | "stale" | "failed" | "changed";
  /** Inside the top `ahead`. */
  window: boolean;
  analyzed_at?: string;
  /** Written with another prompt than the current one. */
  other_prompt?: boolean;
  /** The first lines of the text. */
  peek?: string;
  last_failure?: { at: string; problem: string };
}

export interface AnalysisView {
  settings: AnalyzerSettings;
  default_prompt: string;
  /** Whether the engine can sign in for the sandbox; absent without a sandbox. */
  signed_in?: boolean;
  sandbox: "none" | "disk" | "docker";
  backlog: number;
  /** Tasks of the top `ahead` with a fresh analysis. */
  ready: number;
  /** Tasks of the Backlog with no analysis at all. */
  not_analyzed: number;
  marks: AnalysisMark[];
  /** The task being read now. */
  running?: string;
  /** The tasks a person asked for, still to be read. */
  queued: string[];
  /** The tasks it will read by itself next, in order. */
  due: string[];
  stopped?: AnalyzerStop;
  /** Calls of its own in the last 24 hours, and how many it may make. */
  calls_24h: number;
  cap: number;
  /** The mean cost of a call, from the ledger; absent until a call said its cost. */
  usd_per_call?: number;
  tasks_unreadable?: boolean;
  /** The settings on disk cannot be read: these are the defaults, and a save writes over them. */
  settings_problem?: string;
}

/** A project the node does not serve (now): the route answers 404, not 500. */
export class NoSuchProject extends Error {
  constructor() {
    super("no such project");
  }
}

export interface AnalysisTaskView {
  record?: AnalysisRecord;
  fresh: boolean;
  other_prompt: boolean;
  /** Being read now. */
  running: boolean;
  /** Waits its turn: asked for, or due by itself. */
  waiting: boolean;
}

export type AnalysisRequest = { analyze: "all" | string[] } | { settings: AnalyzerSettingsPatch };

export interface AnalyzerService {
  view(id: string): Promise<AnalysisView>;
  task(id: string, key: string): Promise<AnalysisTaskView>;
  request(id: string, request: AnalysisRequest, by: string): Promise<AnalysisView>;
  /** Stops the call of the project and forgets what a person asked for. */
  stop(id: string): Promise<void>;
  /** One look at every project; for tests. */
  tick(): Promise<void>;
  /** Waits until no call is going and nothing is due; for tests. */
  idle(): Promise<void>;
  close(): Promise<void>;
}

interface Job {
  project: string;
  key: string;
  trigger: "auto" | "manual";
}

interface ProjectState {
  manual: string[];
  broken: number;
  /** Stopped by a person or by a broken engine: lifted only by a person's request or change of the settings. */
  stopped?: AnalyzerStop;
  /** The cap was said in the log, until the calls fall under it again. */
  capSaid?: boolean;
}

const iso = (ms: number) => new Date(ms).toISOString();

const peekOf = (text: string): string => {
  const lines = text
    .split("\n")
    .filter((l) => l.trim() !== "")
    .slice(0, 3)
    .join("\n");
  return lines.length <= 300 ? lines : `${lines.slice(0, 299)}…`;
};

export function createAnalyzerService(deps: AnalyzerServiceDeps): AnalyzerService {
  const analyze = deps.analyze ?? analyzeTask;
  const states = new Map<string, ProjectState>();
  const stateOf = (id: string): ProjectState => {
    let s = states.get(id);
    if (s === undefined) {
      s = { manual: [], broken: 0 };
      states.set(id, s);
    }
    return s;
  };
  let due: Job[] = [];
  let current: { job: Job; controller: AbortController; done: Promise<void> } | undefined;
  let closed = false;
  let looking: Promise<void> | undefined;
  /** The project whose request was read last: the next request read is of another one. */
  let lastManual: string | undefined;

  const projectOf = (id: string) => deps.projects().find((p) => p.id === id);

  const sandboxMode = (): AnalysisView["sandbox"] => {
    try {
      return deps.sandbox?.()?.mode ?? "none";
    } catch {
      return "none";
    }
  };

  const autoCalls = (ledger: LedgerLine[], now: number) =>
    ledger.filter((l) => l.trigger === "auto" && Date.parse(l.at) >= now - DAY_MS).length;

  /** The jobs of its own a project has now, in Backlog order. */
  async function autoJobs(project: AnalyzerProject): Promise<Job[]> {
    const state = stateOf(project.id);
    const folder = await project.folder();
    const settings = await readAnalyzerSettings(deps.base, folder);
    if (!settings.enabled || state.stopped !== undefined) return [];
    const now = deps.now();
    const ledger = await readLedger(deps.base, folder, iso(now - DAY_MS));
    // A rolling cap, kept by nobody: it lifts by itself as the calls of 24 hours age out.
    const cap = ANALYZER_CAP_FACTOR * settings.ahead;
    const room = cap - autoCalls(ledger, now);
    if (room <= 0) {
      if (state.capSaid !== true) {
        state.capSaid = true;
        deps.log(`${project.id}: the analyzer waits: ${cap} calls of its own in 24 hours`);
        deps.changed?.(project.id);
      }
      return [];
    }
    state.capSaid = false;
    const backlog = await project.backlog();
    if (backlog === undefined) return [];
    // The hour of rest of a task follows a call that worked or that failed for the task, not one the engine failed:
    // that one is over once the engine works.
    const lastCall = new Map<string, number>();
    for (const line of ledger) {
      if (line.trigger === "auto" && (line.outcome === "done" || line.failure === "task")) {
        lastCall.set(line.key, Date.parse(line.at));
      }
    }
    const going = current?.job.project === project.id ? current.job.key : undefined;
    const asked = new Set(state.manual);
    const jobs: Job[] = [];
    for (const item of backlog.slice(0, settings.ahead)) {
      // The task being read writes its own record; one a person asked for is read as theirs.
      if (item.key === going || asked.has(item.key)) continue;
      // Looked at even in its hour of rest, so the window says a changed task's text is stale.
      const needs = await needsCall(project, folder, item, now);
      if ((lastCall.get(item.key) ?? 0) > now - ANALYZER_COOLDOWN_MS) continue;
      if (needs) jobs.push({ project: project.id, key: item.key, trigger: "auto" });
      if (jobs.length >= room) break;
    }
    return jobs;
  }

  /** Whether a task of the window needs a call; brings what the record saw of the task up to date. */
  async function needsCall(
    project: AnalyzerProject,
    folder: string,
    item: BacklogTask,
    now: number,
  ): Promise<boolean> {
    const record = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, item.key);
    const seen = item.changedAt === undefined ? undefined : iso(item.changedAt);
    // Only a failure of the task waits a day: one of the engine (no sign-in) is over once the engine works, and
    // three of them in a row stop the analyzer anyway.
    const failedLately =
      record?.last_failure?.kind === "task" &&
      Date.parse(record.last_failure.at) > now - ANALYZER_RETRY_MS;
    if (record !== undefined && seen !== undefined && record.seen_updated_at === seen) {
      if (record.status === "done") return !analysisIsFresh(record) && !failedLately;
      return !failedLately;
    }
    // New, or changed in its tracker since it was last read: read it and compare what the agent would read.
    const task = await project.task(item.key);
    if (task === undefined) return false;
    const hash = analysisTaskHash(task);
    if (record !== undefined) {
      await writeAnalysisRecord(deps.base, folder, {
        ...record,
        seen_task_hash: hash,
        ...(seen === undefined ? {} : { seen_updated_at: seen }),
      });
      if (record.status === "done" && record.task_hash === hash) return false;
      // A task that failed is held a day, unless what the agent reads of it changed since.
      if (failedLately && record.seen_task_hash === hash) return false;
    }
    return true;
  }

  async function runJob(job: Job, signal: AbortSignal): Promise<void> {
    const project = projectOf(job.project);
    if (project === undefined) return;
    const folder = await project.folder();
    const settings = await readAnalyzerSettings(deps.base, folder);
    const task = await project.task(job.key);
    if (task === undefined) return;
    const hash = analysisTaskHash(task);
    if (job.trigger === "auto") {
      // The list of due tasks is a minute old: a task analyzed since (a person asked for it) is not paid for twice.
      const now = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, job.key);
      if (now?.status === "done" && now.task_hash === hash) return;
    }
    const raw = await analyze({
      stateBase: deps.base,
      repo: project.root,
      settings,
      task,
      env: deps.env,
      ...(deps.sandbox === undefined ? {} : { sandbox: deps.sandbox }),
      signal,
    });
    const redact = project.redact ?? ((text: string) => text);
    const result: typeof raw =
      raw.outcome === "done"
        ? { ...raw, text: redact(raw.text) }
        : raw.outcome === "failed"
          ? { ...raw, problem: redact(raw.problem) }
          : raw;
    const now = deps.now();
    const at = iso(now);
    const state = stateOf(job.project);
    const who = {
      engine: settings.engine,
      ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.effort === undefined ? {} : { effort: settings.effort }),
    };
    // The ledger first: a call is counted toward the cap and the rest of its task even when the record cannot be
    // written, and a call stopped halfway is counted too (it was paid for).
    await appendLedgerLine(deps.base, folder, {
      v: 1,
      at,
      source: ANALYSIS_SOURCE,
      key: job.key,
      trigger: job.trigger,
      outcome: result.outcome,
      ...(result.outcome === "failed" ? { failure: result.failure } : {}),
      ...who,
      ms: result.ms,
      ...(result.outcome !== "stopped" && result.usage !== undefined
        ? { usage: result.usage }
        : {}),
    });
    if (result.outcome === "stopped") return;
    const was = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, job.key);
    // As the Backlog says it (milliseconds made ISO), so the next look compares like with like.
    const changedMs = task.updatedAt === undefined ? Number.NaN : Date.parse(task.updatedAt);
    const seen = Number.isNaN(changedMs) ? {} : { seen_updated_at: iso(changedMs) };
    if (result.outcome === "done") {
      state.broken = 0;
      await writeAnalysisRecord(deps.base, folder, {
        v: 1,
        source: ANALYSIS_SOURCE,
        key: job.key,
        status: "done",
        text: result.text,
        analyzed_at: at,
        commit: result.commit,
        trigger: job.trigger,
        task_hash: hash,
        seen_task_hash: hash,
        ...seen,
        prompt_hash: analysisPromptHash(settings.prompt),
        ...who,
        ...(result.usage === undefined ? {} : { usage: result.usage }),
      });
    } else {
      const last_failure = { at, problem: result.problem, kind: result.failure };
      await writeAnalysisRecord(
        deps.base,
        folder,
        was?.status === "done"
          ? { ...was, seen_task_hash: hash, ...seen, last_failure }
          : {
              v: 1,
              source: ANALYSIS_SOURCE,
              key: job.key,
              status: "failed",
              seen_task_hash: hash,
              ...seen,
              last_failure,
            },
      );
      if (result.failure === "engine") {
        state.broken += 1;
        if (state.broken >= ANALYZER_BROKEN_IN_A_ROW && state.stopped === undefined) {
          state.stopped = {
            kind: "broken",
            why: `the engine failed ${state.broken} times in a row: ${result.problem}`,
            at,
          };
          deps.log(
            `${job.project}: the analyzer stopped after ${state.broken} engine failures in a row`,
          );
        }
      }
    }
  }

  /** Starts the next job when none is going. */
  function pump(): void {
    if (closed || current !== undefined) return;
    // What a person asked for goes first, one task of each project in turn.
    let job: Job | undefined;
    const order = [...states.keys()];
    const from =
      lastManual === undefined ? 0 : (order.indexOf(lastManual) + 1) % Math.max(order.length, 1);
    for (let i = 0; i < order.length && job === undefined; i++) {
      const id = order[(from + i) % order.length] as string;
      const key = states.get(id)?.manual.shift();
      if (key !== undefined) {
        job = { project: id, key, trigger: "manual" };
        lastManual = id;
      }
    }
    // A project whose analyzer stopped keeps no job of its own, and a task a person asked for is theirs.
    due = due.filter(
      (j) =>
        states.get(j.project)?.stopped === undefined &&
        !(states.get(j.project)?.manual.includes(j.key) ?? false) &&
        !(job !== undefined && job.project === j.project && job.key === j.key),
    );
    job ??= due.shift();
    if (job === undefined) return;
    const controller = new AbortController();
    const taken = job;
    const done = runJob(taken, controller.signal)
      .catch((error: unknown) => {
        // Counted as a broken call: what cannot be written must not be tried again every minute.
        const state = stateOf(taken.project);
        state.broken += 1;
        if (state.broken >= ANALYZER_BROKEN_IN_A_ROW && state.stopped === undefined) {
          state.stopped = {
            kind: "broken",
            why: "its records cannot be written",
            at: iso(deps.now()),
          };
        }
        deps.log(
          `${taken.project}: the analysis of ${taken.key} failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      })
      .finally(() => {
        current = undefined;
        deps.changed?.(taken.project);
        pump();
      });
    current = { job: taken, controller, done };
    deps.changed?.(taken.project);
  }

  async function look(): Promise<void> {
    const jobs: Job[] = [];
    for (const project of deps.projects()) {
      try {
        jobs.push(...(await autoJobs(project)));
      } catch (error) {
        deps.log(
          `${project.id}: the analyzer cannot look at the Backlog: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const going = current?.job;
    due = jobs.filter(
      (j) => !(going !== undefined && going.project === j.project && going.key === j.key),
    );
    pump();
  }

  const tick = (): Promise<void> => {
    looking ??= look().finally(() => {
      looking = undefined;
    });
    return looking;
  };

  const timer = setInterval(() => void tick(), deps.tickMs ?? ANALYZER_TICK_MS);
  timer.unref?.();

  /** The records the window was shown, by project and key, with the stamp of their file: read again only when written. */
  const shown = new Map<string, { stamp: string; record: AnalysisRecord }>();
  async function recordFor(
    id: string,
    folder: string,
    key: string,
  ): Promise<AnalysisRecord | undefined> {
    const stamp = await analysisRecordStamp(deps.base, folder, ANALYSIS_SOURCE, key);
    const at = `${id}\0${key}`;
    if (stamp === undefined) {
      shown.delete(at);
      return undefined;
    }
    const hit = shown.get(at);
    if (hit !== undefined && hit.stamp === stamp) return hit.record;
    const record = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, key);
    if (record === undefined) shown.delete(at);
    else shown.set(at, { stamp, record });
    return record;
  }

  async function view(id: string): Promise<AnalysisView> {
    const project = projectOf(id);
    if (project === undefined) throw new NoSuchProject();
    const folder = await project.folder();
    let settingsProblem: string | undefined;
    const settings = await readAnalyzerSettings(deps.base, folder).catch((error: unknown) => {
      settingsProblem = error instanceof Error ? error.message : String(error);
      return { ...DEFAULT_ANALYZER_SETTINGS };
    });
    const state = stateOf(id);
    const now = deps.now();
    const ledger = await readLedger(deps.base, folder, iso(now - DAY_MS));
    const priced = ledger.filter((l) => l.usage?.usd !== undefined);
    const backlog = await project.backlog();
    const promptHash = analysisPromptHash(settings.prompt);
    const marks: AnalysisMark[] = [];
    let ready = 0;
    let none = 0;
    for (const [index, item] of (backlog ?? []).entries()) {
      const window = index < settings.ahead;
      const record = await recordFor(id, folder, item.key);
      if (record === undefined) {
        none += 1;
        marks.push({ key: item.key, status: "none", window });
        continue;
      }
      const seen = item.changedAt === undefined ? undefined : iso(item.changedAt);
      const changed = seen !== undefined && record.seen_updated_at !== seen;
      const status: AnalysisMark["status"] =
        record.status !== "done"
          ? record.status === "failed"
            ? "failed"
            : "none"
          : !analysisIsFresh(record)
            ? "stale"
            : changed
              ? "changed"
              : "done";
      if (window && status === "done") ready += 1;
      if (status === "none") none += 1;
      marks.push({
        key: item.key,
        status,
        window,
        ...(record.analyzed_at === undefined ? {} : { analyzed_at: record.analyzed_at }),
        ...(record.prompt_hash !== undefined && record.prompt_hash !== promptHash
          ? { other_prompt: true }
          : {}),
        ...(record.text === undefined ? {} : { peek: peekOf(record.text) }),
        ...(record.last_failure === undefined
          ? {}
          : { last_failure: { at: record.last_failure.at, problem: record.last_failure.problem } }),
      });
    }
    const mode = sandboxMode();
    return {
      settings,
      default_prompt: ANALYZER_DEFAULT_PROMPT,
      ...(mode === "none"
        ? {}
        : { signed_in: engineSignedIn(deps.base, settings.engine, deps.env) }),
      sandbox: mode,
      backlog: backlog?.length ?? 0,
      ready,
      not_analyzed: none,
      marks,
      ...(current?.job.project === id ? { running: current.job.key } : {}),
      queued: [...state.manual],
      due: due.filter((j) => j.project === id).map((j) => j.key),
      ...(state.stopped !== undefined
        ? { stopped: state.stopped }
        : settings.enabled && autoCalls(ledger, now) >= ANALYZER_CAP_FACTOR * settings.ahead
          ? {
              stopped: {
                kind: "cap" as const,
                why: `${ANALYZER_CAP_FACTOR * settings.ahead} calls of its own in 24 hours; it goes on as they age out`,
                at: iso(now),
              },
            }
          : {}),
      calls_24h: autoCalls(ledger, now),
      cap: ANALYZER_CAP_FACTOR * settings.ahead,
      ...(priced.length === 0
        ? {}
        : {
            usd_per_call:
              Math.round(
                (priced.reduce((t, l) => t + (l.usage?.usd ?? 0), 0) / priced.length) * 1e4,
              ) / 1e4,
          }),
      ...(backlog === undefined ? { tasks_unreadable: true } : {}),
      ...(settingsProblem === undefined ? {} : { settings_problem: settingsProblem }),
    };
  }

  return {
    view,
    async task(id, key) {
      const project = projectOf(id);
      if (project === undefined) throw new NoSuchProject();
      const folder = await project.folder();
      const record = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, key);
      const settings = await readAnalyzerSettings(deps.base, folder);
      return {
        ...(record === undefined ? {} : { record }),
        fresh: record !== undefined && analysisIsFresh(record),
        other_prompt:
          record?.prompt_hash !== undefined &&
          record.prompt_hash !== analysisPromptHash(settings.prompt),
        running: current?.job.project === id && current.job.key === key,
        waiting:
          stateOf(id).manual.includes(key) || due.some((j) => j.project === id && j.key === key),
      };
    },
    async request(id, request, by) {
      const project = projectOf(id);
      if (project === undefined) throw new NoSuchProject();
      const state = stateOf(id);
      if ("settings" in request) {
        await setAnalyzerSettings(
          deps.base,
          await project.folder(),
          request.settings,
          by,
          new Date(deps.now()),
        );
        // A change of the settings is the person's look at the analyzer: what stopped it is theirs to retry.
        state.stopped = undefined;
        state.broken = 0;
        deps.changed?.(id);
        void tick();
        return view(id);
      }
      let keys: string[];
      if (request.analyze === "all") {
        // Every task of the Backlog that has no fresh text; one that is analyzed is asked for by its key.
        const folder = await project.folder();
        keys = [];
        for (const t of (await project.backlog()) ?? []) {
          const record = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, t.key);
          if (record === undefined || !analysisIsFresh(record)) {
            keys.push(t.key);
            continue;
          }
          const seen = t.changedAt === undefined ? undefined : iso(t.changedAt);
          if (seen === undefined || record.seen_updated_at === seen) continue;
          // Changed in its tracker (a label, a comment): read again only if what the agent reads of it changed.
          const task = await project.task(t.key);
          if (task === undefined) continue;
          const hash = analysisTaskHash(task);
          await writeAnalysisRecord(deps.base, folder, {
            ...record,
            seen_task_hash: hash,
            seen_updated_at: seen,
          });
          if (hash !== record.task_hash) keys.push(t.key);
        }
      } else {
        // A task outside the Backlog too (one in the Queue, say): the call reads it if it is there.
        keys = request.analyze;
      }
      const going = current?.job.project === id ? current.job.key : undefined;
      for (const key of keys.slice(0, ANALYZER_REQUEST_MAX)) {
        if (key !== going && !state.manual.includes(key)) state.manual.push(key);
      }
      state.stopped = undefined;
      state.broken = 0;
      pump();
      deps.changed?.(id);
      return view(id);
    },
    async stop(id) {
      const state = stateOf(id);
      // Held until the person asks again or changes the settings: else the next look would start it again.
      state.stopped = { kind: "held", why: "a person stopped it", at: iso(deps.now()) };
      state.manual = [];
      due = due.filter((j) => j.project !== id);
      if (current?.job.project === id) {
        current.controller.abort();
        await current.done;
      }
      deps.changed?.(id);
    },
    tick,
    async idle() {
      for (;;) {
        await looking;
        const going = current?.done;
        if (
          going === undefined &&
          due.length === 0 &&
          [...states.values()].every((s) => s.manual.length === 0)
        ) {
          return;
        }
        await going;
      }
    },
    async close() {
      closed = true;
      clearInterval(timer);
      due = [];
      if (current !== undefined) {
        current.controller.abort();
        await current.done;
      }
    },
  };
}
