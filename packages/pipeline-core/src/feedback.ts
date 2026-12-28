/** Feedback to the kodel developers (`docs/feedback.md`): what the CLI, the node, the tools and the window share. */
export const FEEDBACK_TYPES = ["bug", "feature", "feedback"] as const;
export type FeedbackType = (typeof FEEDBACK_TYPES)[number];

/** The inbox refuses a longer message. */
export const FEEDBACK_MESSAGE_MAX = 8000;

export const FEEDBACK_DRAFT_ID_PATTERN = /^fd_[0-9a-f]{12}$/;

/** The tool with which a manager or a worker drafts feedback; the person sends it. */
export const FEEDBACK_PROPOSE_TOOL = "feedback_propose";

/** What an agent is told the tool does; the same words for a manager and a worker, so it names no other tool. */
export const FEEDBACK_PROPOSE_DESCRIPTION =
  "Draft a bug report, an idea or a note about kodel itself for its developers. Use it when the person asks you to, " +
  "or when kodel misbehaved: a tool of kodel failed, its window or its answers were wrong. Not for the person's " +
  `project, and not for a step or a check of a pipeline. It sends nothing: the draft ` +
  "waits in kodel's window, where the person edits, sends or discards it. Write what happened, what you expected and " +
  "how to repeat it. Leave out code, paths, names, project details and secrets: the text leaves this machine when the " +
  "person sends it.";

export const FEEDBACK_DRAFTED_NOTE =
  "Nothing was sent. The person sees the draft under Feedback in kodel's window, where they send, edit or discard it. " +
  "Say in a sentence what you drafted, and go on with your work.";
