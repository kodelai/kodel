/**
 * Where the settings module keeps its records on the node's machine (TASK-9W9E):
 *
 *   <base>/settings/proposals/<id>.json   the proposals of managers, waiting or decided (kept a week, 50 at most)
 *   <base>/settings/history.jsonl         one line per change applied, only appended to
 *   <base>/settings/pending.json          a change being written; left behind only by a process that died in it
 *
 * A proposal's file is read as untrusted: its codec first, then every line against the catalog by the service.
 */
import { appendFile, mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  decodeSettingsProposal,
  encodeSettingsHistoryLine,
  encodeSettingsProposal,
  SETTINGS_PROPOSAL_ID,
  type SettingsHistoryLine,
  type SettingsProposal,
} from "@kodel-ai/pipeline-core/settings";
import { withFileLock } from "../file-lock";
import { writeAtomic } from "../pipeline-store";

/** The most proposals that wait at once; a new one past it is refused. */
export const MAX_WAITING_PROPOSALS = 20;
const KEEP_DECIDED_MS = 7 * 24 * 3_600_000;
const KEEP_DECIDED = 50;

const folder = (base: string) => join(base, "settings");
const proposalsDir = (base: string) => join(folder(base), "proposals");
export const historyFile = (base: string) => join(folder(base), "history.jsonl");
/** One mark per place a change is made in: the node, or a project, so a change of one never clears another's. */
const pendingFile = (base: string, key: string) =>
  join(folder(base), `pending-${encodeURIComponent(key)}.json`);

export async function readProposal(
  base: string,
  id: string,
): Promise<SettingsProposal | undefined> {
  if (!SETTINGS_PROPOSAL_ID.test(id)) return undefined;
  let text: string;
  try {
    text = await readFile(join(proposalsDir(base), `${id}.json`), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  const proposal = decodeSettingsProposal(JSON.parse(text));
  return proposal.id === id ? proposal : undefined;
}

/** Every proposal that can be read, newest first; one that cannot is passed over. */
export async function listProposals(base: string): Promise<SettingsProposal[]> {
  const names = await readdir(proposalsDir(base)).catch(() => [] as string[]);
  const found: SettingsProposal[] = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const proposal = await readProposal(base, name.slice(0, -".json".length)).catch(
      () => undefined,
    );
    if (proposal !== undefined) found.push(proposal);
  }
  return found.sort((a, b) => b.proposed_at - a.proposed_at);
}

export async function writeProposal(base: string, proposal: SettingsProposal): Promise<void> {
  const text = encodeSettingsProposal(proposal);
  await mkdir(proposalsDir(base), { recursive: true, mode: 0o700 });
  await writeAtomic(join(proposalsDir(base), `${proposal.id}.json`), text);
}

/** The lock all changes of the proposals are made under, so two of them never lose one. */
export async function withProposals<T>(base: string, work: () => Promise<T>): Promise<T> {
  await mkdir(proposalsDir(base), { recursive: true, mode: 0o700 });
  return withFileLock(proposalsDir(base), work);
}

/** Remove the decided proposals past their week, and the oldest past fifty. */
export async function pruneProposals(base: string, now: number): Promise<void> {
  const decided = (await listProposals(base)).filter((p) => p.decision !== undefined);
  for (const [i, p] of decided.entries()) {
    if (i >= KEEP_DECIDED || now - (p.decision?.at ?? 0) > KEEP_DECIDED_MS) {
      await rm(join(proposalsDir(base), `${p.id}.json`), { force: true });
    }
  }
}

/** Append one line to the history; the line is encoded (and checked for credentials) by the caller first. */
export async function appendHistory(base: string, line: SettingsHistoryLine): Promise<void> {
  const text = encodeSettingsHistoryLine(line);
  await mkdir(folder(base), { recursive: true, mode: 0o700 });
  await withFileLock(historyFile(base), () => appendFile(historyFile(base), text, { mode: 0o600 }));
}

export interface PendingChange {
  at: number;
  scope: string;
  project?: string;
  settings: string[];
}

/** Mark a change as being written; the mark stays only when the process dies in the middle. */
const keyOf = (pending: { scope: string; project?: string }) =>
  pending.scope === "project" && pending.project !== undefined
    ? `project-${pending.project}`
    : "node";

export async function markPending(base: string, pending: PendingChange): Promise<void> {
  await mkdir(folder(base), { recursive: true, mode: 0o700 });
  await writeAtomic(pendingFile(base, keyOf(pending)), `${JSON.stringify({ v: 1, ...pending })}\n`);
}

export async function clearPending(
  base: string,
  where: { scope: string; project?: string },
): Promise<void> {
  await rm(pendingFile(base, keyOf(where)), { force: true });
}

/** A change a process left half written, if one did. */
export async function readPending(
  base: string,
  where: { scope: string; project?: string },
): Promise<PendingChange | undefined> {
  try {
    const raw = JSON.parse(
      await readFile(pendingFile(base, keyOf(where)), "utf8"),
    ) as Partial<PendingChange>;
    if (typeof raw.at !== "number" || !Array.isArray(raw.settings)) return undefined;
    return {
      at: raw.at,
      scope: String(raw.scope ?? ""),
      ...(typeof raw.project === "string" ? { project: raw.project } : {}),
      settings: raw.settings.filter((s): s is string => typeof s === "string"),
    };
  } catch {
    return undefined;
  }
}
