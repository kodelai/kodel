/**
 * Where a node keeps its automations and their starts (`docs/automations.md`), under `<base>/automations/`. The folder
 * is outside everything an agent's sandbox opens: an agent can neither write itself an automation nor change what a
 * start says.
 *
 * - `<id>/automation.json`, `<id>/state.json`: the definition and the cursors of its triggers;
 * - `<id>/starts/<start>/`: one start (`start.json`, `end.json`, `created.jsonl`, `artifacts.jsonl`, `artifacts/`).
 *
 * The node alone writes the first two and `start.json`; `end.json` is made once by whoever ends the start first, the
 * session's own server (`automation_finish`) or the node; the rest is written by the session's server.
 */
import { randomBytes } from "node:crypto";
import {
  appendFile,
  link,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  AUTOMATION_ID,
  type Automation,
  type AutomationCreated,
  type AutomationCursor,
  type AutomationStart,
  createdCodec,
  cursorCodec,
  decodeAutomation,
  encodeAutomation,
  START_ID,
  START_VERSION,
  type StartEnd,
  startCodec,
  startEndCodec,
} from "@kodel-ai/pipeline-core/automations";

const code = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;
const missing = (e: unknown): boolean => code(e) === "ENOENT";

export const automationsDir = (base: string): string => join(base, "automations");

const checked = (id: string, pattern: RegExp, what: string): string => {
  if (!pattern.test(id)) throw new Error(`not the id of ${what}`);
  return id;
};
export const automationDir = (base: string, id: string): string =>
  join(automationsDir(base), checked(id, AUTOMATION_ID, "an automation"));
export const startDir = (base: string, id: string, start: string): string =>
  join(automationDir(base, id), "starts", checked(start, START_ID, "a start"));

const suffix = (): string => `${process.pid}-${randomBytes(6).toString("hex")}`;

async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${suffix()}`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, file);
}

async function readJson(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if (missing(e)) return undefined;
    throw e;
  }
}

/** `<a-…>` for a new automation. */
export const newAutomationId = (): string => {
  const chars = "0123456789abcdefghijklmnopqrstuvwxyz";
  return `a-${[...randomBytes(8)].map((b) => chars[b % 36]).join("")}`;
};

export interface StoredAutomations {
  automations: Automation[];
  /** The folders whose definition cannot be read, and why: named to the person, never started. */
  problems: { id: string; why: string }[];
}

/** Every automation the node keeps, the deleted ones too. */
export async function readAutomations(base: string): Promise<StoredAutomations> {
  let names: string[];
  try {
    names = await readdir(automationsDir(base));
  } catch (e) {
    if (missing(e)) return { automations: [], problems: [] };
    throw e;
  }
  const out: StoredAutomations = { automations: [], problems: [] };
  for (const id of names.filter((name) => AUTOMATION_ID.test(name)).sort()) {
    try {
      const raw = await readJson(join(automationDir(base, id), "automation.json"));
      if (raw === undefined) continue;
      const read = decodeAutomation(raw);
      if (!read.ok) out.problems.push({ id, why: read.why });
      else if (read.automation.id !== id) out.problems.push({ id, why: "it names another id" });
      else out.automations.push(read.automation);
    } catch (e) {
      out.problems.push({ id, why: e instanceof Error ? e.message : String(e) });
    }
  }
  return out;
}

export async function writeAutomation(base: string, automation: Automation): Promise<void> {
  await writeAtomic(
    join(automationDir(base, automation.id), "automation.json"),
    encodeAutomation(automation),
  );
}

/** The cursors of its triggers; `undefined` when there are none yet or the file cannot be read. */
export async function readCursor(base: string, id: string): Promise<AutomationCursor | undefined> {
  const raw = await readJson(join(automationDir(base, id), "state.json")).catch(() => undefined);
  if (raw === undefined) return undefined;
  const read = cursorCodec.decode(raw);
  return read.ok ? read.value : undefined;
}

export async function writeCursor(
  base: string,
  id: string,
  until: Record<string, number>,
): Promise<void> {
  await writeAtomic(
    join(automationDir(base, id), "state.json"),
    `${cursorCodec.encode({ v: START_VERSION, until })}\n`,
  );
}

/**
 * Keep a new start: `false` when one of that id is there. Its folder appears whole, with its record inside, so a node
 * killed at any moment leaves either no start or one it can read.
 */
export async function createStart(base: string, start: AutomationStart): Promise<boolean> {
  const dir = startDir(base, start.automation, start.id);
  const tmp = join(dirname(dir), `.new-${suffix()}`);
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  try {
    await writeFile(join(tmp, "start.json"), `${startCodec.encode(start)}\n`, { mode: 0o600 });
    await rename(tmp, dir);
    return true;
  } catch (e) {
    await rm(tmp, { recursive: true, force: true });
    if (code(e) === "ENOTEMPTY" || code(e) === "EEXIST") return false;
    throw e;
  }
}

export async function writeStart(base: string, start: AutomationStart): Promise<void> {
  await writeAtomic(
    join(startDir(base, start.automation, start.id), "start.json"),
    `${startCodec.encode(start)}\n`,
  );
}

export async function readStart(
  base: string,
  automation: string,
  start: string,
): Promise<AutomationStart | undefined> {
  if (!AUTOMATION_ID.test(automation) || !START_ID.test(start)) return undefined;
  const raw = await readJson(join(startDir(base, automation, start), "start.json"));
  if (raw === undefined) return undefined;
  const read = startCodec.decode(raw);
  if (!read.ok) throw new Error(read.why);
  if (read.value.id !== start || read.value.automation !== automation) {
    throw new Error("the record names another start");
  }
  return read.value;
}

/** Every start of an automation that can be read, oldest first. */
export async function readStarts(base: string, automation: string): Promise<AutomationStart[]> {
  let names: string[];
  try {
    names = await readdir(join(automationDir(base, automation), "starts"));
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  const out: AutomationStart[] = [];
  for (const id of names.filter((name) => START_ID.test(name))) {
    const start = await readStart(base, automation, id).catch(() => undefined);
    if (start !== undefined) out.push(start);
  }
  return out.sort((a, b) => a.asked_at - b.asked_at || (a.id < b.id ? -1 : 1));
}

/** End a start: the first one to do it is kept. `false`: it had an end already. */
export async function claimEnd(
  base: string,
  automation: string,
  start: string,
  end: StartEnd,
): Promise<boolean> {
  const dir = startDir(base, automation, start);
  const tmp = join(dir, `.end-${suffix()}`);
  await writeFile(tmp, `${startEndCodec.encode(end)}\n`, { mode: 0o600 });
  try {
    await link(tmp, join(dir, "end.json"));
    return true;
  } catch (e) {
    if (code(e) === "EEXIST") return false;
    throw e;
  } finally {
    await rm(tmp, { force: true });
  }
}

export async function readEnd(
  base: string,
  automation: string,
  start: string,
): Promise<StartEnd | undefined> {
  const raw = await readJson(join(startDir(base, automation, start), "end.json"));
  if (raw === undefined) return undefined;
  const read = startEndCodec.decode(raw);
  if (!read.ok) throw new Error(read.why);
  return read.value;
}

/** Lines of a file only appended to; a line that cannot be read (cut off by a crash) is left out. */
export async function readLines<T>(
  file: string,
  decode: (raw: unknown) => { ok: true; value: T } | { ok: false; value?: undefined },
): Promise<T[]> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  const out: T[] = [];
  for (const line of text.split("\n")) {
    if (line === "") continue;
    try {
      const read = decode(JSON.parse(line));
      if (read.ok) out.push(read.value);
    } catch {
      // cut off
    }
  }
  return out;
}

export async function appendCreated(
  base: string,
  automation: string,
  start: string,
  created: AutomationCreated,
): Promise<void> {
  await appendFile(
    join(startDir(base, automation, start), "created.jsonl"),
    `${createdCodec.encode(created)}\n`,
    { mode: 0o600 },
  );
}

export const readCreated = (
  base: string,
  automation: string,
  start: string,
): Promise<AutomationCreated[]> =>
  readLines(join(startDir(base, automation, start), "created.jsonl"), createdCodec.decode);
