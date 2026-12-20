/**
 * The `serve.start` rules of a project of the node (`docs/serve.md`, "The `serve` block"), read and written for the
 * window's settings (`POST /v1/projects/{id}/settings`, a person's call). Only that list changes: the rest of the
 * config, its comments included, stays as the person wrote it, and the result is checked by the one parser of the
 * config before it is written, through a temporary file and a rename.
 */
import { createHash } from "node:crypto";
import { lstat, open, readFile, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";
import { isMap, isSeq, parseDocument } from "yaml";
import { CONFIG_FILE, parseConfigText } from "./config";

export interface ServeStartRule {
  pipeline: string;
  engine?: string;
  match?: {
    source?: string[];
    status?: string[];
    priority?: string[];
    parent?: string;
    approval?: "required" | "any";
  };
}

/**
 * What a save of the window names as the rules it read (`base` of `POST /v1/projects/{id}/serve-start`): a save made
 * from rules that changed since, in another window or by hand, is refused instead of writing over them.
 */
export const serveStartHash = (rules: readonly ServeStartRule[] | undefined): string =>
  createHash("sha256")
    .update(JSON.stringify(rules ?? null))
    .digest("hex");

const invalid = (message: string) => new KodelError("CONFIG_INVALID", message);

async function textOf(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/**
 * The rules of the config in `folder`, in their order; `undefined` when it writes none (no file, no `start` key),
 * which is not `[]` (`docs/serve.md`: a written empty list starts nothing).
 */
export async function readServeStart(folder: string): Promise<ServeStartRule[] | undefined> {
  const file = join(folder, CONFIG_FILE);
  const text = await textOf(file);
  if (text === undefined) return undefined;
  return rulesOf(text, file);
}

/** The rules as the person wrote them (no default filled in), once the parser of the config has taken the text. */
function rulesOf(text: string, file: string): ServeStartRule[] | undefined {
  parseConfigText(text, file);
  const raw = (parseDocument(text).toJS() as { serve?: { start?: unknown } } | null)?.serve?.start;
  return Array.isArray(raw) ? (raw as ServeStartRule[]).map(ruleOf) : undefined;
}

/** A rule as the parser read it, with only the keys the person wrote. */
function ruleOf(rule: ServeStartRule): ServeStartRule {
  return {
    pipeline: rule.pipeline,
    ...(rule.engine === undefined ? {} : { engine: rule.engine }),
    ...(rule.match === undefined ? {} : { match: rule.match }),
  };
}

/**
 * The text the config in `folder` would have with these rules, checked by the parser of the config, and the rules as
 * read back from it: `[]` is written as it is (start nothing), `null` takes the key away (no rule: `docs/serve.md`,
 * "No `start` at all"). Writes nothing; throws `CONFIG_INVALID` for rules the config does not take.
 */
export async function serveStartText(
  folder: string,
  rules: ServeStartRule[] | null,
): Promise<{ text: string; rules: ServeStartRule[] | undefined }> {
  const file = join(folder, CONFIG_FILE);
  const text = (await textOf(file)) ?? "version: 1\n";
  const doc = parseDocument(text);
  if (doc.errors.length > 0) throw invalid(`${file}: not valid YAML`);
  const serve = doc.get("serve", true);
  if (serve !== undefined && serve !== null && !isMap(serve)) {
    throw invalid(`${file}: serve is not a mapping`);
  }
  // No rule to take away: the file stays as it is (an empty file is not rewritten as `{}`).
  if (rules === null && !(isMap(serve) && serve.has("start"))) {
    return { text, rules: rulesOf(text, file) };
  }
  if (rules === null) {
    if (isMap(serve)) {
      serve.delete("start");
      if (serve.items.length === 0) doc.delete("serve");
    }
  } else {
    const list = doc.createNode(rules);
    if (isSeq(list)) {
      // A match reads best on one line, as the docs write it.
      for (const item of list.items) {
        if (!isMap(item)) continue;
        const match = item.get("match", true);
        if (isMap(match)) match.flow = true;
      }
    }
    doc.setIn(["serve", "start"], list);
  }
  const written = doc.toString({ lineWidth: 0, flowCollectionPadding: true });
  // A file written with CRLF keeps its line ends.
  const next = text.includes("\r\n") ? written.replace(/\r?\n/g, "\r\n") : written;
  // The one parser of the config decides: a rule it refuses is not written.
  return { text: next, rules: rulesOf(next, file) };
}

/** Replace the rules of the config in `folder` (see `serveStartText`). Returns them as read back. */
export async function writeServeStart(
  folder: string,
  rules: ServeStartRule[] | null,
): Promise<ServeStartRule[] | undefined> {
  const file = join(folder, CONFIG_FILE);
  const { text: next, rules: read } = await serveStartText(folder, rules);
  const info = await lstat(folder);
  if (info.isSymbolicLink() || !info.isDirectory())
    throw invalid(`${folder} is not a folder of its own`);
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(next);
  } finally {
    await handle.close();
  }
  try {
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true });
    throw error;
  }
  return read;
}
