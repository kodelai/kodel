/**
 * The change of a run's pipeline that waits for the person, as the window words it (`docs/ui.md`; the pin on the run
 * and the panel beside it, `pipeline-change.tsx`). Pure, so that a test reads it without a browser.
 */
import type { PipelineChangeView } from "@kodel-ai/node-client";

/** What the pin says and offers, by the situation. */
export interface ChangeBanner {
  /** The one line of the pin. */
  title: string;
  /** Why it cannot be accepted: the engine's words; the pin is red then. */
  reason?: string;
  /** A hand edit of the pipeline file that accepting would write over; said under the line. */
  warning?: string;
  /** What the second button is called: the proposal is discarded, an edited file is put back. */
  discard: "Discard" | "Put the file back";
  canAccept: boolean;
  /** The press that needs a second one first, and what that one says. */
  confirm: { accept?: string; discard?: string };
}

export const REDACTED_REASON =
  "The text holds something that is shown redacted here. Look at it and accept it at the node's machine.";

export const EDIT_WARNING =
  "The pipeline file was also edited by hand. Accepting replaces that edit with the proposal.";

export function bannerOf(change: PipelineChangeView): ChangeBanner {
  const file = change.source === "file";
  return {
    title: file
      ? "The pipeline file of this run was edited"
      : "The agent proposed changes to this run's pipeline",
    ...(change.refused !== undefined
      ? { reason: change.refused }
      : change.redacted
        ? { reason: REDACTED_REASON }
        : {}),
    ...(change.file_edited && !file ? { warning: EDIT_WARNING } : {}),
    discard: file ? "Put the file back" : "Discard",
    canAccept: change.refused === undefined && !change.redacted,
    confirm: {
      ...(change.file_edited && !file
        ? { accept: "Replace the edit in the file with this proposal?" }
        : {}),
      ...(file ? { discard: "The edit in the file is lost. Put the file back?" } : {}),
    },
  };
}

/** The id of the panel that shows a run's change, as `WinRef.id`: the run, as the panel is the run's. */
export const pipelineChangeWinId = (runId: string): string => runId;

/** What the panel shows: `null` while the change is read, `undefined` once it is gone. */
export function panelStateOf(
  change: PipelineChangeView | undefined | null,
): "reading" | "gone" | "shown" {
  return change === null ? "reading" : change === undefined ? "gone" : "shown";
}

/** The buttons of the pin: nothing waits, no pin; a device that may not decide sees Open only. */
export function pinButtonsOf(
  change: PipelineChangeView | undefined,
  canDecide: boolean,
): { pin: boolean; open: boolean; discard: boolean; accept: boolean } {
  if (change === undefined) return { pin: false, open: false, discard: false, accept: false };
  return {
    pin: true,
    open: true,
    discard: canDecide,
    accept: canDecide && bannerOf(change).canAccept,
  };
}
