/**
 * Where the node keeps a project's Queue and the settings of its Autostart (TASK-NBWQ), outside the history base an
 * agent's sandbox opens:
 *
 * - `<base>/queue/<project>/queue.json`: the record, changed under a lock by the node, the window and `kodel queue`.
 * - `<base>/trust/<project>/autostart/settings.json`: the person's settings, in a folder of its own so the daemon's
 *   `trustStamp` (the `.json` files at the top of the trust folder) does not rebuild the project on a change.
 *
 * `project` is the project's folder relative to the base (`projects/<id>`, `checkouts/<key>`), as for the analyzer.
 */
import { appendFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  type AutostartSettings,
  type AutostartSettingsPatch,
  applyAutostartSettingsPatch,
  applyDispatcherSettingsPatch,
  DEFAULT_AUTOSTART_SETTINGS,
  DEFAULT_DISPATCHER_SETTINGS,
  type DispatcherSettings,
  type DispatcherSettingsPatch,
  decodeAutostartSettings,
  decodeDispatcherSettings,
  decodeQueueRecord,
  emptyQueueRecord,
  encodeAutostartSettings,
  encodeDispatcherSettings,
  encodeQueueRecord,
  holdTurnedDown,
  type QueueRecord,
} from "@kodel-ai/pipeline-core/queue";
import { withDirLock } from "../dir-lock";

export const queueDir = (base: string, project: string): string =>
  join(base, "queue", ...project.split("/"));

export const queueFile = (base: string, project: string): string =>
  join(queueDir(base, project), "queue.json");

export const autostartSettingsFile = (base: string, project: string): string =>
  join(base, "trust", ...project.split("/"), "autostart", "settings.json");

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";

async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, file);
}

/** The project's Queue; an empty one when it has none. Throws `CONFIG_INVALID` when it cannot be read. */
export async function readQueue(base: string, project: string): Promise<QueueRecord> {
  let text: string;
  try {
    text = await readFile(queueFile(base, project), "utf8");
  } catch (e) {
    if (missing(e)) return emptyQueueRecord();
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("CONFIG_INVALID", "the queue is not JSON");
  }
  const read = decodeQueueRecord(raw);
  if (!read.ok) throw new KodelError("CONFIG_INVALID", read.why);
  return read.record;
}

/** Changes the Queue under its lock: `change` gets the record on disk now; nothing is written when it is the same. */
export async function updateQueue(
  base: string,
  project: string,
  change: (record: QueueRecord) => QueueRecord,
): Promise<QueueRecord> {
  const lock = join(queueDir(base, project), ".lock");
  await mkdir(queueDir(base, project), { recursive: true, mode: 0o700 });
  return withDirLock(
    lock,
    async () => {
      const before = await readQueue(base, project);
      const after = change(before);
      const text = encodeQueueRecord(after);
      if (text !== encodeQueueRecord(before)) await writeAtomic(queueFile(base, project), text);
      return after;
    },
    { staleMs: 15_000, waitMs: 10_000 },
  );
}

/**
 * The settings of the project's Autostart; kodel's defaults (on, size 10, min 5) when it has none, as a project added
 * by an older kodel has. Settings that cannot be read throw: the caller treats Autostart as off then (fail closed).
 */
export async function readAutostartSettings(
  base: string,
  project: string,
): Promise<AutostartSettings> {
  let text: string;
  try {
    text = await readFile(autostartSettingsFile(base, project), "utf8");
  } catch (e) {
    if (missing(e)) return { ...DEFAULT_AUTOSTART_SETTINGS };
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("CONFIG_INVALID", "the Autostart settings are not JSON");
  }
  const read = decodeAutostartSettings(raw);
  if (!read.ok) throw new KodelError("CONFIG_INVALID", `the Autostart settings: ${read.why}`);
  return read.settings;
}

/**
 * A project just added to the node starts with its Autostart off: no task takes tokens before the person said so
 * (G-08). The file names nobody (`changed_by`), which is how the window knows to offer it. A file there is stays.
 */
export async function startAutostartOff(base: string, project: string): Promise<void> {
  const file = autostartSettingsFile(base, project);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(
    file,
    encodeAutostartSettings({ ...DEFAULT_AUTOSTART_SETTINGS, enabled: false }),
    {
      flag: "wx",
      mode: 0o600,
    },
  ).catch((e: NodeJS.ErrnoException) => {
    if (e.code !== "EEXIST") throw e;
  });
}

/** A person's (or a manager's) change of the settings, merged into the file under its lock. */
export async function setAutostartSettings(
  base: string,
  project: string,
  patch: AutostartSettingsPatch,
  who: string,
  at: Date = new Date(),
): Promise<AutostartSettings> {
  const file = autostartSettingsFile(base, project);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  return withDirLock(
    `${file}.lock`,
    async () => {
      const current = await readAutostartSettings(base, project);
      const next = applyAutostartSettingsPatch(current, patch, { at: at.toISOString(), who });
      if (!next.ok)
        throw new KodelError("INVALID_ARGUMENTS", `the Autostart settings: ${next.why}`);
      await writeAtomic(file, encodeAutostartSettings(next.settings));
      return next.settings;
    },
    { staleMs: 15_000, waitMs: 10_000 },
  );
}

/** The daemon's port of the Queue of one project. */
export function fileQueuePort(base: string, project: () => Promise<string>) {
  return {
    async read(): Promise<
      | {
          ok: true;
          record: QueueRecord;
          settings: AutostartSettings;
          dispatcher: DispatcherSettings | { unreadable: string };
        }
      | { ok: false; reason: string }
    > {
      try {
        const folder = await project();
        const dispatcher = await readDispatcherSettings(base, folder).catch(
          (error: unknown): { unreadable: string } => ({
            unreadable: error instanceof Error ? error.message : String(error),
          }),
        );
        const [record, settings] = await Promise.all([
          readQueue(base, folder),
          readAutostartSettings(base, folder).catch((error: unknown) => {
            // Settings that cannot be read: Autostart is off, the Queue still starts what is in it.
            return {
              ...DEFAULT_AUTOSTART_SETTINGS,
              enabled: false,
              changed_by: `unreadable: ${error instanceof Error ? error.message : String(error)}`,
            };
          }),
        ]);
        return { ok: true, record, settings, dispatcher };
      } catch (error) {
        return { ok: false, reason: error instanceof Error ? error.message : String(error) };
      }
    },
    async update(change: (record: QueueRecord) => QueueRecord): Promise<QueueRecord> {
      return updateQueue(base, await project(), change);
    },
  };
}

export const dispatcherSettingsFile = (base: string, project: string): string =>
  join(base, "trust", ...project.split("/"), "dispatcher", "settings.json");

export const dispatcherLedgerFile = (base: string, project: string): string =>
  join(queueDir(base, project), "ledger.jsonl");

/** The Dispatcher's settings; kodel's defaults (on, claude sonnet low, n 20) when it has none. Throws when unreadable. */
export async function readDispatcherSettings(
  base: string,
  project: string,
): Promise<DispatcherSettings> {
  let text: string;
  try {
    text = await readFile(dispatcherSettingsFile(base, project), "utf8");
  } catch (e) {
    if (missing(e)) return { ...DEFAULT_DISPATCHER_SETTINGS };
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("CONFIG_INVALID", "the Dispatcher's settings are not JSON");
  }
  const read = decodeDispatcherSettings(raw);
  if (!read.ok) throw new KodelError("CONFIG_INVALID", `the Dispatcher's settings: ${read.why}`);
  return read.settings;
}

/** A change of the Dispatcher's settings, merged into the file under its lock. */
export async function setDispatcherSettings(
  base: string,
  project: string,
  patch: DispatcherSettingsPatch,
  who: string,
  at: Date = new Date(),
): Promise<DispatcherSettings> {
  const file = dispatcherSettingsFile(base, project);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  return withDirLock(
    `${file}.lock`,
    async () => {
      const current = await readDispatcherSettings(base, project);
      const next = applyDispatcherSettingsPatch(current, patch, { at: at.toISOString(), who });
      if (!next.ok)
        throw new KodelError("INVALID_ARGUMENTS", `the Dispatcher's settings: ${next.why}`);
      await writeAtomic(file, encodeDispatcherSettings(next.settings));
      return next.settings;
    },
    { staleMs: 15_000, waitMs: 10_000 },
  );
}

/** One line of the Dispatcher's ledger: a call, what it read and what it cost; only appended to. */
export interface DispatchLedgerLine {
  v: 1;
  at: string;
  outcome: "done" | "failed" | "stopped";
  engine: string;
  model?: string;
  effort?: string;
  prompt_hash: string;
  candidates: number;
  dropped?: number;
  problem?: string;
  cost_usd?: number;
  ms: number;
}

export async function appendDispatchLedger(
  base: string,
  project: string,
  line: DispatchLedgerLine,
): Promise<void> {
  const file = dispatcherLedgerFile(base, project);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

/** The ledger's lines since `since` (ISO); a line that does not read is skipped. */
export async function readDispatchLedger(
  base: string,
  project: string,
  since: string,
): Promise<DispatchLedgerLine[]> {
  let text: string;
  try {
    text = await readFile(dispatcherLedgerFile(base, project), "utf8");
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  const out: DispatchLedgerLine[] = [];
  for (const raw of text.split("\n")) {
    if (raw.trim() === "") continue;
    try {
      const line = JSON.parse(raw) as DispatchLedgerLine;
      if (line.v === 1 && typeof line.at === "string" && line.at >= since) out.push(line);
    } catch {
      // a torn line
    }
  }
  return out;
}

/** One change of the Dispatcher's rules by someone else than the person's window, kept redacted. */
export interface DispatcherHistoryLine {
  at: string;
  by: "manager";
  instruction: string;
  before: Record<string, string>;
  after: Record<string, string>;
}

/** Appends a change of the Dispatcher's rules to `trust/<project>/dispatcher/history.jsonl`. */
export async function appendDispatcherHistory(
  base: string,
  project: string,
  line: DispatcherHistoryLine,
): Promise<void> {
  const file = join(dirname(dispatcherSettingsFile(base, project)), "history.jsonl");
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, `${JSON.stringify(line)}\n`, { mode: 0o600 });
}

/**
 * Holds a task whose run's pull requests were all closed without a merge (F25 of the GitHub e2e), in the project's
 * Queue, under its lock; what a person or a manager said of the task stays (`holdTurnedDown`).
 */
export async function holdTurnedDownTask(
  port: { update(change: (record: QueueRecord) => QueueRecord): Promise<QueueRecord> },
  key: string,
  run: string,
  at: number = Date.now(),
): Promise<void> {
  await port.update((r) => holdTurnedDown(r, key, { run, at }));
}
