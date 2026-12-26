/**
 * A re-run at a gate (TASK-S8RK, step 3): what a person asks to run again, as the CLI and the node's API take it, and
 * the words for what came of it. The engine decides what may run again and refuses the rest (D-16); this only reads
 * what the person named and the run as it is.
 */
import type { RerunProgress, RunState } from "@kodel-ai/pipeline-core";
import { plain } from "./plain";

/** What a person asks to run again: checks by id (`impl/command#1`), command steps by slug. */
export interface RerunAsk {
  /** The gate, when more than one waits. */
  node?: string;
  checks?: string[];
  steps?: string[];
}

export interface RerunItemAsk {
  node: string;
  check_id?: string;
}

/** The step a check id names: what stands before its last `/` (`impl/command#1` → `impl`). */
export function stepOfCheckId(id: string): string | undefined {
  const at = id.lastIndexOf("/");
  return at > 0 ? id.slice(0, at) : undefined;
}

/** The items a person named, in the order they named them; a word that names nothing is said back as it is. */
export function rerunItems(ask: RerunAsk): RerunItemAsk[] {
  const items: RerunItemAsk[] = [];
  for (const id of ask.checks ?? []) {
    const node = stepOfCheckId(id);
    if (node === undefined) {
      throw new RerunRefused(
        `"${plain(id)}" is not a check id; a check is named <step>/<kind>#<n>, as \`kodel gate\` lists it`,
      );
    }
    items.push({ node, check_id: id });
  }
  for (const node of ask.steps ?? []) items.push({ node });
  return items;
}

export class RerunRefused extends Error {}

/** The gate a re-run is for: the one named, or the only one that waits. */
export function rerunGate(state: RunState, node: string | undefined): string {
  const gates = state.active.filter((v) => v.phase === "human").map((v) => v.node);
  if (node !== undefined) {
    if (!gates.includes(node)) throw new RerunRefused(`the run does not wait at "${plain(node)}"`);
    return node;
  }
  const [only, ...more] = gates;
  if (only === undefined) throw new RerunRefused("the run does not wait at a gate");
  if (more.length > 0) {
    throw new RerunRefused(
      `more than one gate waits (${gates.map((g) => `"${plain(g)}"`).join(", ")}); name one with --node`,
    );
  }
  return only;
}

/** One item as a person names it: the check id, or the command step's slug. */
export function rerunItemName(item: { node: string; check_id?: string; index?: number }): string {
  if (item.check_id !== undefined) return item.check_id;
  return item.index === undefined ? item.node : `${item.node} check #${item.index + 1}`;
}

/** How a re-run came out, one line per item. */
export function rerunLines(progress: RerunProgress): string[] {
  return progress.items.map((item) => {
    const name = plain(rerunItemName(item));
    const took = item.durationMs === undefined ? "" : ` (${(item.durationMs / 1000).toFixed(1)} s)`;
    switch (item.status) {
      case "passed":
        return `  ${name}: passed${took}`;
      case "failed":
        return `  ${name}: failed${took}${item.reason === undefined ? "" : `: ${plain(item.reason)}`}`;
      case "running":
        return `  ${name}: running`;
      default:
        return `  ${name}: queued`;
    }
  });
}
