/**
 * The automations of a node (`docs/automations.md`): when each starts, its starts from the intention to the result, and
 * what the window reads. The node is the only writer of the definitions and of `start.json`; a session ends its own
 * start through `end.json` (`automation_finish`), and whoever makes that file first has ended it.
 *
 * Everything about one automation goes through its own lane, one step at a time, so a tick, a person's Run now and a
 * stop never see a half-made start. What touches sessions and projects is behind `AutomationPorts`.
 */
import { randomInt } from "node:crypto";
import {
  artifactFiles,
  claimEnd,
  createStart,
  listAutomationProposals,
  newAutomationId,
  proposalIsOutdated,
  readArtifactVersions,
  readAutomationProposal,
  readAutomations,
  readCreated,
  readCursor,
  readEnd,
  readStarts,
  withAutomationProposals,
  writeAutomation,
  writeAutomationProposal,
  writeCursor,
  writeStart,
} from "@kodel-ai/local";
import type {
  AutomationCreatedView,
  AutomationDetail,
  AutomationProposalDetail,
  AutomationProposalView,
  AutomationSessionRef,
  AutomationStartDetail,
  AutomationStartView,
  AutomationsView,
  AutomationView,
} from "@kodel-ai/node-client";
import type { SessionEvent } from "@kodel-ai/pipeline-core";
import {
  AUTOMATION_STARTS_AN_HOUR,
  AUTOMATION_VERSION,
  type Automation,
  type AutomationCreated,
  type AutomationProposal,
  type AutomationRef,
  type AutomationRun,
  type AutomationSpec,
  type AutomationStart,
  applyAutomationFields,
  automationChanges,
  automationFacts,
  automationOnProblem,
  automationProblem,
  automationZone,
  failuresInARow,
  firstMessage,
  isNewResult,
  localDay,
  manualStartId,
  nextLocalDay,
  nextStart,
  plannedStartId,
  readTrigger,
  START_VERSION,
  type StartEnd,
  shortAutomationChanges,
  specOf,
  startIsOpen,
  timeHasPassed,
  triggerWords,
  turnsOf,
} from "@kodel-ai/pipeline-core/automations";

/** How late a planned start may be and still be on time (a tick, a sleep of the machine shorter than that). */
export const LATE_MS = 2 * 60_000;
/** A missed start is made up when it is at most this late. */
export const MISSED_MS = 24 * 60 * 60_000;
/** How long a start waits for a free place. */
export const PLACE_WAIT_MS = 60 * 60_000;
export const AUTOMATIONS_TICK_MS = 5_000;
const DAY_MS = 24 * 60 * 60_000;
const PROBLEM_TTL_MS = 60_000;
const RECENT = 5;
const PAGE = 50;

export const REMINDER =
  "[kodel] Your turn ended and this start of the automation has no result yet. If work you started still goes on, wait for it. Then call automation_finish once: done, nothing or failed, with one line for the person. If you need a person's answer, call it with failed, needs_person: true and the question as the summary: nobody answers here. This is the only reminder.";

/** How the session of a start stands. */
export interface SessionLook {
  live: boolean;
  /** A person stopped it. */
  stopped: boolean;
  /** Every event of the conversation that says something of its turns, oldest first. */
  events: SessionEvent[];
  /** Its project is not open now: nothing is known of it, and only the time limit holds. */
  unknown?: true;
}

export interface StartedSession {
  id: string;
  name: string;
  engine: string;
  branch?: string;
}

/** What the automations need of the node's projects, engines and sessions. */
export interface AutomationPorts {
  /**
   * Why what this runs cannot start now, or nothing; `skill_hash` of the skill it names. `opening`: the node has just
   * begun and is still opening the project, so nothing is wrong and a planned start waits.
   */
  check(run: AutomationRun): Promise<{ problem?: string; skill_hash?: string; opening?: true }>;
  /** Why nothing planned starts there now though it could (the node or the project is paused). */
  held(run: AutomationRun): string | undefined;
  /** Whether a place is free for it, under the limits it shares with the queue. */
  room(run: AutomationRun): Promise<boolean>;
  start(input: {
    /** The automation's name: what the session is called. */
    name: string;
    run: AutomationRun;
    text: string;
    ref: AutomationRef;
  }): Promise<{ ok: true; session: StartedSession } | { ok: false; reason: string }>;
  /** The session a start made, found by its own record: for a node that died between the start and its record. */
  find(run: AutomationRun, ref: AutomationRef): Promise<StartedSession | undefined>;
  look(start: AutomationStart): Promise<SessionLook | undefined>;
  /** Tell an idle session something as kodel; `false`: it was not idle. */
  tell(start: AutomationStart, text: string): Promise<boolean>;
  stop(start: AutomationStart): Promise<void>;
  changes(
    start: AutomationStart,
  ): Promise<{ files: number; added: number; removed: number } | undefined>;
  /** The state now of what a session created. */
  states(created: readonly AutomationCreated[]): Promise<(string | undefined)[]>;
  /** The agents run in no sandbox. */
  noSandbox(): boolean;
  /** The project as the node has it now, its lasting id included. */
  project(id: string): { id: string; uuid?: string };
  /** Whether the node still has the project a run names, whatever state it is in. */
  serves(run: AutomationRun): boolean;
}

export interface AutomationsDeps {
  base: string;
  ports: AutomationPorts;
  now: () => number;
  timeZone: string;
  redact(text: string): string;
  log(line: string): void;
  changed?(): void;
}

export type AutomationsCode = "not_found" | "bad_request" | "conflict" | "refused";
export class AutomationsError extends Error {
  constructor(
    readonly code: AutomationsCode,
    message: string,
  ) {
    super(message);
  }
}

export interface AutomationsService {
  list(): Promise<AutomationsView>;
  detail(id: string, before?: string): Promise<AutomationDetail>;
  create(spec: AutomationSpec, enabled: boolean, who: string): Promise<AutomationView>;
  /** `rev`: the one the change was made from; another one now refuses. */
  change(id: string, rev: number, spec: AutomationSpec, who: string): Promise<AutomationView>;
  enable(id: string, on: boolean, who: string): Promise<AutomationView>;
  remove(id: string, who: string): Promise<void>;
  /** With `rev`, the one the person was shown: another one now refuses. */
  run(id: string, args?: string, rev?: number): Promise<AutomationStartView>;
  proposal(id: string): Promise<AutomationProposalDetail>;
  /**
   * Apply a proposal and record the decision, one step for whoever looks: `spec` is what was in the person's form,
   * `enabled` whether a new one is turned on with it.
   */
  accept(
    id: string,
    input: { spec?: AutomationSpec; enabled?: boolean },
    who: string,
  ): Promise<AutomationProposalDetail>;
  discard(id: string, who: string): Promise<AutomationProposalDetail>;
  start(id: string, start: string): Promise<AutomationStartDetail>;
  stop(id: string, start: string): Promise<void>;
  seen(id: string, start: string): Promise<void>;
  /** Which automation created a task. */
  creatorOf(
    project: string,
    task: string,
  ): { automation: string; name: string; start: string } | undefined;
  tick(): Promise<void>;
  /** Starts the clock; the first tick takes up what a node before this one left. */
  begin(): void;
  close(): Promise<void>;
}

interface Kept {
  automation: Automation;
  until: Record<string, number>;
  /** Oldest first. */
  starts: AutomationStart[];
  created: Map<string, AutomationCreated[]>;
  artifacts: Map<string, number>;
  problem?: { at: number; text?: string };
}

const usdOf = (starts: readonly AutomationStart[], from: number, to: number): number =>
  starts
    .filter((s) => s.started_at !== undefined && s.started_at >= from && s.started_at < to)
    .reduce((sum, s) => sum + (s.cost?.usd ?? 0), 0);

/** The starts of the last days: the list is read at every tick, and the history only grows. */
const startedSince = (k: Kept, from: number) =>
  k.starts.filter(
    (s): s is AutomationStart & { started_at: number } =>
      s.started_at !== undefined && s.started_at >= from,
  );

const money = (usd: number): string => `$${usd.toFixed(2)}`;
const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const TIME_PASSED = "This time has passed";
const WORKS_NOW = "It works now: stop it first.";
const GONE = "The automation was deleted.";

export async function createAutomations(deps: AutomationsDeps): Promise<AutomationsService> {
  const { base, ports, now } = deps;
  const kept = new Map<string, Kept>();
  let problems: { id: string; why: string }[] = [];
  const lanes = new Map<string, Promise<unknown>>();
  let timer: ReturnType<typeof setInterval> | undefined;
  let ticking: Promise<void> | undefined;
  let closed = false;

  const lane = <T>(id: string, work: () => Promise<T>): Promise<T> => {
    const next = (lanes.get(id) ?? Promise.resolve()).then(work, work);
    lanes.set(
      id,
      next.catch(() => undefined),
    );
    return next;
  };
  const changed = () => deps.changed?.();

  const readFiles = async (k: Kept, start: AutomationStart): Promise<void> => {
    const { automation, id } = start;
    const created = await readCreated(base, automation, id).catch(() => []);
    // A worker's tools serve one project and do not name it.
    const project = start.run.project?.id;
    k.created.set(
      id,
      created.map((c) =>
        c.project !== undefined || project === undefined || start.run.as !== "worker"
          ? c
          : { ...c, project },
      ),
    );
    k.artifacts.set(
      id,
      artifactFiles(await readArtifactVersions(base, automation, id).catch(() => [])).length,
    );
  };

  {
    const stored = await readAutomations(base);
    problems = stored.problems;
    for (const automation of stored.automations) {
      const k: Kept = {
        automation,
        until: (await readCursor(base, automation.id))?.until ?? {},
        starts: await readStarts(base, automation.id),
        created: new Map(),
        artifacts: new Map(),
      };
      for (const start of k.starts) await readFiles(k, start);
      kept.set(automation.id, k);
    }
  }

  const find = (id: string): Kept => {
    const k = kept.get(id);
    if (k === undefined || k.automation.deleted_at !== undefined) {
      throw new AutomationsError("not_found", "There is no such automation.");
    }
    return k;
  };
  const findStart = (k: Kept, id: string): AutomationStart => {
    const start = k.starts.find((s) => s.id === id);
    if (start === undefined) throw new AutomationsError("not_found", "There is no such start.");
    return start;
  };

  /** Keep a start as it is now, on the disk and here. */
  const put = async (k: Kept, start: AutomationStart): Promise<AutomationStart> => {
    await writeStart(base, start);
    const at = k.starts.findIndex((s) => s.id === start.id);
    if (at < 0) k.starts.push(start);
    else k.starts[at] = start;
    changed();
    return start;
  };
  const save = async (k: Kept, automation: Automation): Promise<void> => {
    await writeAutomation(base, automation);
    k.automation = automation;
    changed();
  };

  const zoneOf = (k: Kept): string => automationZone(k.automation, deps.timeZone);
  const spentToday = (k: Kept): number => {
    const at = now();
    const zone = zoneOf(k);
    const day = localDay(at, zone);
    return startedSince(k, at - 2 * DAY_MS)
      .filter((s) => localDay(s.started_at, zone) === day)
      .reduce((sum, s) => sum + (s.cost?.usd ?? 0), 0);
  };
  const dayIsSpent = (k: Kept): boolean => {
    const budget = k.automation.limits.budget_day;
    return budget !== undefined && spentToday(k) >= budget;
  };

  const problemOf = async (k: Kept, fresh = false): Promise<string | undefined> => {
    const at = now();
    if (!fresh && k.problem !== undefined && at - k.problem.at < PROBLEM_TTL_MS)
      return k.problem.text;
    const { problem, opening } = await ports
      .check(k.automation.run)
      .catch((error: unknown) => ({ problem: messageOf(error), opening: undefined }));
    if (opening === true) return fresh ? problem : undefined;
    const text = problem === undefined ? undefined : deps.redact(problem);
    k.problem = { at, ...(text === undefined ? {} : { text }) };
    return text;
  };

  // ── one start

  const newStart = (
    k: Kept,
    id: string,
    by: AutomationStart["by"],
    state: AutomationStart["state"],
    args?: string,
  ): AutomationStart => {
    const { run, limits } = k.automation;
    const used: AutomationRun =
      args === undefined || run.skill === undefined
        ? run
        : (({ arguments: _old, ...rest }) =>
            args.trim() === "" ? rest : { ...rest, arguments: args.trim() })(run);
    return {
      v: START_VERSION,
      id,
      automation: k.automation.id,
      by,
      asked_at: now(),
      state,
      run: used,
      message: deps.redact(firstMessage(used)).slice(0, 40_000),
      time_minutes: limits.time_minutes,
      ...(limits.budget_start === undefined ? {} : { budget: limits.budget_start }),
    };
  };

  /** Close a start with what `end.json` says; the end is the first one made, whoever asks. */
  const close = async (
    k: Kept,
    start: AutomationStart,
    end: Omit<StartEnd, "v" | "at" | "by"> & { cannot_start?: true },
  ): Promise<AutomationStart> => {
    const { cannot_start, ...rest } = end;
    await claimEnd(base, start.automation, start.id, {
      v: START_VERSION,
      at: now(),
      by: "kodel",
      ...rest,
      ...(rest.reason === undefined ? {} : { reason: deps.redact(rest.reason).slice(0, 1000) }),
    });
    const made = await readEnd(base, start.automation, start.id);
    if (made === undefined) throw new Error(`the end of ${start.id} is not kept`);
    return absorb(k, cannot_start === true ? { ...start, cannot_start } : start, made);
  };

  const absorb = async (
    k: Kept,
    start: AutomationStart,
    end: StartEnd,
  ): Promise<AutomationStart> => {
    const { waits_for: _w, waits_since: _s, ...rest } = start;
    const failed = end.outcome === "failed" || end.outcome === "no_result";
    const done = await put(k, {
      ...rest,
      state: "closed",
      closed_at: end.at,
      outcome: end.outcome,
      ...(end.summary === undefined ? {} : { summary: end.summary }),
      ...(end.reason === undefined ? {} : { reason: end.reason }),
      ...(end.question === undefined ? {} : { question: end.question }),
      ...(end.main === undefined ? {} : { main: end.main }),
      ...(end.links === undefined ? {} : { links: end.links }),
      // Only the work of a planned start counts for the pause.
      ...(failed && end.counted === true && start.by.kind === "trigger"
        ? { counted: true as const }
        : {}),
      ...(start.session === undefined ? {} : { settling: true as const }),
    });
    await readFiles(k, done);
    if (done.counted === true) await pauseWhenFailing(k, done);
    return done;
  };

  const pauseWhenFailing = async (k: Kept, last: AutomationStart): Promise<void> => {
    const { automation } = k;
    if (!automation.enabled) return;
    const failures = failuresInARow(k.starts, automation.enabled_at ?? 0);
    if (failures < automation.limits.pause_after) return;
    await save(k, {
      ...automation,
      enabled: false,
      paused: { at: now(), failures, start: last.id },
    });
    deps.log(`automation ${automation.id} paused after ${failures} failures in a row`);
  };

  /** Start the session of a start whose intention is on the disk. */
  const begin = async (k: Kept, start: AutomationStart): Promise<AutomationStart> => {
    const { waits_for: _w, waits_since: _s, ...ready } = start;
    const checked = await ports.check(start.run).catch((error: unknown) => ({
      problem: messageOf(error),
      skill_hash: undefined,
      opening: undefined,
    }));
    if (checked.opening === true && start.state === "queued") return start;
    if (checked.problem !== undefined) {
      return close(k, start, { outcome: "skipped", reason: checked.problem, cannot_start: true });
    }
    const going = await put(k, {
      ...ready,
      state: "starting",
      started_at: now(),
      ...(checked.skill_hash === undefined ? {} : { skill_hash: checked.skill_hash }),
    });
    const ref = { id: start.automation, start: start.id };
    const made = await ports
      .start({ name: k.automation.name, run: start.run, text: firstMessage(start.run), ref })
      .catch((error: unknown) => ({ ok: false as const, reason: messageOf(error) }));
    if (!made.ok) {
      // A start that says it failed may have left a session all the same: it is taken up, never made twice.
      const left = await ports.find(start.run, ref).catch(() => undefined);
      if (left === undefined) {
        const { started_at: _at, ...never } = going;
        return close(k, never, { outcome: "skipped", reason: made.reason, cannot_start: true });
      }
      return put(k, { ...going, state: "running", session: left });
    }
    return put(k, { ...going, state: "running", session: made.session });
  };

  const underWay = (k: Kept, but?: string): AutomationStart | undefined =>
    k.starts.find((s) => s.id !== but && s.state !== "queued" && startIsOpen(s));

  /** A start that waits: begin it, keep it waiting or skip it. */
  const step = async (k: Kept, start: AutomationStart): Promise<void> => {
    const planned = start.by.kind === "trigger";
    if (planned) {
      if (!k.automation.enabled) {
        await close(k, start, { outcome: "skipped", reason: "The automation was turned off." });
        return;
      }
      const held = ports.held(start.run);
      if (held !== undefined) {
        await close(k, start, { outcome: "skipped", reason: held });
        return;
      }
      if (underWay(k, start.id) !== undefined) return;
    }
    if (dayIsSpent(k)) {
      await close(k, start, { outcome: "skipped", reason: "The budget of the day is reached." });
      return;
    }
    if (planned && !(await ports.room(start.run))) {
      const since = start.waits_since ?? now();
      if (now() - since >= PLACE_WAIT_MS) {
        await close(k, start, { outcome: "skipped", reason: "No free place for an hour." });
      } else if (start.waits_for !== "place") {
        await put(k, { ...start, waits_for: "place", waits_since: since });
      }
      return;
    }
    await begin(k, start);
  };

  /** The planned time of a trigger has come. */
  const plan = async (k: Kept, trigger: string, kind: string, planned: number): Promise<void> => {
    const { automation } = k;
    const late = now() - planned;
    const by = {
      kind: "trigger" as const,
      trigger,
      name: kind,
      planned,
      ...(late > LATE_MS ? { late: true as const } : {}),
    };
    const open = underWay(k);
    const waiting = k.starts.find((s) => s.state === "queued" && s.by.kind === "trigger");
    const lastHour = k.starts.filter(
      (s) => s.by.kind === "trigger" && s.outcome !== "skipped" && s.asked_at > now() - 60 * 60_000,
    ).length;
    const skip =
      late > MISSED_MS
        ? "The node was off, and it is more than a day late."
        : late > LATE_MS && automation.limits.missed === "skip"
          ? "The node was off at that time."
          : (ports.held(automation.run) ??
            (lastHour >= AUTOMATION_STARTS_AN_HOUR
              ? `More than ${AUTOMATION_STARTS_AN_HOUR} starts in an hour.`
              : undefined));
    if (skip === undefined && waiting !== undefined && automation.limits.overlap === "wait") {
      await put(k, { ...waiting, joined: (waiting.joined ?? 0) + 1 });
      return;
    }
    // Queued first: the intention is on the disk before anything begins, under the id of this time.
    const start: AutomationStart = {
      ...newStart(k, plannedStartId(trigger, planned), by, "queued"),
      ...(open === undefined ? {} : { waits_for: "last" as const }),
    };
    if (!(await createStart(base, start))) return;
    k.starts.push(start);
    changed();
    if (skip !== undefined) {
      await close(k, start, { outcome: "skipped", reason: skip });
      return;
    }
    if ((open ?? waiting) !== undefined && automation.limits.overlap === "fail") {
      await close(k, start, { outcome: "failed", reason: "The last start was still going." });
    }
  };

  const planAll = async (k: Kept): Promise<void> => {
    const { automation } = k;
    if (!automation.enabled) return;
    for (const trigger of automation.on) {
      const read = readTrigger(trigger);
      if (!read.ok || read.last === undefined) continue;
      const since = k.until[trigger.id] ?? automation.enabled_at ?? now();
      const planned = read.last(now());
      if (planned === undefined || planned <= since) continue;
      await plan(k, trigger.id, trigger.trigger, planned);
      // After the intention: a node killed between the two finds the start by its id and only moves on.
      k.until = { ...k.until, [trigger.id]: planned };
      await writeCursor(base, automation.id, k.until);
    }
  };

  /** Look at the session of a start and do what its state asks for. */
  const watch = async (k: Kept, before: AutomationStart): Promise<void> => {
    let start = before;
    const at = now();
    const look = await ports.look(start);
    const end =
      start.state === "closed" ? undefined : await readEnd(base, start.automation, start.id);
    const until = end?.at ?? start.closed_at ?? at;
    if (look !== undefined && look.unknown === undefined) {
      const turns = turnsOf(look.events, until, at);
      const said = turns.cost;
      const model = turns.model ?? start.session?.model;
      if (
        said.usd !== start.cost?.usd ||
        said.output_tokens !== start.cost?.output_tokens ||
        said.input_tokens !== start.cost?.input_tokens ||
        model !== start.session?.model ||
        (!turns.working && turns.work_ms !== start.work_ms)
      ) {
        start = await put(k, {
          ...start,
          cost: said,
          work_ms: turns.work_ms,
          ...(start.session === undefined || model === undefined
            ? {}
            : { session: { ...start.session, model } }),
        });
      }
    }
    if (end !== undefined) start = await absorb(k, start, end);

    const overTime = at - (start.started_at ?? at) >= start.time_minutes * 60_000;
    if (start.state === "closed") {
      if (look?.unknown === true && !overTime) return;
      const turns =
        look === undefined || look.unknown === true ? undefined : turnsOf(look.events, until, at);
      if (look?.live === true && turns?.working === true && !overTime) return;
      const changes = await ports.changes(start).catch(() => undefined);
      const { settling: _settling, ...rest } = start;
      await put(k, {
        ...rest,
        ...(turns === undefined ? {} : { work_ms: turns.work_ms }),
        ...(changes === undefined || changes.files === 0 ? {} : { changes }),
      });
      await readFiles(k, start);
      const spoken = look?.events.some((e) => e.type === "message.person" && e.ts > until) === true;
      // Its place is given back; a message of the person's continues the conversation all the same.
      if (look?.live === true && !spoken) await ports.stop(start).catch(() => undefined);
      return;
    }

    if (overTime) {
      await close(k, start, {
        outcome: "failed",
        reason: `Stopped after ${start.time_minutes} minutes.`,
        counted: true,
      });
      await ports
        .stop(start)
        .catch((error: unknown) => deps.log(`automation ${start.automation}: ${messageOf(error)}`));
      return;
    }
    if (look === undefined) {
      await close(k, start, {
        outcome: "no_result",
        reason: "The session is no longer there.",
        counted: true,
      });
      return;
    }
    if (look.unknown === true) return;
    const turns = turnsOf(look.events, at, at);
    if (!look.live) {
      await close(
        k,
        start,
        look.stopped
          ? { outcome: "stopped", reason: "Stopped by a person." }
          : turns.last === "error"
            ? { outcome: "failed", reason: turns.error ?? "The engine failed.", counted: true }
            : {
                outcome: "no_result",
                reason: turns.error ?? "The session ended without a result.",
                counted: true,
              },
      );
      return;
    }
    if (turns.working || turns.last === undefined) return;
    if (start.budget !== undefined && turns.cost.usd >= start.budget) {
      await close(k, start, {
        outcome: "failed",
        reason: `The budget of a start is reached: ${money(turns.cost.usd)} of ${money(start.budget)}.`,
        counted: true,
      });
      return;
    }
    // A person ended the turn: they work with it now, and the time limit bounds it.
    if (turns.last === "interrupted") return;
    if (turns.last === "error") {
      await close(k, start, {
        outcome: "failed",
        reason: turns.error ?? "The engine failed.",
        counted: true,
      });
      return;
    }
    if (start.reminded_at === undefined) {
      if (dayIsSpent(k)) {
        await close(k, start, {
          outcome: "failed",
          reason: "The budget of the day is reached.",
          counted: true,
        });
        return;
      }
      // Before it is said: a node killed here never says it twice.
      const told = await put(k, { ...start, reminded_at: at });
      const taken = await ports.tell(told, REMINDER).catch(() => false);
      if (!taken) {
        const { reminded_at: _r, ...again } = told;
        await put(k, again);
      }
      return;
    }
    const begun = look.events.findLast((e) => e.type === "turn.started")?.ts ?? 0;
    if (begun >= start.reminded_at || at - start.reminded_at > LATE_MS) {
      await close(k, start, {
        outcome: "no_result",
        reason: "The session ended without a result. kodel reminded the agent once.",
        counted: true,
      });
    }
  };

  /** What a node before this one left begun: a session is taken up, an intention with none is over. */
  const left = new Set(
    [...kept.values()].flatMap((k) =>
      k.starts.filter((s) => s.state === "starting").map((s) => `${s.automation}/${s.id}`),
    ),
  );
  const takeUp = async (k: Kept): Promise<void> => {
    for (const start of k.starts.filter((s) => left.has(`${s.automation}/${s.id}`))) {
      let session: StartedSession | undefined;
      try {
        session = await ports.find(start.run, { id: start.automation, start: start.id });
      } catch {
        // Its project is not open yet: looked at again, for as long as the start might have run.
        if (now() - start.asked_at < start.time_minutes * 60_000) continue;
      }
      left.delete(`${start.automation}/${start.id}`);
      if (session !== undefined) await put(k, { ...start, state: "running", session });
      else {
        await close(k, start, {
          outcome: "failed",
          reason: "The node restarted before the session was there.",
        });
      }
    }
  };

  const work = async (k: Kept): Promise<void> => {
    for (const start of k.starts.filter((s) => s.state === "running" || s.settling === true)) {
      if (start.session !== undefined) await watch(k, start);
    }
    if (k.automation.deleted_at === undefined) await planAll(k);
    for (const start of k.starts.filter((s) => s.state === "queued")) await step(k, start);
  };

  const tick = async (): Promise<void> => {
    await Promise.all(
      [...kept.values()].map((k) =>
        lane(k.automation.id, async () => {
          if (closed) return;
          await takeUp(k);
          await work(k);
        }).catch((error: unknown) => {
          deps.log(`automation ${k.automation.id}: ${deps.redact(messageOf(error))}`);
        }),
      ),
    );
  };
  const tickOnce = (): Promise<void> => {
    ticking ??= tick().finally(() => {
      ticking = undefined;
    });
    return ticking;
  };

  // ── what is read

  const sessionRef = (start: AutomationStart): AutomationSessionRef | undefined => {
    if (start.session === undefined) return undefined;
    if (start.run.as === "manager") return { as: "manager", id: start.session.id };
    return start.run.project === undefined
      ? undefined
      : {
          as: "worker",
          project: start.run.project.id,
          wid: start.session.name.replace(/^kx-/, ""),
        };
  };

  const startView = (k: Kept, start: AutomationStart): AutomationStartView => {
    const created = k.created.get(start.id) ?? [];
    const of = (...kinds: AutomationCreated["kind"][]) =>
      created.filter((c) => kinds.includes(c.kind)).length;
    const session = sessionRef(start);
    const { by } = start;
    return {
      id: start.id,
      automation: start.automation,
      by:
        by.kind === "person"
          ? by
          : {
              kind: "trigger",
              trigger: by.trigger,
              planned: by.planned,
              ...(by.late === undefined ? {} : { late: by.late }),
            },
      asked_at: start.asked_at,
      state: start.state,
      ...(start.waits_for === undefined ? {} : { waits_for: start.waits_for }),
      ...(start.joined === undefined ? {} : { joined: start.joined }),
      ...(start.started_at === undefined ? {} : { started_at: start.started_at }),
      ...(start.closed_at === undefined ? {} : { closed_at: start.closed_at }),
      ...(start.outcome === undefined ? {} : { outcome: start.outcome }),
      ...(start.summary === undefined ? {} : { summary: start.summary }),
      ...(start.reason === undefined ? {} : { reason: start.reason }),
      ...(start.question === undefined ? {} : { question: start.question }),
      ...(start.cannot_start === undefined ? {} : { cannot_start: start.cannot_start }),
      ...(start.cost === undefined ? {} : { cost: start.cost }),
      ...(start.work_ms === undefined ? {} : { work_ms: start.work_ms }),
      counts: {
        artifacts: k.artifacts.get(start.id) ?? 0,
        proposals: of("pipeline", "skill", "plugin", "settings"),
        tasks: of("task"),
        runs: of("run"),
      },
      ...(isNewResult(start) ? { fresh: true as const } : {}),
      ...(session === undefined ? {} : { session }),
    };
  };

  const view = async (k: Kept): Promise<AutomationView> => {
    const { automation } = k;
    const zone = zoneOf(k);
    const at = now();
    const month = localDay(at, zone).slice(0, 7);
    const inMonth = startedSince(k, at - 32 * DAY_MS).filter((s) =>
      localDay(s.started_at, zone).startsWith(month),
    );
    const spent = dayIsSpent(k);
    const next = automation.enabled
      ? nextStart(automation.on, spent ? nextLocalDay(at, zone) - 1 : at)
      : undefined;
    const problem = await problemOf(k);
    const going =
      k.starts.findLast((s) => s.state === "running" || s.state === "starting") ??
      k.starts.findLast((s) => s.state === "queued");
    return {
      ...specOf(automation),
      id: automation.id,
      rev: automation.rev,
      enabled: automation.enabled,
      ...(automation.paused === undefined ? {} : { paused: automation.paused }),
      ...(problem === undefined ? {} : { problem }),
      when: triggerWords(automation.on),
      time_zone: zone,
      ...(next === undefined ? {} : { next_at: next }),
      ...(spent ? { budget_reached: true as const } : {}),
      created_at: automation.created_at,
      changed_at: automation.changed_at,
      changed_by: automation.changed_by,
      month: {
        usd: usdOf(inMonth, 0, Number.POSITIVE_INFINITY),
        ...(inMonth.some((s) => s.cost?.unpriced === true) ? { unpriced: true as const } : {}),
        work_ms: inMonth.reduce((sum, s) => sum + (s.work_ms ?? 0), 0),
        starts: inMonth.length,
      },
      recent: k.starts
        .slice(-RECENT)
        .reverse()
        .map((s) => startView(k, s)),
      fresh: k.starts.filter(isNewResult).length,
      ...(going === undefined ? {} : { going: going.id }),
      ...(ports.noSandbox() ? { no_sandbox: true as const } : {}),
    };
  };

  /** Times before now are accounted for: what is on from now starts from now. */
  const fromNow = async (k: Kept, triggers: readonly { id: string }[]): Promise<void> => {
    const at = now();
    const until: Record<string, number> = {};
    for (const { id } of k.automation.on) {
      until[id] = triggers.some((t) => t.id === id) ? at : (k.until[id] ?? at);
    }
    k.until = until;
    await writeCursor(base, k.automation.id, until);
  };

  const checkSpec = (spec: AutomationSpec, enabled: boolean): void => {
    const problem = enabled ? automationOnProblem(spec) : automationProblem(spec);
    if (problem !== undefined) throw new AutomationsError("bad_request", problem);
  };

  /** Its project with the lasting id: another repository registered later under the same name is not it. */
  const pinned = (spec: AutomationSpec): AutomationSpec =>
    spec.run.project === undefined || spec.run.project.uuid !== undefined
      ? spec
      : { ...spec, run: { ...spec.run, project: ports.project(spec.run.project.id) } };

  // ── the four changes of a definition, each inside the automation's lane

  const make = async (
    id: string,
    spec: AutomationSpec,
    enabled: boolean,
    who: string,
  ): Promise<Kept> => {
    checkSpec(spec, enabled);
    const at = now();
    const automation: Automation = {
      v: AUTOMATION_VERSION,
      ...pinned(spec),
      id,
      rev: 1,
      enabled,
      ...(enabled ? { enabled_at: at } : {}),
      created_at: at,
      changed_at: at,
      changed_by: who,
    };
    const k: Kept = {
      automation,
      until: {},
      starts: [],
      created: new Map(),
      artifacts: new Map(),
    };
    await writeAutomation(base, automation);
    await fromNow(k, spec.on);
    kept.set(id, k);
    changed();
    return k;
  };

  const change = async (
    id: string,
    rev: number,
    spec: AutomationSpec,
    who: string,
  ): Promise<Kept> => {
    const k = find(id);
    const old = k.automation;
    if (old.rev !== rev) {
      throw new AutomationsError("conflict", "The automation changed since you opened it.");
    }
    checkSpec(spec, old.enabled);
    const moved = spec.on.filter((t) => {
      const was = old.on.find((o) => o.id === t.id);
      return was === undefined || JSON.stringify(was) !== JSON.stringify(t);
    });
    await save(k, {
      ...old,
      ...pinned(spec),
      rev: old.rev + 1,
      changed_at: now(),
      changed_by: who,
    });
    await fromNow(k, moved);
    delete k.problem;
    return k;
  };

  const enable = async (id: string, on: boolean, who: string): Promise<Kept> => {
    const k = find(id);
    const old = k.automation;
    if (old.enabled === on) return k;
    // One that cannot start now is turned on all the same: the list says so, and it starts once that is fixed.
    if (on) checkSpec(specOf(old), true);
    // Before it is on: a node killed between the two makes up nothing of the time it was off.
    if (on) await fromNow(k, old.on);
    const { paused: _paused, ...rest } = old;
    await save(k, {
      ...(on ? rest : old),
      enabled: on,
      ...(on ? { enabled_at: now() } : {}),
      changed_at: now(),
      changed_by: who,
    });
    return k;
  };

  const worksNow = (k: Kept): boolean =>
    k.starts.some((s) => s.state === "running" || s.state === "starting");
  const remove = async (id: string, who: string): Promise<void> => {
    const k = find(id);
    if (worksNow(k)) throw new AutomationsError("refused", WORKS_NOW);
    for (const start of k.starts.filter((s) => s.state === "queued")) {
      await close(k, start, { outcome: "skipped", reason: "The automation was deleted." });
    }
    await save(k, {
      ...k.automation,
      enabled: false,
      deleted_at: now(),
      changed_at: now(),
      changed_by: who,
    });
  };

  // ── what managers proposed

  const aboutOf = (p: AutomationProposal): Kept | undefined => {
    const k = kept.get(p.automation);
    return k === undefined || k.automation.deleted_at !== undefined ? undefined : k;
  };
  const isOutdated = (p: AutomationProposal): boolean => {
    const k = aboutOf(p);
    return proposalIsOutdated(p, k === undefined ? [] : [k.automation]);
  };

  /** The automation as this proposal makes it; what is not in a change is the automation's own. */
  const proposedSpec = (p: AutomationProposal): AutomationSpec => {
    if (p.spec !== undefined) return p.spec;
    const k = aboutOf(p);
    if (k === undefined) throw new AutomationsError("conflict", GONE);
    if (p.fields === undefined) return specOf(k.automation);
    const made = applyAutomationFields(specOf(k.automation), p.fields, deps.timeZone, (id) =>
      ports.project(id),
    );
    if (!made.ok) throw new AutomationsError("bad_request", made.why);
    return made.spec;
  };

  /** Why it cannot be accepted as it stands now, by the state of the automation: its `rev` does not say these. */
  const blockedOf = (p: AutomationProposal, spec: AutomationSpec): string | undefined => {
    if (!ports.serves(spec.run)) {
      return `The project ${spec.run.project?.id ?? ""} is not on this node.`;
    }
    const k = aboutOf(p);
    if (k === undefined) return undefined;
    switch (p.kind) {
      case "enable":
        if (k.automation.enabled) return "Already on";
        return timeHasPassed(spec, now()) ? TIME_PASSED : automationOnProblem(spec);
      case "disable":
        return k.automation.enabled ? undefined : "Already off";
      case "delete":
        return worksNow(k) ? WORKS_NOW : undefined;
      default:
        return undefined;
    }
  };

  const proposalView = (p: AutomationProposal): AutomationProposalView => {
    const k = aboutOf(p);
    const outdated = p.decision === undefined && isOutdated(p);
    const open = p.decision === undefined && !outdated;
    let spec = p.spec;
    let unread: string | undefined;
    try {
      if (open) spec = proposedSpec(p);
    } catch (error) {
      unread = messageOf(error);
    }
    const blocked = open ? (unread ?? (spec && blockedOf(p, spec))) : undefined;
    const { decision } = p;
    return {
      id: p.id,
      kind: p.kind,
      automation: p.automation,
      name: p.kind === "create" ? p.name : (k?.automation.name ?? p.name),
      reason: p.reason,
      projects: p.projects,
      ...(p.node === undefined ? {} : { node: p.node }),
      by: {
        ...(p.by.session === undefined ? {} : { session: p.by.session }),
        ...(p.by.access === undefined ? {} : { access: p.by.access }),
      },
      proposed_at: p.proposed_at,
      state: outdated ? "outdated" : (decision?.outcome ?? "waits"),
      ...(p.kind !== "create" && k === undefined ? { gone: true as const } : {}),
      ...(blocked === undefined ? {} : { blocked }),
      ...(open && p.kind === "create" && spec !== undefined && timeHasPassed(spec, now())
        ? { on_blocked: TIME_PASSED }
        : {}),
      ...(spec === undefined ? {} : { facts: automationFacts(spec, deps.timeZone) }),
      ...(open && p.kind === "change" && k !== undefined && spec !== undefined
        ? { changes: shortAutomationChanges(specOf(k.automation), spec) }
        : {}),
      ...(decision === undefined
        ? {}
        : {
            decision: {
              at: decision.at,
              by: decision.by,
              edited: decision.edited,
              ...(decision.enabled === undefined ? {} : { enabled: decision.enabled }),
              ...(decision.replaced_by === undefined ? {} : { replaced_by: decision.replaced_by }),
            },
          }),
    };
  };

  const readProposal = async (id: string): Promise<AutomationProposal> => {
    const p = await readAutomationProposal(base, id).catch(() => undefined);
    if (p === undefined) throw new AutomationsError("not_found", "There is no such proposal.");
    return p;
  };
  const detailOf = (p: AutomationProposal): AutomationProposalDetail => {
    const shown = proposalView(p);
    const k = aboutOf(p);
    if (shown.state !== "waits" || (p.kind !== "create" && k === undefined)) return shown;
    if (p.kind !== "create" && p.kind !== "change") return shown;
    return {
      ...shown,
      ...(shown.facts === undefined ? {} : { spec: proposedSpec(p) }),
      ...(p.kind === "change" && k !== undefined
        ? { was: specOf(k.automation), enabled: k.automation.enabled }
        : {}),
    };
  };

  /** Decide a proposal that still waits: in the lane of its automation and under the lock of the proposals. */
  const decide = async (
    id: string,
    work: (p: AutomationProposal) => Promise<NonNullable<AutomationProposal["decision"]>>,
  ): Promise<AutomationProposalDetail> => {
    const { automation } = await readProposal(id);
    const decided = await lane(automation, () =>
      withAutomationProposals(base, async () => {
        const p = await readProposal(id);
        if (p.decision !== undefined) {
          throw new AutomationsError(
            "conflict",
            p.decision.outcome === "replaced"
              ? "A newer proposal replaced this one."
              : `This proposal was ${p.decision.outcome} already.`,
          );
        }
        const next = { ...p, decision: await work(p) };
        await writeAutomationProposal(base, next);
        return next;
      }),
    );
    changed();
    return detailOf(decided);
  };

  const accept = async (
    p: AutomationProposal,
    input: { spec?: AutomationSpec; enabled?: boolean },
    who: string,
  ): Promise<NonNullable<AutomationProposal["decision"]>> => {
    const k = aboutOf(p);
    const done = { outcome: "accepted" as const, at: now(), by: who, edited: [] };
    if (p.kind === "create" && kept.has(p.automation)) {
      // Made already, by a node that stopped before it wrote the decision: never made twice.
      return { ...done, enabled: kept.get(p.automation)?.automation.enabled === true };
    }
    if (p.kind !== "create" && k === undefined) throw new AutomationsError("conflict", GONE);
    if (isOutdated(p)) {
      throw new AutomationsError(
        "conflict",
        "The automation changed since. Ask for a new proposal.",
      );
    }
    if (p.kind !== "create" && p.kind !== "change" && input.spec !== undefined) {
      throw new AutomationsError("bad_request", `To ${p.kind} it takes no other fields.`);
    }
    if (p.kind !== "create" && input.enabled !== undefined) {
      throw new AutomationsError("bad_request", "Only a new automation is turned on with it.");
    }
    const proposed = proposedSpec(p);
    const spec = input.spec ?? proposed;
    const blocked = blockedOf(p, spec);
    if (blocked !== undefined) throw new AutomationsError("refused", blocked);
    const edited = automationChanges(proposed, spec)
      // The form names what a start runs on where the proposal left it to the node: no correction of a person's.
      .filter((c) => c.was !== undefined || !["engine", "model", "effort"].includes(c.field))
      .map((c) => c.field);
    switch (p.kind) {
      case "create": {
        const enabled = input.enabled === true;
        if (enabled && timeHasPassed(spec, now())) {
          throw new AutomationsError("refused", TIME_PASSED);
        }
        await make(p.automation, spec, enabled, who);
        return { ...done, edited, enabled };
      }
      case "change": {
        const old = (k as Kept).automation;
        const moved = JSON.stringify(old.on) !== JSON.stringify(spec.on);
        if (old.enabled && moved && timeHasPassed(spec, now())) {
          throw new AutomationsError("refused", TIME_PASSED);
        }
        await change(p.automation, old.rev, spec, who);
        return { ...done, edited };
      }
      case "delete":
        await remove(p.automation, who);
        return done;
      case "enable":
      case "disable":
        await enable(p.automation, p.kind === "enable", who);
        return done;
    }
  };

  const service: AutomationsService = {
    async list() {
      const live = [...kept.values()].filter((k) => k.automation.deleted_at === undefined);
      return {
        automations: await Promise.all(live.map(view)),
        problems,
        time_zone: deps.timeZone,
        ...(ports.noSandbox() ? { no_sandbox: true as const } : {}),
        proposals: (await listAutomationProposals(base))
          .filter((p) => p.decision === undefined)
          .map(proposalView),
      };
    },
    async detail(id, before) {
      const k = find(id);
      const all = [...k.starts].reverse();
      const from = before === undefined ? 0 : all.findIndex((s) => s.id === before) + 1;
      const page = all.slice(from, from + PAGE);
      return {
        automation: await view(k),
        starts: page.map((s) => startView(k, s)),
        ...(from + PAGE < all.length ? { more: true as const } : {}),
      };
    },
    async create(spec, enabled, who) {
      const id = newAutomationId();
      return lane(id, async () => view(await make(id, spec, enabled, who)));
    },
    change: (id, rev, spec, who) => lane(id, async () => view(await change(id, rev, spec, who))),
    enable: (id, on, who) => lane(id, async () => view(await enable(id, on, who))),
    remove: (id, who) => lane(id, () => remove(id, who)),
    run: async (id, args, rev) => {
      const k = find(id);
      const start = await lane(id, async () => {
        find(id);
        if (rev !== undefined && rev !== k.automation.rev) {
          throw new AutomationsError("conflict", "The automation changed since it was shown.");
        }
        if (args !== undefined && k.automation.run.skill === undefined) {
          throw new AutomationsError("bad_request", "Only a skill takes arguments.");
        }
        if (dayIsSpent(k)) {
          throw new AutomationsError("refused", "The budget of the day is reached.");
        }
        const problem = await problemOf(k, true);
        if (problem !== undefined) throw new AutomationsError("refused", problem);
        const at = now();
        const random = randomInt(36 ** 4)
          .toString(36)
          .padStart(4, "0");
        const made = newStart(k, manualStartId(at, random), { kind: "person" }, "starting", args);
        if (!(await createStart(base, made))) throw new Error("two starts have one id");
        k.starts.push(made);
        changed();
        return made;
      });
      // The answer does not wait for the folder and the engine; the lane does.
      void lane(id, async () => {
        // A person may have stopped it since.
        if (findStart(k, start.id).state === "starting") await begin(k, start);
      }).catch((error: unknown) => {
        deps.log(`automation ${id}: ${deps.redact(messageOf(error))}`);
      });
      return startView(k, start);
    },
    async start(id, startId) {
      const k = find(id);
      const start = findStart(k, startId);
      if (start.state !== "closed") await readFiles(k, start);
      const files = artifactFiles(await readArtifactVersions(base, id, startId));
      const created = k.created.get(startId) ?? [];
      const states = await ports.states(created).catch(() => created.map(() => undefined));
      const look =
        start.session === undefined ? undefined : await ports.look(start).catch(() => undefined);
      return {
        ...startView(k, start),
        name: k.automation.name,
        run: start.run,
        message: start.message,
        ...(start.skill_hash === undefined ? {} : { skill_hash: start.skill_hash }),
        time_minutes: start.time_minutes,
        ...(start.budget === undefined ? {} : { budget: start.budget }),
        ...(start.session === undefined ? {} : { engine: start.session.engine }),
        ...(start.session?.model === undefined ? {} : { model: start.session.model }),
        ...(start.session?.branch === undefined ? {} : { branch: start.session.branch }),
        ...(start.changes === undefined ? {} : { changes: start.changes }),
        artifacts: files.map(({ latest, versions }) => ({
          id: latest.id,
          name: latest.name,
          kind: latest.kind,
          mime: latest.mime,
          bytes: latest.bytes,
          at: latest.at,
          version: latest.version,
          versions: versions.map((v) => ({ version: v.version, bytes: v.bytes, at: v.at })),
        })),
        created: created.map((c, i): AutomationCreatedView => {
          const state = states[i];
          return {
            kind: c.kind,
            id: c.id,
            ...(c.project === undefined ? {} : { project: c.project }),
            ...(c.title === undefined ? {} : { title: c.title }),
            ...(state === undefined ? {} : { state }),
          };
        }),
        links: start.links ?? [],
        ...(start.main === undefined ? {} : { main: start.main }),
        ...(start.session === undefined
          ? {}
          : { session_state: look === undefined ? "gone" : look.live ? "live" : "over" }),
      };
    },
    proposal: async (id) => detailOf(await readProposal(id)),
    accept: (id, input, who) => decide(id, (p) => accept(p, input, who)),
    discard: (id, who) =>
      decide(id, async () => ({ outcome: "discarded", at: now(), by: who, edited: [] })),
    stop: (id, startId) =>
      lane(id, async () => {
        const k = find(id);
        const start = findStart(k, startId);
        if (start.state === "closed") return;
        await close(k, start, { outcome: "stopped", reason: "Stopped by a person." });
        if (start.session !== undefined) await ports.stop(start);
      }),
    seen: (id, startId) =>
      lane(id, async () => {
        const k = find(id);
        const start = findStart(k, startId);
        if (start.state !== "closed" || start.seen_at !== undefined) return;
        await put(k, { ...start, seen_at: now() });
      }),
    creatorOf(project, task) {
      for (const k of kept.values()) {
        if (k.automation.deleted_at !== undefined) continue;
        for (const [start, created] of k.created) {
          if (created.some((c) => c.kind === "task" && c.id === task && c.project === project)) {
            return { automation: k.automation.id, name: k.automation.name, start };
          }
        }
      }
      return undefined;
    },
    tick: tickOnce,
    begin() {
      if (timer !== undefined) return;
      timer = setInterval(() => void tickOnce(), AUTOMATIONS_TICK_MS);
      timer.unref?.();
      void tickOnce();
    },
    async close() {
      closed = true;
      if (timer !== undefined) clearInterval(timer);
      await ticking?.catch(() => undefined);
    },
  };
  return service;
}
