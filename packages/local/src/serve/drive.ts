/**
 * The host's drive of the background runs of one project (decision V13): at each look of the node, every open run
 * whose live agent the host drives is read without serving (`inspect`), and the agent is given its next step as a
 * turn when it is idle; the session of such an agent is ended when its run is over. It runs whether serve is on or
 * not: a run started by hand on the node is the host's to drive too. It decides nothing about a run: the gates, the
 * pauses and the stops stay the person's, and the checks stay the engine's.
 */
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { NextStep } from "@kodel-ai/pipeline-core";
import {
  DRIVE_MEMORY_VERSION,
  decodeDriveMemory,
  encodeDriveMemory,
  planHostTurn,
} from "@kodel-ai/pipeline-core/serve";
import { readText, writeAtomic } from "../exclusive-record";
import type { RunSummary } from "../pipeline-host";
import type { RunMeta } from "../store";
import { ENDED } from "./gather";

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** What the drive reads of the runs. */
export interface DriveHostPort {
  runSummaries(options?: { skip?: (runId: string) => boolean }): Promise<RunSummary[]>;
  open(runId: string): Promise<{ inspect(): Promise<NextStep> } | undefined>;
  /** The root of another checkout that made the run, when it is not this one: its agents are not this host's. */
  foreignRootOf?(meta: RunMeta): string | undefined;
}

/** The agent of a run, as the drive needs it. */
export interface DriveWorkerView {
  state: string;
  hostDriven?: true;
  /** When the agent last said anything (milliseconds), when its record tells. */
  lastOutputAt?: number;
}

/** What the drive asks of the executor. */
export interface DriveExecutorPort {
  statuses(runIds: readonly string[]): Promise<Map<string, DriveWorkerView>>;
  turn(target: { runId: string; node: string; attempt: number; text: string }): Promise<boolean>;
  finish(runId: string): Promise<void>;
}

/** Where the drive keeps the turns it gave, so a node that restarts does not give them again. */
export interface DriveMemoryPort {
  load(): Promise<Map<string, number>>;
  save(given: ReadonlyMap<string, number>): Promise<void>;
}

/**
 * The drive's memory in one file (`drive.json` in the project's folder under the node's state base). A file that
 * cannot be read is said and read as empty: the turns of a step are then given again, as before the file was kept.
 */
export function fileDriveMemory(file: string): DriveMemoryPort {
  return {
    async load() {
      const text = await readText(file);
      if (text === undefined) return new Map();
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        throw new Error(`${file} cannot be read: not JSON`);
      }
      const decoded = decodeDriveMemory(raw);
      if (!decoded.ok) throw new Error(`${file} cannot be read: ${decoded.why}`);
      return new Map(Object.entries(decoded.memory.given));
    },
    async save(given) {
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const text = encodeDriveMemory({ v: DRIVE_MEMORY_VERSION, given: Object.fromEntries(given) });
      await writeAtomic(file, text, process.pid);
    },
  };
}

export interface HostDriver {
  /** One look at the runs; never throws: what went wrong is logged once per change. */
  drive(): Promise<void>;
}

export function createHostDriver(deps: {
  host: DriveHostPort;
  executor: DriveExecutorPort;
  log: (line: string) => void;
  now?: () => number;
  /** Where the turns given are kept beyond the life of the node; without it, only in this process. */
  memory?: DriveMemoryPort;
}): HostDriver {
  const now = deps.now ?? Date.now;
  /** When each run was first seen over while its agent lived: its turn may still be ending. */
  const overSince = new Map<string, number>();
  /** Turns given, by `turnKey`: how many for each attempt of a step. Read from `memory` at the first look. */
  let given = new Map<string, number>();
  let loaded = deps.memory === undefined;
  /** The memory could not be read: it is not written over (a newer kodel's file stays), and the turns live here only. */
  let unread = false;
  /** The last trouble with the memory, said once. */
  let memoryProblem: string | undefined;
  const memorySays = (why: string | undefined) => {
    if (why !== undefined && why !== memoryProblem) deps.log(why);
    memoryProblem = why;
  };
  const load = async () => {
    if (loaded || deps.memory === undefined) return;
    loaded = true;
    try {
      given = await deps.memory.load();
      memorySays(undefined);
    } catch (error) {
      unread = true;
      memorySays(
        `the turns the host gave are not known, and are kept only until the node stops: ${messageOf(error)}`,
      );
    }
  };
  const save = async () => {
    if (deps.memory === undefined || unread) return;
    try {
      await deps.memory.save(given);
      memorySays(undefined);
    } catch (error) {
      memorySays(`the turns the host gave cannot be kept: ${messageOf(error)}`);
    }
  };
  /** Forget the turns of a run that is over; true when there were any. */
  const forget = (runId: string): boolean => {
    let any = false;
    for (const key of [...given.keys()]) {
      if (key.startsWith(`${runId}:`)) {
        given.delete(key);
        any = true;
      }
    }
    return any;
  };
  /** Ended runs whose agent was let go: not read again. */
  const done = new Set<string>();
  let problem: string | undefined;
  /** The last trouble said of each run, so a run that cannot be driven is not said again every look. */
  const troubles = new Map<string, string>();

  const say = (why: string | undefined) => {
    if (why !== undefined && why !== problem) deps.log(why);
    problem = why;
  };

  const drive = async (): Promise<void> => {
    await load();
    let summaries: RunSummary[];
    try {
      summaries = await deps.host.runSummaries({ skip: (runId) => done.has(runId) });
    } catch (error) {
      say(`the host cannot read the runs to drive them: ${messageOf(error)}`);
      return;
    }
    const runs = summaries.filter(
      (s) =>
        s.state !== undefined &&
        !done.has(s.meta.runId) &&
        deps.host.foreignRootOf?.(s.meta) === undefined,
    );
    if (runs.length === 0) {
      say(undefined);
      return;
    }
    let agents: Map<string, DriveWorkerView>;
    try {
      agents = await deps.executor.statuses(runs.map((r) => r.meta.runId));
    } catch (error) {
      say(`the host cannot read the agents of the runs to drive them: ${messageOf(error)}`);
      return;
    }
    say(undefined);
    let changed = false;
    for (const summary of runs) {
      const runId = summary.meta.runId;
      const agent = agents.get(runId);
      if (agent?.hostDriven !== true) {
        // Not an agent the host drives (or none): an ended run is not looked at again.
        if (ENDED.includes(summary.state?.status ?? "")) {
          done.add(runId);
          if (forget(runId)) changed = true;
        }
        continue;
      }
      const live = agent.state === "starting" || agent.state === "running";
      try {
        const run = await deps.host.open(runId);
        if (run === undefined) continue;
        const step = await run.inspect();
        const at = now();
        if ("done" in step && !overSince.has(runId)) overSince.set(runId, at);
        const since = overSince.get(runId);
        const action = planHostTurn({
          runId,
          step,
          agent: {
            live,
            hostDriven: true,
            ...(agent.lastOutputAt === undefined
              ? {}
              : { quietMs: Math.max(0, at - agent.lastOutputAt) }),
          },
          given: (key) => given.get(key) ?? 0,
          ...(since === undefined ? {} : { overForMs: at - since }),
        });
        if (action.kind === "finish") {
          await deps.executor.finish(runId);
          deps.log(`run ${runId} is over: its agent is let go`);
          done.add(runId);
          overSince.delete(runId);
          if (forget(runId)) changed = true;
        } else if (action.kind === "turn") {
          const taken = await deps.executor.turn({
            runId,
            node: action.node,
            attempt: action.attempt,
            text: action.text,
          });
          if (taken) {
            given.set(action.key, (given.get(action.key) ?? 0) + 1);
            changed = true;
            deps.log(`run ${runId}: the agent is given step ${action.node}#${action.attempt}`);
          }
        } else if (!live && ENDED.includes(summary.state?.status ?? "")) {
          done.add(runId);
          overSince.delete(runId);
          if (forget(runId)) changed = true;
        }
        troubles.delete(runId);
      } catch (error) {
        const why = messageOf(error);
        if (troubles.get(runId) !== why) deps.log(`run ${runId} cannot be driven now: ${why}`);
        troubles.set(runId, why);
      }
    }
    if (changed) await save();
  };

  return { drive };
}
