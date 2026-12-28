/**
 * Feedback to the kodel developers as the window works with it (`docs/feedback.md`): the node's side of
 * `/v1/node/feedback…`. The person sends; an agent only leaves a draft (`feedback_propose`). The inbox's id of a
 * request opens it to whoever has it, so it stays in the node's record: the window and the audit know a request by
 * the node's own id.
 */
import {
  decodeText,
  type FeedbackDraft,
  type FeedbackRequest,
  keepFeedbackRequest,
  listFeedbackDrafts,
  listFeedbackRequests,
  readFeedbackDraft,
  readFeedbackRequest,
  removeFeedbackDraft,
  removeFeedbackRequest,
  sniffImage,
  updateFeedbackRequest,
  withoutImageMetadata,
} from "@kodel-ai/local";
import type {
  ChatFileView,
  FeedbackDialogView,
  FeedbackDraftView,
  FeedbackListView,
  FeedbackRequestView,
} from "@kodel-ai/node-client";
import { FEEDBACK_MESSAGE_MAX, type FeedbackType, redactText } from "@kodel-ai/pipeline-core";
import { z } from "zod/v3";
import {
  attachFeedback,
  deleteFeedback,
  type Fetch,
  feedbackContext,
  InboxError,
  readFeedback,
  replyFeedback,
  submitFeedback,
} from "../feedback";
import type { AdminFailure, AdminResult } from "./admin";

export const FEEDBACK_FILE_MAX = 10 * 1024 * 1024;
const TEXT_FILE = /\.(txt|log|md|json|ya?ml)$/i;
const CLOSED = new Set(["done", "wontfix"]);
/** The left column asks at every place the person opens: the inbox is asked for it once an hour. */
const COUNT_CHECK_MS = 60 * 60 * 1000;
/** The panel was opened: a second look right after the first asks nothing. */
const PANEL_CHECK_MS = 30 * 1000;

const fileSchema = z.object({
  id: z.string(),
  name: z.string(),
  type: z.string(),
  size: z.number(),
});
/** What is used of the inbox's answer; what an older inbox leaves out has a default. */
const answerSchema = z.object({
  type: z.string(),
  message: z.string(),
  status: z.string().min(1).max(40),
  createdAt: z.string(),
  files: z.array(fileSchema).default([]),
  messages: z
    .array(
      z.object({
        id: z.string(),
        author: z.enum(["user", "developer"]),
        text: z.string(),
        createdAt: z.string(),
        files: z.array(fileSchema).default([]),
      }),
    )
    .default([]),
});

export interface NodeFeedback {
  /** The drafts and the requests; `look` asks the inbox for news first (the panel is open). */
  list(look: boolean): Promise<AdminResult<FeedbackListView>>;
  send(input: {
    type: FeedbackType;
    message: string;
    draft?: string;
  }): Promise<AdminResult<{ request: FeedbackRequestView }>>;
  discard(draft: string): Promise<AdminResult<{ removed: boolean }>>;
  /** One request with its dialog, which the person has then seen. */
  open(id: string): Promise<AdminResult<{ dialog: FeedbackDialogView }>>;
  reply(id: string, text: string): Promise<AdminResult<{ message: string }>>;
  attach(
    id: string,
    name: string,
    body: AsyncIterable<Uint8Array>,
    opts: { message?: string; declared?: number },
  ): Promise<AdminResult<{ attachment: ChatFileView }>>;
  /** Deletes the request in the inbox, then here. */
  remove(id: string): Promise<AdminResult<{ removed: true }>>;
}

const refused = (status: number, code: string, message: string): AdminFailure => ({
  ok: false,
  status,
  code,
  message,
});
const NOT_FOUND = refused(404, "feedback_not_found", "No such request.");

const draftView = (d: FeedbackDraft): FeedbackDraftView => ({
  id: d.id,
  type: d.type,
  message: d.message,
  by: d.by,
  created_at: d.created_at,
});
const requestView = (r: FeedbackRequest): FeedbackRequestView => ({
  id: r.id,
  type: r.type,
  title: r.title,
  status: r.status,
  unread: Math.max(0, r.replies - r.seen),
  sent_at: r.sent_at,
});

export function createNodeFeedback(deps: {
  base: string;
  version: string;
  fetch: Fetch;
  now?: () => Date;
}): NodeFeedback {
  const { base } = deps;
  const now = () => deps.now?.() ?? new Date();
  const context = feedbackContext(deps.version);

  const guarded = async <T extends object>(
    f: () => Promise<T | AdminFailure>,
  ): Promise<AdminResult<T>> => {
    try {
      const done = await f();
      return "ok" in done ? (done as AdminFailure) : { ok: true, ...(done as T) };
    } catch (error) {
      if (!(error instanceof InboxError)) throw error;
      if (error.status === 0) {
        return refused(502, "inbox_unreachable", "Could not reach kodel.ai. Try again.");
      }
      if (error.status === 429) {
        return refused(429, "too_many", "Too many messages. Try again in a few minutes.");
      }
      if (error.code === "too_many_files") {
        return refused(409, "too_many_files", "The request takes no more files.");
      }
      if (error.code === "unsupported_file") {
        return refused(415, "unsupported_file", "This file type is not supported.");
      }
      return refused(502, "inbox_refused", `kodel.ai did not take it (${error.status}).`);
    }
  };

  /** Asks the inbox about one request and keeps what the list shows of it; nothing when the inbox has it no more. */
  const look = async (request: FeedbackRequest, seen: boolean) => {
    let raw: unknown;
    try {
      raw = await readFeedback(deps.fetch, request.remote);
    } catch (error) {
      // Only the inbox's own word: a page of a proxy that says 404 is not it.
      if (error instanceof InboxError && error.status === 404 && error.code === "not_found") {
        await updateFeedbackRequest(base, request.id, {
          status: "gone",
          awaiting: false,
          replies: request.seen,
          checked_at: now().toISOString(),
        });
        return undefined;
      }
      throw error;
    }
    const parsed = answerSchema.safeParse(raw);
    if (!parsed.success)
      throw new InboxError("the feedback inbox sent an answer of no known form", 502);
    const answer = parsed.data;
    const replies = answer.messages.filter((m) => m.author === "developer").length;
    const kept = await updateFeedbackRequest(base, request.id, {
      status: answer.status,
      replies,
      ...(seen ? { seen: replies } : {}),
      awaiting: (answer.messages.at(-1)?.author ?? "user") === "user",
      checked_at: now().toISOString(),
    });
    return kept === undefined ? undefined : { kept, answer };
  };

  let looking: Promise<boolean> | undefined;
  /** News of the requests that may have some, not asked about for `age`; whether the inbox could be asked. */
  const refresh = (requests: FeedbackRequest[], age: number): Promise<boolean> => {
    const before = now().getTime() - age;
    const due = requests.filter(
      (r) =>
        r.status !== "gone" &&
        (!CLOSED.has(r.status) || r.awaiting) &&
        (r.checked_at === undefined || Date.parse(r.checked_at) <= before),
    );
    if (due.length === 0) return Promise.resolve(true);
    looking ??= (async () => {
      // One after another. The inbox that cannot be reached is not asked for the others either; one request it cannot
      // answer for does not keep the others from their news, and is asked about again when its time comes.
      for (const request of due) {
        try {
          await look(request, false);
        } catch (error) {
          if (!(error instanceof InboxError) || error.status === 0 || error.status === 429) {
            return false;
          }
          await updateFeedbackRequest(base, request.id, { checked_at: now().toISOString() });
        }
      }
      return true;
    })().finally(() => {
      looking = undefined;
    });
    return looking;
  };

  let failedAt = 0;
  /** The drafts being sent now: a draft goes out once, whichever window or card it is sent from. */
  const sending = new Set<string>();
  return {
    list: (asked) =>
      guarded(async () => {
        const requests = await listFeedbackRequests(base);
        let reached = true;
        if (asked) reached = await refresh(requests, PANEL_CHECK_MS);
        else if (now().getTime() - failedAt > COUNT_CHECK_MS) {
          // The left column does not wait for the inbox: it shows the news the next time it asks.
          void refresh(requests, COUNT_CHECK_MS).then((ok) => {
            if (!ok) failedAt = now().getTime();
          });
        }
        return {
          drafts: (await listFeedbackDrafts(base)).map(draftView),
          requests: (await listFeedbackRequests(base)).map(requestView),
          sends: [
            `kodel ${deps.version}`,
            context.os ?? "",
            context.arch ?? "",
            context.runtime ?? "",
          ],
          reached,
        };
      }),

    send: (input) =>
      guarded(async () => {
        const message = redactText(input.message.trim());
        if (message === "" || message.length > FEEDBACK_MESSAGE_MAX) {
          return refused(
            400,
            "bad_message",
            `Write a message of up to ${FEEDBACK_MESSAGE_MAX} characters.`,
          );
        }
        const { draft } = input;
        const decided = refused(409, "draft_decided", "This draft was already sent or discarded.");
        if (draft !== undefined) {
          if (sending.has(draft)) return decided;
          sending.add(draft);
        }
        try {
          if (draft !== undefined && (await readFeedbackDraft(base, draft)) === undefined) {
            return decided;
          }
          const remote = await submitFeedback(deps.fetch, { type: input.type, message, context });
          const kept = await keepFeedbackRequest(
            base,
            { remote, type: input.type, message },
            { now },
          );
          if (draft !== undefined) await removeFeedbackDraft(base, draft);
          return { request: requestView(kept) };
        } finally {
          if (draft !== undefined) sending.delete(draft);
        }
      }),

    discard: (draft) => guarded(async () => ({ removed: await removeFeedbackDraft(base, draft) })),

    open: (id) =>
      guarded(async () => {
        const request = await readFeedbackRequest(base, id);
        if (request === undefined) return NOT_FOUND;
        const found = await look(request, true);
        if (found === undefined) {
          return refused(404, "feedback_gone", "The developers no longer keep this request.");
        }
        const { kept, answer } = found;
        const files = (rows: z.infer<typeof fileSchema>[]) =>
          rows.map((f) => ({ id: f.id, name: f.name, type: f.type, size: f.size }));
        return {
          dialog: {
            ...requestView(kept),
            messages: [
              {
                author: "user" as const,
                text: answer.message,
                created_at: answer.createdAt,
                files: files(answer.files),
              },
              ...answer.messages.map((m) => ({
                author: m.author,
                text: m.text,
                created_at: m.createdAt,
                files: files(m.files),
              })),
            ],
          },
        };
      }),

    reply: (id, raw) =>
      guarded(async () => {
        const request = await readFeedbackRequest(base, id);
        if (request === undefined) return NOT_FOUND;
        const text = redactText(raw.trim());
        if (text === "" || text.length > FEEDBACK_MESSAGE_MAX) {
          return refused(
            400,
            "bad_message",
            `Write a message of up to ${FEEDBACK_MESSAGE_MAX} characters.`,
          );
        }
        const message = await replyFeedback(deps.fetch, request.remote, text);
        await updateFeedbackRequest(base, id, { awaiting: true });
        return { message };
      }),

    attach: (id, rawName, body, opts) =>
      guarded(async () => {
        const request = await readFeedbackRequest(base, id);
        if (request === undefined) return NOT_FOUND;
        let name: string;
        try {
          name = redactText(decodeURIComponent(rawName)).split(/[\\/]/).at(-1)?.trim() ?? "";
        } catch {
          name = "";
        }
        if (name === "") return refused(400, "bad_name", "The file has no name.");
        const tooLarge = refused(413, "too_large", "The file is over 10 MB.");
        if ((opts.declared ?? 0) > FEEDBACK_FILE_MAX) return tooLarge;
        const chunks: Uint8Array[] = [];
        let size = 0;
        for await (const chunk of body) {
          size += chunk.byteLength;
          if (size > FEEDBACK_FILE_MAX) return tooLarge;
          chunks.push(chunk);
        }
        const clean = cleanFile(name, Buffer.concat(chunks));
        if (clean === undefined) {
          return refused(
            415,
            "unsupported_file",
            "This file type is not supported, or the file is damaged.",
          );
        }
        const file = await attachFeedback(deps.fetch, request.remote, {
          name,
          bytes: new Uint8Array(clean.bytes),
          ...(opts.message === undefined ? {} : { message: opts.message }),
        });
        return {
          attachment: {
            id: file,
            name,
            mime: clean.mime,
            size: clean.bytes.byteLength,
            kind: clean.kind,
            created_at: now().getTime(),
          },
        };
      }),

    remove: (id) =>
      guarded(async () => {
        const request = await readFeedbackRequest(base, id);
        if (request === undefined) return NOT_FOUND;
        if (request.status !== "gone") await deleteFeedback(deps.fetch, request.remote);
        await removeFeedbackRequest(base, id);
        return { removed: true as const };
      }),
  };
}

/** A file as it may leave: a picture without its metadata, a text without what looks like a secret, a PDF as it is. */
export function cleanFile(
  name: string,
  bytes: Uint8Array,
): { bytes: Uint8Array; mime: string; kind: ChatFileView["kind"] } | undefined {
  const image = sniffImage(bytes);
  if (image !== undefined) {
    const clean = withoutImageMetadata(bytes);
    return clean && { bytes: clean, mime: `image/${image}`, kind: "image" };
  }
  if (Buffer.from(bytes.subarray(0, 5)).toString("latin1") === "%PDF-") {
    return { bytes, mime: "application/pdf", kind: "file" };
  }
  const text = TEXT_FILE.test(name) ? decodeText(bytes) : undefined;
  if (text === undefined || text === "") return undefined;
  return { bytes: Buffer.from(redactText(text)), mime: "text/plain", kind: "file" };
}
