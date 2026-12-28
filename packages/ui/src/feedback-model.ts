/** What the Feedback panel says and accepts, without the screen (`docs/feedback.md`). */
import type { FeedbackListView } from "@kodel-ai/node-client";

export const FEEDBACK_TYPE_WORDS = { bug: "Bug", feature: "Idea", feedback: "Other" } as const;
export type FeedbackKind = keyof typeof FEEDBACK_TYPE_WORDS;

export const PRIVACY_URL = "https://kodel.ai/privacy";

export interface StatusWords {
  text: string;
  tone: "plain" | "run" | "done" | "wait";
}
const STATUS: Record<string, StatusWords> = {
  new: { text: "Sent", tone: "plain" },
  triaged: { text: "Reviewed", tone: "plain" },
  in_progress: { text: "In progress", tone: "run" },
  done: { text: "Done", tone: "done" },
  wontfix: { text: "Declined", tone: "plain" },
  gone: { text: "Deleted", tone: "plain" },
};
/** A status a newer inbox adds is shown as sent: it is, whatever else happened to it. */
export const statusWords = (status: string): StatusWords =>
  (Object.hasOwn(STATUS, status) ? STATUS[status] : undefined) ?? { text: "Sent", tone: "plain" };

/** What waits for the person: drafts to decide on and requests with an unread reply. */
export const feedbackCount = (list: Pick<FeedbackListView, "drafts" | "requests">): number =>
  list.drafts.length + list.requests.filter((r) => r.unread > 0).length;

export const FEEDBACK_FILES_MAX = 5;
const FILE_MB = 10;
const ACCEPTED = [
  "png",
  "jpg",
  "jpeg",
  "webp",
  "gif",
  "txt",
  "log",
  "md",
  "json",
  "yaml",
  "yml",
  "pdf",
];
export const FEEDBACK_ACCEPT = ACCEPTED.map((e) => `.${e}`).join(",");

/** The files with the ones just picked, and why some of them were left out. The node checks each again. */
export function addFeedbackFiles<F extends { name: string; size: number }>(
  have: readonly F[],
  picked: readonly F[],
): { files: F[]; problem?: string } {
  const files = [...have];
  let problem: string | undefined;
  for (const f of picked) {
    if (files.length >= FEEDBACK_FILES_MAX) {
      problem = `Up to ${FEEDBACK_FILES_MAX} files`;
      break;
    }
    const ext = f.name.toLowerCase().split(".").pop() ?? "";
    if (!ACCEPTED.includes(ext)) problem = `${f.name}: this file type is not supported`;
    else if (f.size > FILE_MB * 1024 * 1024) problem = `${f.name} is over ${FILE_MB} MB`;
    else if (f.size === 0) problem = `${f.name} is empty`;
    else files.push(f);
  }
  return problem === undefined ? { files } : { files, problem };
}
