/**
 * What a task's card offers for the Queue (TASK-NBWQ): its menu in its column, the keys over it and the change of the
 * Queue each action asks. No rendering: the window draws it (`queue-ui.tsx`).
 */
import type { QueueChangeInput } from "@kodel-ai/node-client";
import type { Card } from "./board-model";

/** What can be done to a task's card from the window: by its icons, its menu, a key or a drag. */
export type CardAct = "queue" | "next" | "end" | "backlog" | "hold" | "start" | "session" | "menu";

const KEY_ACTS: Record<string, CardAct> = {
  q: "queue",
  n: "next",
  e: "end",
  b: "backlog",
  h: "hold",
  s: "start",
};

/**
 * A key over a card, as `cardAct` takes it: Q, N, E, B, H, S, and "." or the menu key for its menu. By the place of
 * the key on the keyboard (`code`), so a layout that types other letters there does the same; by the letter where a
 * keyboard gives no code. A key held down acts once.
 */
export function keyAct(
  e: Pick<KeyboardEvent, "key" | "code" | "repeat" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
): CardAct | undefined {
  if (e.repeat || e.metaKey || e.ctrlKey || e.altKey) return undefined;
  if (e.key === "ContextMenu" || e.code === "ContextMenu" || (e.shiftKey && e.key === "F10")) {
    return "menu";
  }
  if (e.shiftKey) return undefined;
  if (e.code === "Period") return "menu";
  const letter = /^Key([A-Z])$/.exec(e.code ?? "")?.[1]?.toLowerCase();
  if (letter !== undefined) return KEY_ACTS[letter];
  // No code (a virtual keyboard, a remote one): the letter typed.
  if (e.code !== undefined && e.code !== "" && e.code !== "Unidentified") return undefined;
  return e.key === "." ? "menu" : KEY_ACTS[e.key.toLowerCase()];
}

/** Where a dragged card may be dropped: the Queue's two halves, the Backlog, Running. */
export type DropZone = "next" | "end" | "backlog" | "running";

export const ZONE_ACT = {
  next: "next",
  end: "end",
  backlog: "backlog",
  running: "start",
} as const satisfies Record<DropZone, CardAct>;

/**
 * The zones offered to a dragged card: only those whose drop changes something. A card of the Queue is not offered
 * "Queue last" unless it is pinned (a drop there would unpin it) nor "Queue next" when it is pinned already.
 */
export function dropZones(card: {
  column: string;
  pinned?: boolean;
  waitsForApproval?: boolean;
}): DropZone[] {
  if (card.waitsForApproval === true) return [];
  if (card.column === "backlog") return ["next", "end", "running"];
  if (card.column === "queue") {
    return card.pinned === true ? ["end", "backlog", "running"] : ["next", "backlog", "running"];
  }
  return [];
}

/** What a zone says while a card is dragged over the board, by where the card comes from. */
export function zoneWords(zone: DropZone, from: { column: string; pinned?: boolean }): string {
  if (zone === "backlog") return "Back to Backlog";
  if (zone === "running") return "Start now";
  if (from.column === "queue") return zone === "next" ? "Pin first" : "Unpin";
  return zone === "next" ? "Queue next" : "Queue last";
}

/** Why a drop changed nothing, for the person: the card is no longer what was dragged, or another change is going. */
export const dropRefused = (key: string, zone: DropZone): string =>
  `${key} was not moved to "${zone === "running" ? "Start now" : zone === "backlog" ? "Backlog" : "Queue"}": it is no longer where it was dragged from, or another change of it is still going. Look at the board and try again.`;

export interface MenuItem {
  act: CardAct;
  label: string;
  key?: string;
}

/** What a task's card offers in its column, in the order of its menu. */
export function cardItems(card: Extract<Card, { kind: "task" }>): MenuItem[] {
  const start: MenuItem = { act: "start", label: "Start now", key: "S" };
  const session: MenuItem = { act: "session", label: "Open session" };
  if (card.column === "queue") {
    return [
      card.pinned === true
        ? { act: "end", label: "Unpin", key: "E" }
        : { act: "next", label: "Pin first", key: "N" },
      { act: "backlog", label: "Back to Backlog", key: "B" },
      start,
      session,
    ];
  }
  if (card.column !== "backlog") return [];
  if (card.task.waitsForApproval === true) return [start, session];
  return [
    { act: "next", label: "Queue next", key: "N" },
    { act: "end", label: "Queue last", key: "E" },
    card.held !== undefined
      ? { act: "hold", label: "Unhold", key: "H" }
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
      ? { what: "unhold it", body: { op: "release", keys } }
      : { what: "hold it", body: { op: "hold", keys } };
  }
  return undefined;
}
