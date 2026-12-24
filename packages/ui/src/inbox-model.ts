/**
 * The Inbox screen, pure: the node's inbox (`GET /v1/inbox`, every project) as the rows the inbox card draws, what
 * waits for the person first by how long it waited, and the projects it names with how many each.
 */
import type { InboxView } from "@kodel-ai/node-client";
import type { InboxCardRow } from "@kodel-ai/pipeline-core/cards";
import type { ListRow } from "./cards-model";
import { isWaiting } from "./projects";

const str = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/**
 * One entry of the node's inbox as a row of the card: the entry keeps more than its type names (its `id`, `at`), and
 * a field that is not what the row takes is left out. Undefined for an entry that does not wait for the person (that
 * the node starts tasks on its own is a line of its state, not a thing to do).
 */
export function inboxRowOf(entry: InboxView): ListRow<InboxCardRow> | undefined {
  if (!isWaiting(entry)) return undefined;
  const more = entry as InboxView & Record<string, unknown>;
  const row: InboxCardRow = { kind: entry.kind };
  const id = str(more.id);
  const runId = str(entry.run_id);
  const task = str(entry.task) ?? str(entry.key);
  const title = str(entry.title);
  const node = str(entry.node_slug);
  const attempt = num(entry.attempt);
  const why = str(entry.why);
  const at = str(more.at);
  const quiet = num(more.quiet_s);
  if (id !== undefined) row.id = id;
  if (runId !== undefined) row.run_id = runId;
  if (task !== undefined) row.task_key = task;
  if (title !== undefined) row.title = title;
  if (node !== undefined) row.node_slug = node;
  if (attempt !== undefined) row.attempt = attempt;
  if (why !== undefined) row.why = why;
  if (at !== undefined && !Number.isNaN(Date.parse(at))) row.at = at;
  if (quiet !== undefined && quiet >= 0) row.quiet_s = quiet;
  const key = id ?? [entry.project, entry.kind, runId ?? task ?? title ?? "", node ?? ""].join(" ");
  return { key, project: entry.project, row };
}

/** What waits, the one that waited longest first; an entry with no time after the ones with one. */
export function inboxRowsOf(entries: readonly InboxView[]): ListRow<InboxCardRow>[] {
  const rows = entries.flatMap((e) => {
    const r = inboxRowOf(e);
    return r === undefined ? [] : [r];
  });
  const time = (r: ListRow<InboxCardRow>) =>
    r.row.at === undefined ? Number.POSITIVE_INFINITY : Date.parse(r.row.at);
  return rows.sort((a, b) => time(a) - time(b));
}

/** The projects the rows name, with how many each, in the order of the node's projects. */
export function inboxProjectsOf(
  rows: readonly ListRow<InboxCardRow>[],
  order: readonly string[],
): { project: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const r of rows) counts.set(r.project, (counts.get(r.project) ?? 0) + 1);
  const rank = (p: string) => {
    const i = order.indexOf(p);
    return i < 0 ? order.length : i;
  };
  return [...counts.entries()]
    .sort((a, b) => rank(a[0]) - rank(b[0]) || a[0].localeCompare(b[0]))
    .map(([project, count]) => ({ project, count }));
}
