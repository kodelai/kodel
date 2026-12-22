/**
 * How the node works a plugin's step and its checks (part 7 of the plugin api), apart from the run's host so that the
 * rules can be tested without one:
 *
 * - `prepareStep`: at the start of an attempt the step's hooks give its prompt and its checks; both are read strictly
 *   and journaled (`plugin_step_prepared`), and the attempt runs on what the journal says, whoever asks again. An
 *   error is journaled too but binds nothing: the hooks are asked again the next time (after the person resumed).
 * - `runStepChecks`: the engine's check of the step (`plugin_step`) runs the attempt's checks in order, a plugin's
 *   through its process, a built-in one through the host; the first that does not pass fails the round, and the
 *   step's `onFail` says what the agent is told. Only checks close the step.
 * - `runPluginCheck`: one check of a plugin, with `retry_after_s` waited for by the node (no round is spent) and errors
 *   retried; after `errorsInARow` errors the check is broken and the run waits for the person.
 *
 * Every call of the plugin is journaled with what it did outside (`plugin_call`); every answer of a check with its
 * facts and the fields this kodel passed over (`plugin_check`).
 */

import {
  checkRich,
  type EnvErrorCode,
  isEnvCode,
  type JournalRecord,
  KodelError,
  type Registry,
  type RunEvent,
  stableJson,
} from "@kodel-ai/pipeline-core";
import {
  agentToolName,
  type CallEffects,
  checkParams,
  checkWaitOf,
  emptyEffects,
  isAction,
  PLUGIN_STEP_LIMITS,
  PluginAnswerError,
  type PluginManifest,
  paramsHashOf,
  pluginFactsText,
  pluginOfKind,
  pluginText,
  readCheckAnswer,
  readHookText,
  readStepChecks,
  type StepCheck,
  stepKindOf,
  stepSettings,
} from "@kodel-ai/pipeline-core/plugins";
import { checkFactsEvent, linkPolicyOf, noticeEvent } from "./notices";
import type { PluginNotice } from "./process";
import type { RunBinding } from "./run-access";
import type { PluginSteps } from "./steps";

export interface StepRunnerDeps {
  steps: PluginSteps;
  registry: Registry;
  /** The engine that drives the run (`claude`, ...): the names its agent sees the plugin's tools by. */
  engine?: string;
  /** Journal an event that only records (`plugin_*`). */
  note(event: RunEvent): Promise<void>;
  /** Journal what a plugin set while a call of it went (a status, facts): kept only when it changed. */
  notice?(event: RunEvent): Promise<void>;
  journal(): Promise<JournalRecord[]>;
  /** The run's binding for a call of `plugin` on the attempt (part 6): what `ctx.run` reaches. */
  binding(plugin: string, attempt: number): Promise<RunBinding>;
  /** A built-in check a plugin's step names (`command`, `pr_current`, `ci_green`), run by the host. */
  builtin(
    kind: string,
    params: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ passed: boolean; reason: string; facts?: unknown } | { broken: string }>;
  /**
   * A `command` check a plugin's step gives: the plugin's own command, run as `ctx.run.exec` runs it (its `exec`
   * permission, the run's sandbox, a copy of the working copy), never as an author's check command. `effects` is marked
   * with what it changed.
   */
  exec(
    plugin: string,
    attempt: number,
    command: string,
    timeoutS: number,
    signal: AbortSignal,
    effects: CallEffects,
  ): Promise<{ code: number }>;
  sleep(ms: number, signal: AbortSignal): Promise<void>;
  now(): number;
}

/** What an attempt of a plugin's step runs on, as the journal keeps it. */
export interface Prepared {
  /** The plugin's prompt; empty when its step has no prompt hook (the author's stands). */
  prompt?: string;
  checks?: StepCheck[];
  /** Why the step cannot go on: its hooks failed or answered what cannot be used. */
  error?: string;
}

/** The names the agent sees the plugin's own tools by (`ctx.tool`). */
export function toolNamesOf(
  manifest: PluginManifest,
  engine: string | undefined,
): Record<string, string> {
  return Object.fromEntries(
    (manifest.tools ?? []).map((t) => [t.name, agentToolName(engine, manifest.id, t.name)]),
  );
}

/**
 * The record an attempt of a step was prepared with, if the journal has one: the first that gave a prompt and checks,
 * else the latest error. An error does not bind the attempt (`prepareStep` asks again), so a step refused for what the
 * node lacked (an older Node, say) goes on once the person fixed it and resumed the run.
 */
export function preparedOf(
  journal: readonly JournalRecord[],
  node: string,
  attempt: number,
): Prepared | undefined {
  const records = journal.filter(
    (x) => x.event === "plugin_step_prepared" && x.node === node && x.attempt === attempt,
  );
  const r = records.find((x) => typeof x.error !== "string") ?? records.at(-1);
  if (r === undefined) return undefined;
  if (typeof r.error === "string") return { error: r.error };
  return {
    prompt: typeof r.prompt === "string" ? r.prompt : "",
    checks: Array.isArray(r.checks) ? (r.checks as StepCheck[]) : [],
  };
}

/** The most of a plugin's own error message that a reason keeps. */
const MESSAGE_CHARS = 1_000;

const message = (e: unknown): string => fullMessage(e).slice(0, MESSAGE_CHARS);
const fullMessage = (e: unknown): string =>
  e instanceof PluginAnswerError
    ? e.problems.join("; ")
    : e instanceof Error
      ? e.message
      : String(e);
const codeOf = (e: unknown): string =>
  e instanceof PluginAnswerError
    ? "PLUGIN_INVALID"
    : typeof (e as { code?: unknown })?.code === "string"
      ? String((e as { code: string }).code)
      : "PLUGIN_FAILED";

/** A rate limit that lifts within this long is waited out by the engine; a later one waits for the person. */
export const ENV_WAIT_MAX_MS = 60 * 60_000;

/** What the person is shown of an error of the environment: its code, the plugin's words, a link, when it lifts. */
export interface EnvBroken {
  code: EnvErrorCode;
  plugin: string;
  message: string;
  link?: string;
  retry_at?: string;
}

/** An error of the environment a plugin threw (`ENV_*`), or undefined for any other error. */
export function envOf(e: unknown, plugin: string): EnvBroken | undefined {
  const code = codeOf(e);
  if (!isEnvCode(code)) return undefined;
  const details = (e as { details?: Record<string, unknown> }).details ?? {};
  const retry = details.retry_at;
  const at =
    typeof retry === "string" && Number.isFinite(Date.parse(retry))
      ? new Date(Date.parse(retry)).toISOString()
      : undefined;
  const link =
    typeof details.link === "string" && /^https:\/\//.test(details.link)
      ? details.link.slice(0, 2048)
      : undefined;
  return {
    code,
    plugin,
    message: (e instanceof Error ? e.message : String(e)).slice(0, MESSAGE_CHARS),
    ...(link === undefined ? {} : { link }),
    ...(at === undefined ? {} : { retry_at: at }),
  };
}

/** One call of the plugin, journaled with how it ended and what it did outside. */
async function journaled<T>(
  deps: StepRunnerDeps,
  c: { plugin: string; call: "check" | "hook"; name: string; node: string; attempt: number },
  work: (effects: CallEffects, onNotice: (n: PluginNotice) => void) => Promise<T>,
): Promise<T> {
  const manifest = deps.steps.manifest(c.plugin);
  const onNotice = (n: PluginNotice) => {
    if (manifest === undefined) return;
    const event = noticeEvent(n, {
      node: c.node,
      attempt: c.attempt,
      plugin: c.plugin,
      from: c.call,
      call: c.name,
      policy: linkPolicyOf(manifest, deps.steps.optionsOf?.(c.plugin)),
    });
    if (event !== undefined) void (deps.notice ?? deps.note)(event).catch(() => undefined);
  };
  const effects = emptyEffects();
  const started = deps.now();
  const record = (ok: boolean, code?: string) =>
    deps
      .note({
        type: "plugin_call",
        node: c.node,
        attempt: c.attempt,
        plugin: c.plugin,
        call: c.call,
        name: c.name,
        ok,
        ...(code === undefined ? {} : { code }),
        duration_ms: deps.now() - started,
        methods: effects.methods,
        wrote: effects.wrote,
        pushed: effects.pushed,
        action: isAction(effects),
      })
      .catch(() => undefined);
  try {
    const out = await work(effects, onNotice);
    await record(true);
    return out;
  } catch (error) {
    await record(false, codeOf(error));
    throw error;
  }
}

/** Calls a hook of the step: its answer, or `undefined` when the step defines no such hook. */
async function hook(
  deps: StepRunnerDeps,
  manifest: PluginManifest,
  c: {
    step: string;
    hook: "prompt" | "checks" | "onFail";
    node: string;
    attempt: number;
    signal: AbortSignal;
  },
  params: Record<string, unknown>,
): Promise<{ value: unknown } | undefined> {
  const binding = await deps.binding(manifest.id, c.attempt);
  const raw = await journaled(
    deps,
    {
      plugin: manifest.id,
      call: "hook",
      name: `${c.step}.${c.hook}`,
      node: c.node,
      attempt: c.attempt,
    },
    (effects, onNotice) =>
      deps.steps.call(
        manifest.id,
        `steps.${c.hook}`,
        { name: c.step, ...params },
        {
          timeoutMs: PLUGIN_STEP_LIMITS.hookMs,
          signal: c.signal,
          run: binding,
          tools: toolNamesOf(manifest, deps.engine),
          effects,
          onNotice,
        },
      ),
  );
  const answer = (raw ?? {}) as { none?: unknown; value?: unknown };
  if (answer.none === true) return undefined;
  if (!Object.hasOwn(answer, "value")) {
    throw new PluginAnswerError(manifest.id, [
      `steps.${c.hook} answered neither { value } nor { none }`,
    ]);
  }
  return { value: answer.value };
}

/**
 * The prompt and the checks of an attempt of a plugin's step: from the journal when they were given already, else
 * from its hooks, read strictly and journaled. `authorChecks` is how many checks the pipeline's author lists: a step
 * with none of its own and none of the author's cannot be closed, and does not go on.
 */
export async function prepareStep(
  deps: StepRunnerDeps,
  c: {
    node: string;
    attempt: number;
    kind: string;
    settings: unknown;
    authorChecks: number;
    signal: AbortSignal;
  },
): Promise<Prepared> {
  const kept = preparedOf(await deps.journal(), c.node, c.attempt);
  if (kept !== undefined && kept.error === undefined) return kept;
  const plugin = pluginOfKind(c.kind) ?? "";
  const manifest = deps.steps.manifest(plugin);
  const decl = manifest?.steps?.find((s) => stepKindOf(plugin, s.name) === c.kind);
  let prepared: Prepared;
  const ignored: string[] = [];
  const withheld = deps.steps.withheld?.(plugin);
  if (manifest === undefined && withheld !== undefined) {
    // Not the plugin's answer but the person's setting of now: nothing is kept, so the attempt is prepared again once
    // the plugin is given again (the person grants it and lets the run go on).
    return { error: notGiven(plugin, withheld) };
  }
  if (manifest === undefined || decl === undefined) {
    prepared = {
      error: `the plugin ${plugin} with the step ${c.kind} is not given to this project`,
    };
  } else {
    const settings = stepSettings(decl, c.settings);
    if (!settings.ok) {
      prepared = { error: settings.issues.join("; ") };
    } else {
      try {
        const at = { step: decl.name, node: c.node, attempt: c.attempt, signal: c.signal };
        const prompt = await hook(
          deps,
          manifest,
          { ...at, hook: "prompt" },
          { settings: settings.settings },
        );
        const checks = await hook(
          deps,
          manifest,
          { ...at, hook: "checks" },
          { settings: settings.settings },
        );
        let text = "";
        if (prompt !== undefined) {
          const t = readHookText(plugin, "prompt", prompt.value, PLUGIN_STEP_LIMITS.promptChars);
          text = t.text;
          ignored.push(...t.ignored);
        }
        let list: StepCheck[] = [];
        if (checks !== undefined) {
          const r = readStepChecks(manifest, deps.registry, checks.value);
          list = r.checks;
          ignored.push(...r.ignored);
        }
        prepared =
          list.length === 0 && c.authorChecks === 0
            ? {
                error:
                  "the step has no checks: neither its checks hook nor the pipeline's author gives one",
              }
            : { prompt: text, checks: list };
      } catch (error) {
        // A call stopped from outside (the work was stopped) says nothing about the plugin: nothing is kept.
        if (c.signal.aborted) throw error;
        // Nor does a plugin taken away while it was asked: the attempt is prepared again once it is given again.
        if (error instanceof KodelError && error.code === "PLUGIN_UNTRUSTED") {
          return { error: message(error) };
        }
        prepared = { error: message(error) };
      }
    }
  }
  // The same error again is not written again: a run that stays refused does not grow its journal at every resume.
  if (kept?.error !== undefined && kept.error === prepared.error) return kept;
  await deps.note({
    type: "plugin_step_prepared",
    node: c.node,
    attempt: c.attempt,
    plugin: plugin === "" ? "unknown" : plugin,
    ...(prepared.error === undefined
      ? { prompt: prepared.prompt ?? "", checks: prepared.checks ?? [] }
      : { error: prepared.error }),
    ...(ignored.length === 0 ? {} : { ignored }),
  });
  // Two serves at once may both have asked: the first record is what the attempt runs on.
  return preparedOf(await deps.journal(), c.node, c.attempt) ?? prepared;
}

/** How one check of a plugin came out. */
export type PluginCheckOutcome =
  | { passed: true }
  | { passed: false; reason: string; facts?: unknown }
  | { error: string; env?: EnvBroken };

/** One check of a plugin on an attempt of a step: waited for while it asks to be asked again, retried on errors. */
export async function runPluginCheck(
  deps: StepRunnerDeps,
  c: {
    kind: string;
    params: Record<string, unknown>;
    timeout_s?: number;
    node: string;
    attempt: number;
    round?: number;
    signal: AbortSignal;
  },
): Promise<PluginCheckOutcome> {
  const plugin = pluginOfKind(c.kind) ?? "";
  const manifest = deps.steps.manifest(plugin);
  const decl = manifest?.checks?.find((d) => stepKindOf(plugin, d.name) === c.kind);
  if (manifest === undefined && deps.steps.withheld?.(plugin) !== undefined) {
    return { error: notGiven(plugin, deps.steps.withheld?.(plugin)) };
  }
  if (manifest === undefined || decl === undefined) {
    return { error: `the plugin ${plugin} with the check ${c.kind} is not given to this project` };
  }
  // The check's own parameters, by its schema with its defaults, whoever lists it: a hook (read already) or an author.
  const fitted = checkParams(decl, c.params);
  if (!fitted.ok)
    return { error: `the params of ${c.kind} do not fit it: ${fitted.issues.join("; ")}` };
  const params = fitted.params;
  const timeoutMs =
    Math.min(
      c.timeout_s ?? decl.timeout_s ?? PLUGIN_STEP_LIMITS.checkTimeoutS.default,
      PLUGIN_STEP_LIMITS.checkTimeoutS.max,
    ) * 1000;
  // The wait of the check (part 5): from the journal, so a restart of this host goes on from where it was; a new
  // attempt or other params start it again.
  const paramsHash = paramsHashOf(params);
  const waitKey = {
    node: c.node,
    attempt: c.attempt,
    plugin,
    check: decl.name,
    params_hash: paramsHash,
  };
  const kept = checkWaitOf(await deps.journal(), waitKey);
  let startedAt = kept?.started_at;
  let poll = kept?.poll ?? 0;
  let previous = kept?.facts;
  let lastWritten = kept?.at;
  let progressBytes = kept?.bytes ?? 0;
  let lastProgress: string | undefined;
  const waitS = Math.min(
    decl.wait_s ?? PLUGIN_STEP_LIMITS.checkWaitS,
    PLUGIN_STEP_LIMITS.checkWaitMaxS,
  );
  const policy = linkPolicyOf(manifest, deps.steps.optionsOf?.(plugin));
  let errors = 0;
  for (;;) {
    poll += 1;
    const now = deps.now();
    const check = {
      started_at: startedAt ?? new Date(now).toISOString(),
      waited_s:
        startedAt === undefined ? 0 : Math.max(0, Math.round((now - Date.parse(startedAt)) / 1000)),
      poll,
      ...(previous === undefined ? {} : { previous_facts: previous }),
    };
    const binding = await deps.binding(plugin, c.attempt);
    let answer: ReturnType<typeof readCheckAnswer>;
    try {
      const raw = await journaled(
        deps,
        { plugin, call: "check", name: decl.name, node: c.node, attempt: c.attempt },
        (effects, onNotice) =>
          deps.steps.call(
            plugin,
            "checks.run",
            { name: decl.name, params },
            {
              timeoutMs,
              signal: c.signal,
              run: binding,
              tools: toolNamesOf(manifest, deps.engine),
              effects,
              onNotice,
              ctx: { check },
            },
          ),
      );
      answer = readCheckAnswer(plugin, raw);
    } catch (error) {
      if (c.signal.aborted) throw error;
      const env = envOf(error, plugin);
      if (env !== undefined) {
        // The environment, not the check: never asked again three times. A rate limit that lifts within the hour is
        // waited out by the engine; anything else waits for the person, the agent's attempt not spent.
        const wait = env.retry_at === undefined ? undefined : Date.parse(env.retry_at) - deps.now();
        await deps.note({
          type: "plugin_check",
          node: c.node,
          attempt: c.attempt,
          plugin,
          kind: c.kind,
          passed: false,
          error: `${env.code}: ${env.message}`,
          ...(c.round === undefined ? {} : { round: c.round }),
        });
        if (env.code === "ENV_RATE_LIMITED" && wait !== undefined && wait <= ENV_WAIT_MAX_MS) {
          await deps.sleep(Math.max(wait, 1_000), c.signal);
          continue;
        }
        return {
          error: `${env.code}: ${pluginText(plugin, env.message, MESSAGE_CHARS)}`,
          env,
        };
      }
      errors += 1;
      await deps.note({
        type: "plugin_check",
        node: c.node,
        attempt: c.attempt,
        plugin,
        kind: c.kind,
        passed: false,
        error: `${codeOf(error)}: ${message(error)}`,
        ...(c.round === undefined ? {} : { round: c.round }),
      });
      if (errors >= PLUGIN_STEP_LIMITS.errorsInARow) {
        return {
          error: `the check ${c.kind} failed ${errors} times in a row; the last error, as the plugin said it:\n${pluginText(plugin, message(error), MESSAGE_CHARS)}`,
        };
      }
      await deps.sleep(5_000 * errors, c.signal);
      continue;
    }
    errors = 0;
    if (answer.pending === true) {
      // "Too early": the engine asks again; the facts of the answer are the step's, what it waits for is journaled.
      const factsEvent = checkFactsEvent(answer.facts, {
        node: c.node,
        attempt: c.attempt,
        plugin,
        call: decl.name,
      });
      if (factsEvent !== undefined)
        await (deps.notice ?? deps.note)(factsEvent).catch(() => undefined);
      const waiting =
        answer.waiting === undefined ? undefined : checkRich(answer.waiting, policy).rich;
      const facts = factsEvent?.type === "plugin_facts" ? factsEvent.set : undefined;
      startedAt ??= check.started_at;
      const progress = stableJson({ waiting: waiting ?? null, facts: facts ?? null });
      const at = deps.now();
      const first = lastWritten === undefined;
      const due = at - (lastWritten ?? 0) >= PLUGIN_STEP_LIMITS.progressEveryS * 1000;
      if (first || (progress !== lastProgress && due)) {
        const event: RunEvent = {
          type: "check_progress",
          node: c.node,
          attempt: c.attempt,
          plugin,
          check: decl.name,
          params_hash: paramsHash,
          poll,
          started_at: startedAt,
          ...(waiting === undefined ? {} : { waiting }),
          ...(facts === undefined ? {} : { facts }),
        };
        progressBytes += new TextEncoder().encode(JSON.stringify(event)).length;
        if (progressBytes > PLUGIN_STEP_LIMITS.progressBytes) {
          // Never green on old facts: the check waits for the person (`check progress budget`).
          return {
            error: `the check ${c.kind} waited past its check progress budget (${PLUGIN_STEP_LIMITS.progressBytes / 1024 / 1024} MB of records on this attempt)`,
          };
        }
        await deps.note(event);
        lastWritten = at;
        lastProgress = progress;
      }
      if (facts !== undefined) previous = facts;
      const waited = (at - Date.parse(startedAt)) / 1000;
      const retry = answer.retry_after_s ?? PLUGIN_STEP_LIMITS.retryAfterMinS;
      if (waited + retry <= waitS) {
        await deps.sleep(retry * 1000, c.signal);
        continue;
      }
      await deps.note({
        type: "plugin_check",
        node: c.node,
        attempt: c.attempt,
        plugin,
        kind: c.kind,
        passed: false,
        reason: `still waiting after ${Math.round(waited)} s`,
        ...(c.round === undefined ? {} : { round: c.round }),
      });
      return {
        passed: false,
        reason: `the check ${c.kind} still waited after ${Math.round(waited)} s${waiting === undefined ? "" : `: ${waiting.text}`}`,
      };
    }
    // The facts of the answer are the step's facts by key (part 4); its summary is checked narrow rich text.
    const factsEvent = checkFactsEvent(answer.facts, {
      node: c.node,
      attempt: c.attempt,
      plugin,
      call: decl.name,
    });
    if (factsEvent !== undefined)
      await (deps.notice ?? deps.note)(factsEvent).catch(() => undefined);
    const summary =
      answer.summary === undefined
        ? undefined
        : checkRich(answer.summary, linkPolicyOf(manifest, deps.steps.optionsOf?.(plugin))).rich;
    await deps.note({
      type: "plugin_check",
      node: c.node,
      attempt: c.attempt,
      plugin,
      kind: c.kind,
      passed: answer.passed,
      ...(summary === undefined ? {} : { summary }),
      ...(answer.reason === undefined ? {} : { reason: answer.reason }),
      ...(answer.facts === undefined ? {} : { facts: answer.facts }),
      ...(answer.details === undefined ? {} : { details: answer.details }),
      ...(answer.ignored.length === 0 ? {} : { ignored: answer.ignored }),
      ...(c.round === undefined ? {} : { round: c.round }),
    });
    if (answer.passed) return { passed: true };
    const reason = answer.reason ?? "the check did not pass";
    return {
      passed: false,
      reason,
      ...(answer.facts === undefined ? {} : { facts: answer.facts }),
    };
  }
}

/** A `command` check of a plugin's step, run as the plugin's own `ctx.run.exec`, and journaled as its call. */
async function runCommand(
  deps: StepRunnerDeps,
  plugin: string,
  c: { node: string; attempt: number; signal: AbortSignal },
  params: Record<string, unknown>,
): Promise<{ passed: boolean; reason: string }> {
  const command = String(params.command);
  const timeoutS = Math.min(
    typeof params.timeout === "number" ? params.timeout : PLUGIN_STEP_LIMITS.commandTimeoutS,
    PLUGIN_STEP_LIMITS.commandTimeoutS,
  );
  const expect = (params.expect as { exit?: unknown } | undefined)?.exit;
  try {
    const r = await journaled(
      deps,
      { plugin, call: "check", name: "command", node: c.node, attempt: c.attempt },
      (effects) => deps.exec(plugin, c.attempt, command, timeoutS, c.signal, effects),
    );
    return r.code === (typeof expect === "number" ? expect : 0)
      ? { passed: true, reason: "" }
      : { passed: false, reason: `the plugin's command ${command.slice(0, 200)} exited ${r.code}` };
  } catch (error) {
    if (c.signal.aborted) throw error;
    return {
      passed: false,
      reason: `the plugin's command ${command.slice(0, 200)} could not run: ${message(error)}`,
    };
  }
}

/** The text the agent is told for a failed check of a plugin: its reason and facts, as the plugin's data. */
export function failureText(plugin: string, reason: string, facts?: unknown): string {
  const parts = [pluginText(plugin, reason, PLUGIN_STEP_LIMITS.reasonChars)];
  if (facts !== undefined) parts.push(pluginFactsText(plugin, facts));
  return parts.join("\n");
}

/** Why a plugin's step or check cannot go on: the plugin is not given to the project, and why when the node knows. */
export function notGiven(plugin: string, why: string | undefined): string {
  return `PLUGIN_UNTRUSTED: the plugin ${plugin} is not given to this project${
    why === undefined ? "" : `: ${why}`
  }. Its step waits for the person; once it is given again, the run goes on with kodel resume`;
}

/** How the engine's check of a plugin's step came out: a verdict, or no verdict (`broken`: the person decides). */
export type StepChecksOutcome =
  | { passed: true }
  | { passed: false; reason: string }
  | { broken: string; env?: EnvBroken };

/**
 * The engine's check of a plugin's step (`plugin_step`) on an attempt: the attempt's checks in order; the first that
 * does not pass fails the round. `visitAttempts` are the attempts of the step's current visit: a check of the plugin
 * that failed `max_rounds` of them has run out of rounds, and the person decides.
 */
export async function runStepChecks(
  deps: StepRunnerDeps,
  c: {
    node: string;
    attempt: number;
    round?: number;
    kind: string;
    settings: unknown;
    authorChecks: number;
    visitAttempts: readonly number[];
    signal: AbortSignal;
  },
): Promise<StepChecksOutcome> {
  const plugin = pluginOfKind(c.kind) ?? "";
  const prepared = await prepareStep(deps, c);
  if (prepared.error !== undefined) {
    return {
      broken: `the step of the plugin ${plugin} cannot go on:\n${pluginText(plugin, prepared.error, MESSAGE_CHARS)}`,
    };
  }
  // Read again here, whatever the journal says: what runs is what the plugin may name, and a step with nothing that
  // checks it is never passed.
  const owner = deps.steps.manifest(plugin);
  if (owner === undefined) {
    return { broken: notGiven(plugin, deps.steps.withheld?.(plugin)) };
  }
  let checks: StepCheck[];
  try {
    checks = readStepChecks(owner, deps.registry, prepared.checks ?? []).checks;
  } catch (error) {
    return {
      broken: `the checks kept for the step of the plugin ${plugin} cannot be used:\n${pluginText(plugin, message(error), MESSAGE_CHARS)}`,
    };
  }
  if (checks.length === 0 && c.authorChecks === 0) {
    return { broken: `the step of the plugin ${plugin} has no checks: nothing can close it` };
  }
  const failures: { kind: string; reason: string; facts?: unknown }[] = [];
  for (const check of checks) {
    if (pluginOfKind(check.kind) !== undefined) {
      const r = await runPluginCheck(deps, {
        kind: check.kind,
        params: check.params,
        ...(check.timeout_s === undefined ? {} : { timeout_s: check.timeout_s }),
        node: c.node,
        attempt: c.attempt,
        ...(c.round === undefined ? {} : { round: c.round }),
        signal: c.signal,
      });
      if ("error" in r) return { broken: r.error, ...(r.env === undefined ? {} : { env: r.env }) };
      if (r.passed) continue;
      failures.push({
        kind: check.kind,
        reason: r.reason,
        ...(r.facts === undefined ? {} : { facts: r.facts }),
      });
      if (check.max_rounds !== undefined) {
        // Rounds are attempts: a check run again on one attempt (a restart) is one round.
        const failed = new Set(
          (await deps.journal())
            .filter(
              (x) =>
                x.event === "plugin_check" &&
                x.node === c.node &&
                x.kind === check.kind &&
                x.passed === false &&
                x.error === undefined &&
                typeof x.attempt === "number" &&
                c.visitAttempts.includes(x.attempt),
            )
            .map((x) => x.attempt),
        ).size;
        if (failed >= check.max_rounds) {
          return {
            broken: `the check ${check.kind} did not pass in ${failed} rounds (its max_rounds is ${check.max_rounds}): the person decides. Last: ${r.reason}`,
          };
        }
      }
      break;
    }
    const r =
      check.kind === "command"
        ? await runCommand(deps, plugin, c, check.params)
        : await deps.builtin(check.kind, check.params, c.signal);
    if ("broken" in r) return { broken: r.broken };
    if (r.passed) continue;
    // The facts of a check of the code host (the pull request, whether it merges) are the onFail hook's too.
    failures.push({
      kind: check.kind,
      reason: r.reason,
      ...("facts" in r && r.facts !== undefined ? { facts: r.facts } : {}),
    });
    break;
  }
  if (failures.length === 0) return { passed: true };
  // What the agent is told: the step's own words when it has an onFail hook, else each failure as it is.
  const manifest = deps.steps.manifest(plugin);
  const decl = manifest?.steps?.find((s) => stepKindOf(plugin, s.name) === c.kind);
  const asData = failures.map((f) =>
    pluginOfKind(f.kind) === undefined
      ? `${f.kind}: ${f.reason}`
      : failureText(pluginOfKind(f.kind) as string, f.reason, f.facts),
  );
  let said: string | undefined;
  if (manifest !== undefined && decl !== undefined) {
    const settings = stepSettings(decl, c.settings);
    try {
      const answer = await hook(
        deps,
        manifest,
        { step: decl.name, hook: "onFail", node: c.node, attempt: c.attempt, signal: c.signal },
        { settings: settings.ok ? settings.settings : {}, failures },
      );
      if (answer !== undefined) {
        said = pluginText(
          plugin,
          readHookText(plugin, "onFail", answer.value, PLUGIN_STEP_LIMITS.onFailChars).text,
          PLUGIN_STEP_LIMITS.onFailChars,
        );
      }
    } catch (error) {
      if (c.signal.aborted) throw error;
      // A failing onFail never closes the step: the agent is told the failures as they are.
      said = undefined;
    }
  }
  return {
    passed: false,
    reason: [said, ...(said === undefined ? asData : [`The checks said:\n${asData.join("\n")}`])]
      .filter((x): x is string => x !== undefined)
      .join("\n\n"),
  };
}
