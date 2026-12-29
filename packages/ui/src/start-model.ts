/**
 * The starts of a page that are in hand, by project and task: from the click until the node answered and its sheet,
 * if it asked one, is closed. Shared by every Start of a task (its card's menu, its key, its panel): the node's check
 * may take seconds, and a second click in that gap must not start a second run or open a second sheet.
 */
export interface StartGate {
  /** Takes the start of `id`; false when one is already in hand. */
  begin(id: string): boolean;
  end(id: string): void;
  has(id: string): boolean;
  /** The start of `id` waits for the person's answer (its sheet is open), or no longer does: it is not starting yet. */
  ask(id: string, open: boolean): void;
  asks(id: string): boolean;
  /** Hears every change; returns the function that stops it. */
  listen(heard: () => void): () => void;
}

export function startGate(): StartGate {
  const inHand = new Set<string>();
  const asking = new Set<string>();
  const heard = new Set<() => void>();
  const changed = () => {
    for (const h of [...heard]) h();
  };
  return {
    begin(id) {
      if (inHand.has(id)) return false;
      inHand.add(id);
      changed();
      return true;
    },
    end(id) {
      asking.delete(id);
      if (inHand.delete(id)) changed();
    },
    ask(id, open) {
      if (!inHand.has(id) || asking.has(id) === open) return;
      if (open) asking.add(id);
      else asking.delete(id);
      changed();
    },
    asks: (id) => asking.has(id),
    has: (id) => inHand.has(id),
    listen(h) {
      heard.add(h);
      return () => heard.delete(h);
    },
  };
}

/** The page's one gate. */
export const startsInHand = startGate();

export const startId = (taskKey: string, project: string | undefined): string =>
  `${project ?? ""}\u0000${taskKey}`;
