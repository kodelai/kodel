/**
 * The Queue of a project as the node's API serves it (TASK-NBWQ): what the window and a manager read and change. The
 * record and the settings are the files the daemon reads at every cycle; a change wakes the node so the board moves
 * at once. Every change goes through here, so the window, the terminal and a manager change it the same way.
 */
import { createHash } from "node:crypto";
import { relative } from "node:path";
import {
  projectHome,
  readAutostartSettings,
  readDispatcherSettings,
  readDispatchLedger,
  readQueue,
  setAutostartSettings,
  setDispatcherSettings,
  updateQueue,
} from "@kodel-ai/local";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  type AutostartSettings,
  applyQueueOp,
  DEFAULT_AUTOSTART_SETTINGS,
  DEFAULT_DISPATCH_PROMPT,
  DEFAULT_DISPATCHER_SETTINGS,
  type DispatcherSettings,
  type DispatcherSettingsPatch,
  encodeQueueRecord,
  type QueueOp,
  type QueueRecord,
  setHoldNew,
} from "@kodel-ai/pipeline-core/queue";
import type { NodeAutostartView } from "./daemon";

export interface QueueProject {
  id: string;
  root: string;
  autostart?: NodeAutostartView;
  /** Whether a task exists in the project and is open; `undefined` when it cannot be told now. */
  isOpen(key: string): Promise<boolean | undefined>;
}

export interface QueueServiceDeps {
  base: string;
  env: Record<string, string | undefined>;
  projects(): QueueProject[];
  /** Asks the node for a cycle of the project now. */
  wake(id: string): void;
}

export interface QueueAnswer {
  record: QueueRecord;
  autostart: AutostartSettings & { readable: boolean };
  /** The Dispatcher's settings; `readable: false` when they cannot be read (then it is off, with an error). */
  dispatcher: DispatcherSettings & { readable: boolean };
  /** The Dispatcher's state: its last error, failures in a row, whether it waits for a person. */
  state: { last_error?: string; failures: number; stopped: boolean; next_try?: number };
  /** The Dispatcher's calls of the last 24 hours and what they cost. */
  calls: { day: number; cost_usd: number };
  /** kodel's default rules of the order, for the form. */
  default_prompt: string;
  members: NonNullable<NodeAutostartView["members"]>;
  why_not: Record<string, string>;
  places: Record<string, number>;
  /** The hash of the record: a change that names it is refused when the record changed since. */
  version: string;
}

export type QueueChange =
  | { op: QueueOp; keys: string[]; expect?: string }
  | { autostart: { enabled?: boolean; size?: number; min?: number } }
  | { dispatcher: DispatcherSettingsPatch }
  | { hold_new: boolean }
  | { retry: true }
  | { pass_limit: true };

export interface QueueService {
  view(id: string): Promise<QueueAnswer>;
  change(
    id: string,
    change: QueueChange,
    actor: { by: "person" | "manager"; who: string },
  ): Promise<QueueAnswer>;
}

export class NoSuchQueueProject extends Error {}

/** A change whose `expect` no longer names the record. */
export class QueueChanged extends Error {}

const versionOf = (record: QueueRecord): string =>
  createHash("sha256").update(encodeQueueRecord(record)).digest("hex").slice(0, 16);

export function createQueueService(deps: QueueServiceDeps): QueueService {
  const projectOf = (id: string): QueueProject => {
    const found = deps.projects().find((p) => p.id === id);
    if (found === undefined) throw new NoSuchQueueProject(id);
    return found;
  };
  const folderOf = async (project: QueueProject): Promise<string> =>
    relative(deps.base, (await projectHome(project.root, deps.env)).folder)
      .split("\\")
      .join("/");

  const answer = async (project: QueueProject, record?: QueueRecord): Promise<QueueAnswer> => {
    const folder = await folderOf(project);
    const read = record ?? (await readQueue(deps.base, folder));
    const settings = await readAutostartSettings(deps.base, folder)
      .then((s) => ({ ...s, readable: true }))
      .catch(() => ({ ...DEFAULT_AUTOSTART_SETTINGS, enabled: false, readable: false }));
    const view = project.autostart;
    const dispatcher = await readDispatcherSettings(deps.base, folder)
      .then((s) => ({ ...s, readable: true }))
      .catch(() => ({ ...DEFAULT_DISPATCHER_SETTINGS, enabled: false, readable: false }));
    const day = await readDispatchLedger(
      deps.base,
      folder,
      new Date(Date.now() - 24 * 60 * 60_000).toISOString(),
    ).catch(() => []);
    return {
      record: read,
      autostart: settings,
      dispatcher,
      state: read.state ?? { failures: 0, stopped: false },
      calls: { day: day.length, cost_usd: day.reduce((sum, l) => sum + (l.cost_usd ?? 0), 0) },
      default_prompt: DEFAULT_DISPATCH_PROMPT,
      members: view?.members ?? [],
      why_not: view?.why_not ?? {},
      places: view?.places ?? {},
      version: versionOf(read),
    };
  };

  return {
    async view(id) {
      return answer(projectOf(id));
    },
    async change(id, change, actor) {
      const project = projectOf(id);
      const folder = await folderOf(project);
      if ("autostart" in change) {
        await setAutostartSettings(deps.base, folder, change.autostart, `${actor.by}:${actor.who}`);
        deps.wake(id);
        return answer(project);
      }
      if ("dispatcher" in change) {
        await setDispatcherSettings(
          deps.base,
          folder,
          change.dispatcher,
          `${actor.by}:${actor.who}`,
        );
        // A person's change lifts the stop after failures; a manager's does not (TASK-NBWQ, 3.10).
        if (actor.by === "person") {
          await updateQueue(deps.base, folder, (r) => ({
            ...r,
            state: { failures: 0, stopped: false },
          }));
        }
        deps.wake(id);
        return answer(project);
      }
      if ("retry" in change) {
        if (actor.by !== "person") {
          throw new KodelError("INVALID_ARGUMENTS", "only a person lifts the dispatcher's stop");
        }
        const record = await updateQueue(deps.base, folder, (r) => ({
          ...r,
          state: { failures: 0, stopped: false },
        }));
        deps.wake(id);
        return answer(project, record);
      }
      if ("pass_limit" in change) {
        // The person's own word, never an agent's: the limit an agent met until now holds no start (TASK-NBWQ).
        if (actor.by !== "person") {
          throw new KodelError("INVALID_ARGUMENTS", "only a person starts past an engine's limit");
        }
        const at = Date.now();
        const record = await updateQueue(deps.base, folder, (r) => ({
          ...r,
          limits_passed_at: at,
        }));
        deps.wake(id);
        return answer(project, record);
      }
      if ("hold_new" in change) {
        const record = await updateQueue(deps.base, folder, (r) => setHoldNew(r, change.hold_new));
        deps.wake(id);
        return answer(project, record);
      }
      const keys = [...new Set(change.keys)];
      if (keys.length === 0 || keys.length > 100) {
        throw new KodelError("INVALID_ARGUMENTS", "name 1 to 100 tasks");
      }
      // A task put in the Queue must be the project's and open; holding or releasing one asks nothing more.
      if (change.op === "add" || change.op === "pin_next") {
        for (const key of keys) {
          const open = await project.isOpen(key);
          if (open === false) {
            throw new KodelError("INVALID_ARGUMENTS", `${key} is not an open task of this project`);
          }
          if (open === undefined) {
            throw new KodelError(
              "STATE_LOCKED",
              "the project's tasks cannot be read now; try again",
            );
          }
        }
      }
      const at = Date.now();
      const record = await updateQueue(deps.base, folder, (r) => {
        if (change.expect !== undefined && change.expect !== versionOf(r)) {
          throw new QueueChanged("the queue changed; look again");
        }
        return applyQueueOp(r, change.op, keys, { by: actor.by, who: actor.who, at });
      });
      deps.wake(id);
      return answer(project, record);
    },
  };
}
