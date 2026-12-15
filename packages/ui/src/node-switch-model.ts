/**
 * The words of the node switch at the top of the left column (`node-switch-top.tsx`): what its button says of the open
 * node, and what each row of its menu says. Pure, so the words are tested without a page.
 */
import type { NodeMenu, NodeRow, NodeRowState } from "./node-menu";

/** A state as a word, and the class of its color; `unknown` says nothing. */
export function stateWord(state: NodeRowState): { word: string; tone: string } | undefined {
  switch (state) {
    case "live":
      return { word: "live", tone: "is-live" };
    case "down":
      return { word: "not answering", tone: "is-down" };
    case "error":
      return { word: "needs attention", tone: "is-down" };
    case "starting":
      return { word: "connecting…", tone: "is-starting" };
    case "unknown":
      return undefined;
  }
}

/** This machine's node, where the app does not have it set up. */
export const notSetUp = (row: NodeRow, menu: NodeMenu): boolean =>
  row.kind === "local" && menu.local !== undefined && menu.local !== "on";

/**
 * How a row is reached, in a few words: "this computer", the remote node's host, or "SSH" and the server, which is
 * left out where its host is the node's name already.
 */
export function whereWords(row: NodeRow): string {
  if (row.kind !== "ssh") return row.where;
  const host = row.where.slice(row.where.indexOf("@") + 1);
  return row.where === "" || host === row.name ? "SSH" : `SSH · ${row.where}`;
}

/** The second line of a row of the menu; empty for this machine's node where it is not set up (the row offers it). */
export function rowLine(row: NodeRow, menu: NodeMenu): string {
  return notSetUp(row, menu) ? "" : whereWords(row);
}

/** What waits on every node: the count on the switch's button. A node that does not say adds nothing. */
export function waitingAll(menu: NodeMenu): number {
  return menu.rows.reduce((sum, row) => sum + (row.waiting ?? 0), 0);
}

/** The open node, or the first one where the open one is not listed (it was just forgotten). */
export function openRow(menu: NodeMenu): NodeRow | undefined {
  return menu.rows.find((r) => r.id === menu.open) ?? menu.rows[0];
}

/** The second line of the switch's button: the open node's state where it is not live, else where it is and what waits. */
export function buttonLine(menu: NodeMenu): string {
  const row = openRow(menu);
  if (row === undefined) return "";
  if (row.state !== "live") return stateWord(row.state)?.word ?? whereWords(row);
  const waiting = waitingAll(menu);
  return waiting > 0 ? `${whereWords(row)} · ${waiting} waiting` : whereWords(row);
}

/** The switch opens a menu only when there is somewhere to go from it: another node, or a way to add one. */
export const hasMenu = (menu: NodeMenu): boolean =>
  menu.add !== undefined || (menu.select !== undefined && menu.rows.length > 1);
