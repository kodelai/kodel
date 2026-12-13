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
  kind: "broken" | "cap";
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
}

export interface AnalysisTaskView {
  record?: AnalysisRecord;
  fresh: boolean;
  other_prompt: boolean;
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
  stopped?: AnalyzerStop;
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
    const cap = ANALYZER_CAP_FACTOR * settings.ahead;
    if (autoCalls(ledger, now) >= cap) {
      state.stopped = {
        kind: "cap",
        why: `${cap} calls of its own in 24 hours`,
        at: iso(now),
      };
      deps.log(`${project.id}: the analyzer stopped: ${state.stopped.why}`);
      deps.changed?.(project.id);
      return [];
    }
    const backlog = await project.backlog();
    if (backlog === undefined) return [];
    const lastCall = new Map<string, number>();
    for (const line of ledger) {
      if (line.trigger === "auto") lastCall.set(line.key, Date.parse(line.at));
    }
    const jobs: Job[] = [];
    for (const item of backlog.slice(0, settings.ahead)) {
      // Looked at even in its hour of rest, so the window says a changed task's text is stale.
      const needs = await needsCall(project, folder, item, now);
      if ((lastCall.get(item.key) ?? 0) > now - ANALYZER_COOLDOWN_MS) continue;
      if (needs) {
        jobs.push({ project: project.id, key: item.key, trigger: "auto" });
      }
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
      if (failedLately) return false;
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
    const result = await analyze({
      stateBase: deps.base,
      repo: project.root,
      settings,
      task,
      env: deps.env,
      ...(deps.sandbox === undefined ? {} : { sandbox: deps.sandbox }),
      signal,
    });
    if (result.outcome === "stopped") return;
    const now = deps.now();
    const at = iso(now);
    const state = stateOf(job.project);
    const was = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, job.key);
    // As the Backlog says it (milliseconds made ISO), so the next look compares like with like.
    const changedMs = task.updatedAt === undefined ? Number.NaN : Date.parse(task.updatedAt);
    const seen = Number.isNaN(changedMs) ? {} : { seen_updated_at: iso(changedMs) };
    const who = {
      engine: settings.engine,
      ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.effort === undefined ? {} : { effort: settings.effort }),
    };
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
      ...(result.usage === undefined ? {} : { usage: result.usage }),
    });
  }

  /** Starts the next job when none is going. */
  function pump(): void {
    if (closed || current !== undefined) return;
    // What a person asked for goes first, project by project.
    let job: Job | undefined;
    for (const [id, state] of states) {
      const key = state.manual.shift();
      if (key !== undefined) {
        job = { project: id, key, trigger: "manual" };
        break;
      }
    }
    // A project whose analyzer stopped keeps no job of its own.
    due = due.filter((j) => states.get(j.project)?.stopped === undefined);
    job ??= due.shift();
    if (job === undefined) return;
    const controller = new AbortController();
    const taken = job;
    const done = runJob(taken, controller.signal)
      .catch((error: unknown) => {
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

  async function view(id: string): Promise<AnalysisView> {
    const project = projectOf(id);
    if (project === undefined) throw new Error("no such project");
    const folder = await project.folder();
    const settings = await readAnalyzerSettings(deps.base, folder);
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
      const record = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, item.key);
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
      ...(state.stopped === undefined ? {} : { stopped: state.stopped }),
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
    };
  }

  return {
    view,
    async task(id, key) {
      const project = projectOf(id);
      if (project === undefined) throw new Error("no such project");
      const folder = await project.folder();
      const record = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, key);
      const settings = await readAnalyzerSettings(deps.base, folder);
      return {
        ...(record === undefined ? {} : { record }),
        fresh: record !== undefined && analysisIsFresh(record),
        other_prompt:
          record?.prompt_hash !== undefined &&
          record.prompt_hash !== analysisPromptHash(settings.prompt),
      };
    },
    async request(id, request, by) {
      const project = projectOf(id);
      if (project === undefined) throw new Error("no such project");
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
          const seen = t.changedAt === undefined ? undefined : iso(t.changedAt);
          const fresh =
            record !== undefined &&
            analysisIsFresh(record) &&
            (seen === undefined || record.seen_updated_at === seen);
          if (!fresh) keys.push(t.key);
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
