/**
 * The starts a person is being asked about ("Start TASK-1?" is open in a window), by project: while one is, the node
 * starts that task by itself no more than it would a held one (G-08). In the memory of the node: the window that asks
 * and the project's cycle are one process. A question left open or closed without a word holds for two minutes.
 */
import { realpathSync } from "node:fs";

export const START_ASK_MS = 2 * 60_000;

const asks = new Map<string, Map<string, number>>();

/** Both sides name the checkout; one of them may through a link. */
const placeOf = (root: string): string => {
  try {
    return realpathSync(root);
  } catch {
    return root;
  }
};

export function holdAsked(root: string, key: string, now: number = Date.now()): void {
  const place = placeOf(root);
  const of = asks.get(place) ?? new Map<string, number>();
  of.set(key, now + START_ASK_MS);
  asks.set(place, of);
}

export function releaseAsked(root: string, key: string): void {
  asks.get(placeOf(root))?.delete(key);
}

/** The keys asked about in the project now. */
export function askedStarts(root: string, now: number = Date.now()): string[] {
  const of = asks.get(placeOf(root));
  if (of === undefined) return [];
  for (const [key, until] of of) if (until <= now) of.delete(key);
  return [...of.keys()];
}
