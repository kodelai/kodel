/**
 * What a task's card offers for the Queue (TASK-NBWQ): its menu in its column, the keys over it and the change of the
 * Queue each action asks. No rendering: the window draws it (`queue-ui.tsx`).
 */
import type { QueueChangeInput } from "@kodel-ai/node-client";
import type { Card } from "./board-model";

/** What can be done to a task's card from the window: by its icons, its menu, a key or a drag. */
export type CardAct = "queue" | "next" | "end" | "backlog" | "hold" | "start" | "session" | "menu";

/** A key over a card, as `cardAct` takes it: Q, N, E, B, H, S, and "." or the menu key for its menu. */
export function keyAct(e: KeyboardEvent): CardAct | undefined {
  if (e.metaKey || e.ctrlKey || e.altKey) return undefined;
  if (e.key === "ContextMenu" || e.key === "." || (e.shiftKey && e.key === "F10")) return "menu";
  if (e.shiftKey) return undefined;
  const keys: Record<string, CardAct> = {
    q: "queue",
    n: "next",
    e: "end",
    b: "backlog",
    h: "hold",
    s: "start",
  };
  return keys[e.key.toLowerCase()];
}

export interface MenuItem {
  act: CardAct;
  label: string;
  key?: string;
}

/** What a task's card offers in its column, in the order of its menu. */
export function cardItems(card: Extract<Card, { kind: "task" }>): MenuItem[] {
  const start: MenuItem = { act: "start", label: "Start now", key: "S" };
  const session: MenuItem = { act: "session", label: "Open a session" };
  if (card.column === "queue") {
    return [
      card.pinned === true
        ? { act: "end", label: "Unpin", key: "E" }
        : { act: "next", label: "Pin first", key: "N" },
      { act: "backlog", label: "Back to the Backlog", key: "B" },
      start,
      session,
    ];
  }
  if (card.column !== "backlog") return [];
  if (card.task.waitsForApproval === true) return [start, session];
  return [
    { act: "next", label: "Next in the Queue", key: "N" },
    { act: "end", label: "End of the Queue", key: "E" },
    card.held !== undefined
      ? { act: "hold", label: "Let it go", key: "H" }
      : { act: "hold", label: "Hold", key: "H" },
    start,
    session,
  ];
}

/** What `act` asks of the Queue for a card in its column; undefined: it is not a change of the Queue. */
export function queueChangeOf(
  card: Extract<Card, { kind: "task" }>,
  act: CardAct,
): { what: string; body: QueueChangeInput } | undefined {
  const keys = [card.task.key];
  if (card.task.waitsForApproval === true) return undefined;
  if (card.column === "queue") {
    if (act === "next" && card.pinned !== true)
      return { what: "pin it", body: { op: "pin", keys } };
    if (act === "end" && card.pinned === true)
      return { what: "unpin it", body: { op: "unpin", keys } };
    if (act === "backlog" || act === "hold") {
      return { what: "take it out of the Queue", body: { op: "remove", keys } };
    }
    return undefined;
  }
  if (card.column !== "backlog") return undefined;
  if (act === "queue" || act === "end") {
    return { what: "put it in the Queue", body: { op: "add", keys } };
  }
  if (act === "next") return { what: "put it next", body: { op: "pin_next", keys } };
  if (act === "hold") {
    return card.held !== undefined
      ? { what: "let it go", body: { op: "release", keys } }
      : { what: "hold it", body: { op: "hold", keys } };
  }
  return undefined;
}
