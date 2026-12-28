/**
 * Feedback to the kodel developers as the node keeps it (`docs/feedback.md`), under `<base>/feedback/`: the drafts an
 * agent wrote for the person to send (`drafts/fd_….json`) and the requests the person sent (`requests/fr_….json`).
 * A request's texts stay in the developers' inbox and are read when it is opened; here is only what the list shows.
 */
import { randomBytes } from "node:crypto";
import { mkdir, readdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_TYPES,
  type FeedbackType,
  KodelError,
  redactText,
} from "@kodel-ai/pipeline-core";
import { z } from "zod/v3";
import { writeAtomic } from "./pipeline-store";

export const FEEDBACK_VERSION = 1;
/** Drafts that wait at once: past it the agent is told to wait for the person. */
export const MAX_FEEDBACK_DRAFTS = 20;
const TITLE_MAX = 200;

const DRAFT_ID = /^fd_[0-9a-f]{12}$/;
const REQUEST_ID = /^fr_[0-9a-f]{12}$/;

const draftSchema = z
  .object({
    v: z.literal(FEEDBACK_VERSION),
    id: z.string().regex(DRAFT_ID),
    type: z.enum(FEEDBACK_TYPES),
    message: z.string().min(1).max(FEEDBACK_MESSAGE_MAX),
    by: z
      .object({
        role: z.enum(["manager", "worker"]),
        /** The run the agent named: shown to the person, never sent. */
        run: z.string().min(1).max(128).optional(),
      })
      .strict(),
    created_at: z.string().min(1),
  })
  .strict();
export type FeedbackDraft = z.infer<typeof draftSchema>;

const requestSchema = z
  .object({
    v: z.literal(FEEDBACK_VERSION),
    /** The node's own id. The window and the log know the request by it. */
    id: z.string().regex(REQUEST_ID),
    /** The inbox's id. It opens the request to whoever has it: never logged, never given to an agent. */
    remote: z.string().regex(/^fb_[0-9a-f]{16}$/),
    type: z.enum(FEEDBACK_TYPES),
    title: z.string().max(TITLE_MAX),
    /** The status as the inbox last said it; `gone` when it no longer has the request. */
    status: z.string().min(1).max(40),
    /** Replies of the developers, and how many of them the person has seen. */
    replies: z.number().int().nonnegative(),
    seen: z.number().int().nonnegative(),
    /** The person wrote last: an answer may come even to a closed request. */
    awaiting: z.boolean(),
    sent_at: z.string().min(1),
    checked_at: z.string().min(1).optional(),
  })
  .strict();
export type FeedbackRequest = z.infer<typeof requestSchema>;

const folderOf = (base: string, kind: "drafts" | "requests"): string =>
  join(base, "feedback", kind);

async function write(
  base: string,
  kind: "drafts" | "requests",
  record: { id: string },
): Promise<void> {
  await mkdir(folderOf(base, kind), { recursive: true, mode: 0o700 });
  await writeAtomic(
    join(folderOf(base, kind), `${record.id}.json`),
    `${JSON.stringify(record, null, 1)}\n`,
  );
}

async function read<T extends { id: string }>(
  base: string,
  kind: "drafts" | "requests",
  id: string,
  schema: z.ZodType<T>,
): Promise<T | undefined> {
  try {
    const text = await readFile(join(folderOf(base, kind), `${id}.json`), "utf8");
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.id === id ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

async function idsIn(base: string, kind: "drafts" | "requests"): Promise<string[]> {
  const names = await readdir(folderOf(base, kind)).catch(() => [] as string[]);
  return names.filter((n) => n.endsWith(".json")).map((n) => n.slice(0, -".json".length));
}

const present = <T>(rows: (T | undefined)[]): T[] => rows.filter((r): r is T => r !== undefined);

// ── drafts ──────────────────────────────────────────────────────────────────

/** Keep an agent's draft; its words are redacted before they are written. Nothing is sent. */
export async function proposeFeedback(
  base: string,
  input: { type: FeedbackType; message: string; by: FeedbackDraft["by"] },
  options: { now?: () => Date } = {},
): Promise<FeedbackDraft> {
  if ((await listFeedbackDrafts(base)).length >= MAX_FEEDBACK_DRAFTS) {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${MAX_FEEDBACK_DRAFTS} drafts of feedback already wait for the person; write more after they decided`,
    );
  }
  const parsed = draftSchema.safeParse({
    v: FEEDBACK_VERSION,
    id: `fd_${randomBytes(6).toString("hex")}`,
    type: input.type,
    message: redactText(input.message.trim()),
    by: input.by,
    created_at: (options.now?.() ?? new Date()).toISOString(),
  });
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `the draft cannot be kept: ${first?.path.join(".") || "it"}: ${first?.message ?? "invalid"}`,
    );
  }
  await write(base, "drafts", parsed.data);
  return parsed.data;
}

export const readFeedbackDraft = async (
  base: string,
  id: string,
): Promise<FeedbackDraft | undefined> =>
  DRAFT_ID.test(id) ? read(base, "drafts", id, draftSchema) : undefined;

/** The drafts that wait, the newest first. */
export async function listFeedbackDrafts(base: string): Promise<FeedbackDraft[]> {
  const rows = await Promise.all(
    (await idsIn(base, "drafts")).map((id) => readFeedbackDraft(base, id)),
  );
  return present(rows).sort((a, b) => b.created_at.localeCompare(a.created_at));
}

/** Done with a draft: it was sent or discarded. Whether there was one. */
export async function removeFeedbackDraft(base: string, id: string): Promise<boolean> {
  if ((await readFeedbackDraft(base, id)) === undefined) return false;
  await rm(join(folderOf(base, "drafts"), `${id}.json`), { force: true });
  return true;
}

// ── requests ────────────────────────────────────────────────────────────────

export async function keepFeedbackRequest(
  base: string,
  input: { remote: string; type: FeedbackType; message: string },
  options: { now?: () => Date } = {},
): Promise<FeedbackRequest> {
  const record = requestSchema.parse({
    v: FEEDBACK_VERSION,
    id: `fr_${randomBytes(6).toString("hex")}`,
    remote: input.remote,
    type: input.type,
    title: (input.message.trim().split("\n")[0] ?? "").slice(0, TITLE_MAX),
    status: "new",
    replies: 0,
    seen: 0,
    awaiting: true,
    sent_at: (options.now?.() ?? new Date()).toISOString(),
  });
  await write(base, "requests", record);
  return record;
}

export const readFeedbackRequest = async (
  base: string,
  id: string,
): Promise<FeedbackRequest | undefined> =>
  REQUEST_ID.test(id) ? read(base, "requests", id, requestSchema) : undefined;

/** The requests the person sent from this node, the newest first. */
export async function listFeedbackRequests(base: string): Promise<FeedbackRequest[]> {
  const rows = await Promise.all(
    (await idsIn(base, "requests")).map((id) => readFeedbackRequest(base, id)),
  );
  return present(rows).sort((a, b) => b.sent_at.localeCompare(a.sent_at));
}

/** The changes of the requests one after another: a request removed meanwhile is not written back by a change of it. */
let changes: Promise<unknown> = Promise.resolve();
function inTurn<T>(change: () => Promise<T>): Promise<T> {
  const done = changes.then(change);
  changes = done.catch(() => undefined);
  return done;
}

/** Changes a request that is still kept. */
export function updateFeedbackRequest(
  base: string,
  id: string,
  change: Partial<Pick<FeedbackRequest, "status" | "replies" | "seen" | "awaiting" | "checked_at">>,
): Promise<FeedbackRequest | undefined> {
  return inTurn(async () => {
    const now = await readFeedbackRequest(base, id);
    if (now === undefined) return undefined;
    const next = requestSchema.parse({ ...now, ...change });
    await write(base, "requests", next);
    return next;
  });
}

export async function removeFeedbackRequest(base: string, id: string): Promise<void> {
  if (REQUEST_ID.test(id)) {
    await inTurn(() => rm(join(folderOf(base, "requests"), `${id}.json`), { force: true }));
  }
}
