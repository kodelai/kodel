/**
 * Where the analyzer of a project keeps what it knows (TASK-JVAR), all of it outside the history base
 * `<base>/projects/` that an agent's sandbox opens, so an agent of a run can neither change the analyzer's prompt or
 * engine nor forge an analysis:
 *
 * - `<base>/trust/<project>/analyzer/settings.json`: the person's settings. In a folder of its own, so the daemon's
 *   `trustStamp` (which reads only the `.json` files at the top of the project's trust folder) does not open the
 *   project again on every change of them.
 * - `<base>/analysis/<project>/tasks/<source>/<key>.json`: one record per task.
 * - `<base>/analysis/<project>/ledger.jsonl`: one line per call of the agent, only appended to.
 *
 * `project` is the project's folder relative to the base (`projects/<id>`, `checkouts/<key>`), as for the policies.
 * Every record is decoded again when read: a file that does not decode is treated as absent, never trusted.
 */
import { createHash } from "node:crypto";
import {
  appendFile,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import {
  type AnalysisRecord,
  type AnalyzedTask,
  type AnalyzerSettings,
  type AnalyzerSettingsPatch,
  applyAnalyzerSettingsPatch,
  DEFAULT_ANALYZER_SETTINGS,
  decodeAnalysisRecord,
  decodeAnalyzerSettings,
  decodeLedgerLine,
  encodeAnalysisRecord,
  encodeAnalyzerSettings,
  encodeLedgerLine,
  type LedgerLine,
  promptHashInput,
  taskHashInput,
} from "@kodel-ai/pipeline-core/analysis";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

/** The hash of what the agent reads of a task (title and body). */
export const analysisTaskHash = (task: AnalyzedTask): string => sha256(taskHashInput(task));

/** The hash of the person's prompt (or of kodel's default one), without kodel's frame. */
export const analysisPromptHash = (prompt: string | undefined): string =>
  sha256(promptHashInput(prompt));

export const analyzerSettingsFile = (base: string, project: string): string =>
  join(base, "trust", ...project.split("/"), "analyzer", "settings.json");

export const analysisDir = (base: string, project: string): string =>
  join(base, "analysis", ...project.split("/"));

/** A source or a key as one file name: nothing in it can climb out of its folder. */
const segment = (name: string): string =>
  encodeURIComponent(name).replace(/^\.+/, (dots) => "%2E".repeat(dots.length));

export const analysisRecordFile = (
  base: string,
  project: string,
  source: string,
  key: string,
): string => join(analysisDir(base, project), "tasks", segment(source), `${segment(key)}.json`);

export const analysisLedgerFile = (base: string, project: string): string =>
  join(analysisDir(base, project), "ledger.jsonl");

async function writeAtomic(file: string, text: string): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  await writeFile(tmp, text, { mode: 0o600 });
  await rename(tmp, file);
}

const missing = (e: unknown): boolean => (e as NodeJS.ErrnoException).code === "ENOENT";

/** The project's settings; kodel's defaults (off) when it has none. */
export async function readAnalyzerSettings(
  base: string,
  project: string,
): Promise<AnalyzerSettings> {
  let text: string;
  try {
    text = await readFile(analyzerSettingsFile(base, project), "utf8");
  } catch (e) {
    if (missing(e)) return { ...DEFAULT_ANALYZER_SETTINGS };
    throw e;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new KodelError("CONFIG_INVALID", "the analyzer's settings are not JSON");
  }
  const read = decodeAnalyzerSettings(raw);
  if (!read.ok) throw new KodelError("CONFIG_INVALID", `the analyzer's settings: ${read.why}`);
  return read.settings;
}

/** A person's change of the settings. Settings that cannot be used are refused and nothing is written. */
export async function setAnalyzerSettings(
  base: string,
  project: string,
  patch: AnalyzerSettingsPatch,
  by: string,
  now: Date,
): Promise<AnalyzerSettings> {
  // Settings that cannot be read are written over from the defaults: the person's change is how they are repaired.
  const was = await readAnalyzerSettings(base, project).catch(() => ({
    ...DEFAULT_ANALYZER_SETTINGS,
  }));
  const next = applyAnalyzerSettingsPatch(was, patch, { at: now.toISOString(), by });
  let text: string;
  try {
    text = encodeAnalyzerSettings(next);
  } catch (e) {
    throw new KodelError("INVALID_ARGUMENTS", (e as Error).message);
  }
  await writeAtomic(analyzerSettingsFile(base, project), text);
  return next;
}

/** The record of one task; nothing when there is none or it does not decode. */
export async function readAnalysisRecord(
  base: string,
  project: string,
  source: string,
  key: string,
): Promise<AnalysisRecord | undefined> {
  return readRecordFile(analysisRecordFile(base, project, source, key), source, key);
}

async function readRecordFile(
  file: string,
  source?: string,
  key?: string,
): Promise<AnalysisRecord | undefined> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
  const read = decodeAnalysisRecord(raw);
  if (!read.ok) return undefined;
  // A record under another task's name was not written by the node for that task.
  if (source !== undefined && read.record.source !== source) return undefined;
  if (key !== undefined && read.record.key !== key) return undefined;
  return read.record;
}

/** When the record of a task was last written and its size, as one stamp; nothing when there is none. */
export async function analysisRecordStamp(
  base: string,
  project: string,
  source: string,
  key: string,
): Promise<string | undefined> {
  try {
    const info = await stat(analysisRecordFile(base, project, source, key));
    return `${info.mtimeMs}:${info.size}`;
  } catch {
    return undefined;
  }
}

export async function writeAnalysisRecord(
  base: string,
  project: string,
  record: AnalysisRecord,
): Promise<void> {
  await writeAtomic(
    analysisRecordFile(base, project, record.source, record.key),
    encodeAnalysisRecord(record),
  );
}

export async function removeAnalysisRecord(
  base: string,
  project: string,
  source: string,
  key: string,
): Promise<void> {
  await rm(analysisRecordFile(base, project, source, key), { force: true });
}

/** Every record of the project that decodes, whatever task it is for. */
export async function listAnalysisRecords(
  base: string,
  project: string,
): Promise<AnalysisRecord[]> {
  const tasks = join(analysisDir(base, project), "tasks");
  let sources: string[];
  try {
    sources = await readdir(tasks);
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  const out: AnalysisRecord[] = [];
  for (const source of sources.sort()) {
    let names: string[];
    try {
      names = await readdir(join(tasks, source));
    } catch {
      continue;
    }
    for (const name of names.sort()) {
      if (!name.endsWith(".json")) continue;
      const record = await readRecordFile(join(tasks, source, name));
      if (record === undefined) continue;
      if (segment(record.source) !== source || `${segment(record.key)}.json` !== name) continue;
      out.push(record);
    }
  }
  return out;
}

export async function appendLedgerLine(
  base: string,
  project: string,
  line: LedgerLine,
): Promise<void> {
  const file = analysisLedgerFile(base, project);
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await appendFile(file, encodeLedgerLine(line), { mode: 0o600 });
  const size = await stat(file).then(
    (info) => info.size,
    () => 0,
  );
  if (size <= LEDGER_MAX_BYTES) return;
  // Past its size the ledger keeps only its last two days: what the cap, the rests and the cost are counted from.
  const since = new Date(Date.parse(line.at) - LEDGER_KEEP_MS).toISOString();
  const kept = await readLedger(base, project, since);
  await writeAtomic(file, kept.map((l) => encodeLedgerLine(l)).join(""));
}

export const LEDGER_MAX_BYTES = 1024 * 1024;
const LEDGER_KEEP_MS = 2 * 24 * 60 * 60_000;

/** The ledger's lines at or after `since` (ISO 8601), oldest first; lines this engine cannot read are skipped. */
export async function readLedger(
  base: string,
  project: string,
  since?: string,
): Promise<LedgerLine[]> {
  let text: string;
  try {
    text = await readFile(analysisLedgerFile(base, project), "utf8");
  } catch (e) {
    if (missing(e)) return [];
    throw e;
  }
  const out: LedgerLine[] = [];
  for (const row of text.split("\n")) {
    if (row.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(row);
    } catch {
      continue;
    }
    const line = decodeLedgerLine(raw);
    if (line === undefined) continue;
    if (since !== undefined && line.at < since) continue;
    out.push(line);
  }
  return out;
}
