/**
 * The Dispatcher of the node (TASK-NBWQ): when Autostart wants tasks for a project's Queue, it analyzes the candidates
 * that have no fresh analysis (through the node's analyzer), asks its engine by the person's prompt which to take and
 * in which order, checks the answer outside the model, and puts the chosen tasks in the Queue. One call at a time per
 * project, in the background: the cycle of the node never waits for it.
 *
 * Fail closed: an answer that cannot be read is a failure, and a failure puts nothing in the Queue (no fall back to
 * the Backlog's order); after three in a row the Dispatcher waits for a person (Retry, or a change of its settings).
 */
import { createHash } from "node:crypto";
import type { DispatchWant, ServeDispatchPort } from "@kodel-ai/local";
import {
  appendDispatchLedger,
  callDispatcher,
  type DispatcherCallInput,
  type DispatcherCallResult,
  readAnalysisRecord,
  readDispatcherSettings,
  readDispatchLedger,
  readQueue,
  updateQueue,
} from "@kodel-ai/local";
import type { ProcessSandbox } from "@kodel-ai/pipeline-core";
import { type AnalyzedTask, analysisIsFresh } from "@kodel-ai/pipeline-core/analysis";
import {
  addToQueue,
  checkDispatchAnswer,
  type DispatchTask,
  dispatchPrompt,
  holdOf,
  parseDispatchAnswer,
  withAnswer,
} from "@kodel-ai/pipeline-core/queue";
import type { ServeTaskView } from "@kodel-ai/pipeline-core/serve";
import { ANALYSIS_SOURCE, type AnalyzerService } from "./analyzer";

/** Waits after a failure, by the failures in a row; the third stops it until a person acts. */
const BACKOFF_MS = [60_000, 300_000, 1_800_000];
const STOP_AFTER = 3;
/** How long the Dispatcher waits for the analysis of its candidates. */
const ANALYSIS_WAIT_MS = 15 * 60_000;
const POLL_MS = 2_000;
const DAY_MS = 24 * 60 * 60_000;

export interface DispatcherProject {
  id: string;
  root: string;
  folder(): Promise<string>;
  /** A task as the analyzer reads it, for its hash. */
  task(key: string): Promise<AnalyzedTask | undefined>;
  /** How many agents of the project work at once. */
  agents(): Promise<number>;
}

export interface DispatcherServiceDeps {
  base: string;
  env: Record<string, string | undefined>;
  now(): number;
  projectOf(id: string): DispatcherProject | undefined;
  analysis?: AnalyzerService;
  sandbox?: () => ProcessSandbox | undefined;
  log(line: string): void;
  wake(id: string): void;
  /** For tests: the call of the engine. */
  call?: (input: DispatcherCallInput) => Promise<DispatcherCallResult>;
  sleep?: (ms: number) => Promise<void>;
}

export interface DispatcherService {
  portOf(id: string): ServeDispatchPort;
  /** Whether a call of the project is going now. */
  busy(id: string): boolean;
  /** A person's Retry: the stop after failures is lifted and the next want is worked at once. */
  retry(id: string): Promise<void>;
}

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const iso = (ms: number) => new Date(ms).toISOString();

export function createDispatcherService(deps: DispatcherServiceDeps): DispatcherService {
  const call = deps.call ?? callDispatcher;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const busy = new Map<string, Promise<void>>();

  const fail = async (id: string, folder: string, problem: string) => {
    const now = deps.now();
    await updateQueue(deps.base, folder, (r) => {
      const failures = (r.state?.failures ?? 0) + 1;
      return {
        ...r,
        state: {
          ...(r.state?.input_hash === undefined ? {} : { input_hash: r.state.input_hash }),
          last_error: problem.slice(0, 2_000),
          failures,
          stopped: failures >= STOP_AFTER,
          next_try: now + (BACKOFF_MS[Math.min(failures, BACKOFF_MS.length) - 1] ?? 60_000),
        },
      };
    });
    deps.log(`${id}: the dispatcher cannot run: ${problem}`);
    deps.wake(id);
  };

  /** Analyzes the candidates with no fresh analysis and waits, at most `ANALYSIS_WAIT_MS`, for their records. */
  const analyzeFirst = async (
    project: DispatcherProject,
    folder: string,
    keys: readonly string[],
  ): Promise<Map<string, string>> => {
    const texts = new Map<string, string>();
    const hashes = new Map<string, string>();
    const missing: string[] = [];
    const { analysisTaskHash } = await import("@kodel-ai/local");
    for (const key of keys) {
      const task = await project.task(key);
      if (task === undefined) continue;
      const hash = analysisTaskHash(task);
      hashes.set(key, hash);
      const record = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, key);
      if (
        record?.status === "done" &&
        record.text !== undefined &&
        record.task_hash === hash &&
        analysisIsFresh(record)
      ) {
        texts.set(key, record.text);
      } else {
        missing.push(key);
      }
    }
    if (missing.length === 0 || deps.analysis === undefined) return texts;
    const asked = deps.now();
    await deps.analysis
      .request(project.id, { analyze: missing }, "dispatcher")
      .catch((error: unknown) => {
        deps.log(`${project.id}: the dispatcher's analysis was refused: ${String(error)}`);
      });
    const until = asked + ANALYSIS_WAIT_MS;
    let left = [...missing];
    while (left.length > 0 && deps.now() < until) {
      await sleep(POLL_MS);
      const still: string[] = [];
      for (const key of left) {
        const record = await readAnalysisRecord(deps.base, folder, ANALYSIS_SOURCE, key);
        if (
          record?.status === "done" &&
          record.text !== undefined &&
          record.task_hash === hashes.get(key)
        ) {
          texts.set(key, record.text);
        } else if (
          record?.last_failure !== undefined &&
          Date.parse(record.last_failure.at) >= asked
        ) {
          // failed: it goes to the Dispatcher without a text
        } else {
          still.push(key);
        }
      }
      left = still;
    }
    return texts;
  };

  const run = async (id: string, want: DispatchWant): Promise<void> => {
    const project = deps.projectOf(id);
    if (project === undefined) return;
    const folder = await project.folder();
    const record = await readQueue(deps.base, folder);
    const now = deps.now();
    if (record.state?.stopped === true) return;
    if (record.state?.next_try !== undefined && record.state.next_try > now) return;
    let settings: Awaited<ReturnType<typeof readDispatcherSettings>>;
    try {
      settings = await readDispatcherSettings(deps.base, folder);
    } catch (error) {
      await fail(id, folder, `its settings cannot be read: ${String(error)}`);
      return;
    }
    if (!settings.enabled) return;
    const spent = (await readDispatchLedger(deps.base, folder, iso(now - DAY_MS))).reduce(
      (sum, line) => sum + (line.cost_usd ?? 0),
      0,
    );
    if (spent >= settings.budget_usd) {
      await fail(
        id,
        folder,
        `the day's budget of $${settings.budget_usd} is spent ($${spent.toFixed(2)})`,
      );
      return;
    }
    const keys = want.candidates.map((t) => t.key);
    const texts = settings.analyze
      ? await analyzeFirst(project, folder, keys)
      : new Map<string, string>();
    const asTask = (t: ServeTaskView, analysis = true): DispatchTask => {
      const created = t.created_at === undefined ? Number.NaN : Date.parse(t.created_at);
      const text = analysis ? texts.get(t.key) : undefined;
      return {
        key: t.key,
        title: t.title,
        ...(t.priority === undefined ? {} : { priority: t.priority }),
        ...(Number.isNaN(created)
          ? {}
          : { ageDays: Math.max(0, Math.floor((now - created) / DAY_MS)) }),
        ...(t.depends_on === undefined ? {} : { depends_on: t.depends_on }),
        ...(text === undefined ? {} : { analysis: text }),
      };
    };
    const prompt = dispatchPrompt({
      ...(settings.prompt === undefined ? {} : { prompt: settings.prompt }),
      agents: await project.agents(),
      candidates: want.candidates.map((t) => asTask(t)),
      running: want.running.map((t) => asTask(t, false)),
      queued: want.queued.map((t) => asTask(t, false)),
    });
    const promptHash = sha(settings.prompt ?? "").slice(0, 16);
    const result = await call({
      stateBase: deps.base,
      engine: settings.engine,
      ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.effort === undefined ? {} : { effort: settings.effort }),
      prompt: prompt.text,
      env: deps.env,
      ...(deps.sandbox === undefined ? {} : { sandbox: deps.sandbox }),
    });
    const at = deps.now();
    const who = {
      engine: settings.engine,
      ...(settings.model === undefined ? {} : { model: settings.model }),
      ...(settings.effort === undefined ? {} : { effort: settings.effort }),
    };
    const cost =
      result.outcome !== "stopped" && result.usage?.usd !== undefined
        ? { cost_usd: result.usage.usd }
        : {};
    if (result.outcome !== "done") {
      await appendDispatchLedger(deps.base, folder, {
        v: 1,
        at: iso(at),
        outcome: result.outcome,
        ...who,
        prompt_hash: promptHash,
        candidates: prompt.candidates.length,
        ...(result.outcome === "failed" ? { problem: result.problem } : {}),
        ...cost,
        ms: result.ms,
      });
      if (result.outcome === "failed") await fail(id, folder, result.problem);
      return;
    }
    const named = [
      ...prompt.candidates,
      ...want.queued.map((t) => t.key),
      ...want.running.map((t) => t.key),
    ];
    const check = checkDispatchAnswer(parseDispatchAnswer(result.text), {
      candidates: prompt.candidates,
      known: new Set(named),
      dependsOn: (key) => want.dependsOn[key] ?? [],
      dismissed: record.dismissed,
    });
    await appendDispatchLedger(deps.base, folder, {
      v: 1,
      at: iso(at),
      outcome: check === undefined ? "failed" : "done",
      ...who,
      prompt_hash: promptHash,
      candidates: prompt.candidates.length,
      ...(check === undefined ? { problem: "the answer is not a JSON object with an order" } : {}),
      ...(check === undefined ? {} : { dropped: check.dropped }),
      ...cost,
      ms: result.ms,
    });
    if (check === undefined) {
      await fail(id, folder, "the answer is not a JSON object with an order");
      return;
    }
    const hash = sha(JSON.stringify([named, prompt.text.length, promptHash])).slice(0, 16);
    await updateQueue(deps.base, folder, (r) => {
      // What changed during the call wins: a task held, put in, or started since is not put in again.
      const take = check.order
        .filter((k) => !r.entries.some((e) => e.key === k) && holdOf(r, k) === undefined)
        .slice(0, want.room);
      const added = addToQueue(r, take, { by: "dispatcher", at });
      return {
        ...withAnswer(added, check, { at, ...who, prompt_hash: promptHash }),
        state: { input_hash: hash, failures: 0, stopped: false },
      };
    });
    deps.log(
      `${id}: the dispatcher chose ${Math.min(want.room, check.order.length)} of ${prompt.candidates.length} candidates${check.dropped > 0 ? ` (${check.dropped} part(s) of its answer dropped)` : ""}`,
    );
    deps.wake(id);
  };

  return {
    portOf(id) {
      return {
        want(request) {
          if (busy.has(id)) return;
          const job = run(id, request)
            .catch((error: unknown) => deps.log(`${id}: the dispatcher failed: ${String(error)}`))
            .finally(() => busy.delete(id));
          busy.set(id, job);
        },
      };
    },
    busy: (id) => busy.has(id),
    async retry(id) {
      const project = deps.projectOf(id);
      if (project === undefined) return;
      await updateQueue(deps.base, await project.folder(), (r) => ({
        ...r,
        state: { failures: 0, stopped: false },
      }));
      deps.wake(id);
    },
  };
}
