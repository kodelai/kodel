/**
 * The serve cycle's reads of the tracker at a pace of their own. The cycle comes every 5 s for its runs and agents;
 * a tracker behind a network (a plugin: GitHub, ORION) was read as often, with no window open and the Queue paused.
 * Here the lists and the priorities of one read are kept for `SERVE_TASKS_FRESH_MS` and read again after that, or at
 * once when the node is told its tasks changed (`drop`). The local tracker alone is read every cycle as before: its
 * files cost nothing, and a person's `kodel task approve` at the terminal is seen at the next cycle.
 *
 * A stale list starts nothing a fresh one would not: a start reads its task again under the start lock
 * (`tasks.get`, never kept here) and checks it once more.
 */
import type { PriorityLadder, ServeTasksPort } from "./daemon";

/** How long one read of a remote tracker serves the cycles. */
export const SERVE_TASKS_FRESH_MS = 30_000;

type Page = Awaited<ReturnType<ServeTasksPort["list"]>>;

export interface PacedServeTasks {
  tasks: ServeTasksPort;
  /** Forget what was read: the next cycle reads the tracker. */
  drop(): void;
}

export function pacedServeTasks(
  port: ServeTasksPort,
  options: { now: () => number; remote: () => boolean; freshMs?: number },
): PacedServeTasks {
  const fresh = options.freshMs ?? SERVE_TASKS_FRESH_MS;
  // The pages and the ladder of one read expire together, so a cursor is never followed into a later read.
  let since: number | undefined;
  let pages = new Map<string, Promise<Page>>();
  let ladder: Promise<PriorityLadder> | undefined;
  const drop = () => {
    since = undefined;
    pages = new Map();
    ladder = undefined;
  };
  // A read expires only when it begins again (a first page): the next pages and the ladder are of the same read.
  const current = (begins: boolean) => {
    const at = options.now();
    if (since === undefined || (begins && at - since >= fresh)) {
      drop();
      since = at;
    }
  };
  /** A failed read is forgotten at once: the next cycle asks again. */
  const kept = <T>(read: Promise<T>, forget: (read: Promise<T>) => void): Promise<T> => {
    read.catch(() => forget(read));
    return read;
  };
  const tasks: ServeTasksPort = {
    get capabilities() {
      return port.capabilities;
    },
    ...(port.capabilitiesOf === undefined
      ? {}
      : { capabilitiesOf: (source: string) => port.capabilitiesOf?.(source) }),
    ...(port.autostart === undefined ? {} : { autostart: () => port.autostart?.() ?? {} }),
    ...(port.defaultSource === undefined ? {} : { defaultSource: port.defaultSource }),
    list(filter) {
      if (!options.remote()) return port.list(filter);
      current(filter.cursor === undefined);
      const key = JSON.stringify(filter);
      const known = pages.get(key);
      if (known !== undefined) return known;
      const own = pages;
      const read = kept(port.list(filter), (r) => {
        if (own.get(key) === r) own.delete(key);
      });
      pages.set(key, read);
      return read;
    },
    priorities() {
      if (!options.remote()) return port.priorities();
      current(false);
      if (ladder !== undefined) return ladder;
      const read = kept(port.priorities(), (r) => {
        if (ladder === r) ladder = undefined;
      });
      ladder = read;
      return read;
    },
    get: (key) => port.get(key),
    async comment(key, text) {
      try {
        await port.comment(key, text);
      } finally {
        drop();
      }
    },
  };
  return { tasks, drop };
}
