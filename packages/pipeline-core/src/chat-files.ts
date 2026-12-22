/**
 * Files a person attaches to a message to an agent in a chat (a worker's or a manager's). Not the attachments of a
 * run (`attachments.ts`): those are what a step keeps with the run. Pure: the limits, the name rules and the codec of
 * the small record kept beside each file. The node writes the files (`@kodel-ai/local`).
 */
import { z } from "zod/v3";

export const CHAT_FILE_MAX_BYTES = 20 * 1024 * 1024;
export const CHAT_FILES_PER_MESSAGE = 5;
export const CHAT_FILES_PENDING_MAX = 10;
export const CHAT_FILES_PENDING_BYTES = 50 * 1024 * 1024;
/** A file uploaded and not sent is removed after this long. */
export const CHAT_FILE_PENDING_TTL_MS = 60 * 60 * 1000;
/** A sent file's original is kept this long (the agent has its own copy by then). */
export const CHAT_FILE_SENT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CHAT_FILE_NAME_MAX = 100;
export const CHAT_FILE_DESCRIPTOR_VERSION = 1;

export type ChatFileKind = "image" | "file";

/** What the engines take as an image; any other file goes as a path. */
export const CHAT_IMAGE_MIMES = ["image/png", "image/jpeg", "image/gif", "image/webp"] as const;

const descriptorSchema = z
  .object({
    v: z.literal(CHAT_FILE_DESCRIPTOR_VERSION),
    id: z.string().regex(/^[0-9a-f]{32}$/),
    name: z.string().min(1).max(CHAT_FILE_NAME_MAX),
    mime: z.string().min(1).max(100),
    size: z.number().int().nonnegative().max(CHAT_FILE_MAX_BYTES),
    kind: z.enum(["image", "file"]),
    created_at: z.number().int().nonnegative(),
    sent_at: z.number().int().nonnegative().optional(),
  })
  .strict();

export type ChatFileDescriptor = z.infer<typeof descriptorSchema>;

export const encodeChatFileDescriptor = (descriptor: ChatFileDescriptor): string =>
  `${JSON.stringify(descriptorSchema.parse(descriptor))}\n`;

export type ChatFileDescriptorResult =
  | { ok: true; descriptor: ChatFileDescriptor }
  | { ok: false; message: string };

/** A record in a format this engine does not read is an error that says so, never a guess. */
export const decodeChatFileDescriptor = (text: string): ChatFileDescriptorResult => {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { ok: false, message: "the record of the attached file cannot be read" };
  }
  const found = descriptorSchema.safeParse(raw);
  return found.success
    ? { ok: true, descriptor: found.data }
    : {
        ok: false,
        message: "the record of the attached file is in a format this engine does not read",
      };
};

// biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what is removed
const CONTROL = /[\u0000-\u001f\u007f]/g;

/**
 * The name a file is kept and shown under: the last part of what the client said (decoded once), no control
 * characters, no separators, never `.` or `..` or a name that opens with a dot-git. `undefined` when nothing is left.
 */
export const chatFileName = (raw: string): string | undefined => {
  let name = raw;
  try {
    name = decodeURIComponent(raw);
  } catch {
    // not percent-encoded: taken as it is
  }
  name = name.replace(CONTROL, "");
  const last = name.split(/[\\/]/).pop() ?? "";
  let clean = last.trim().replace(/^\.+/, "");
  if (clean === "") return undefined;
  // `.git` and `.gitignore` lose their dot above; keep them from reading as git's own files anyway.
  if (/^git(ignore|modules|attributes)?$/i.test(clean)) clean = `_${clean}`;
  if (clean.length > CHAT_FILE_NAME_MAX) {
    const dot = clean.lastIndexOf(".");
    const ext = dot > 0 && clean.length - dot <= 12 ? clean.slice(dot) : "";
    clean = `${clean.slice(0, CHAT_FILE_NAME_MAX - ext.length)}${ext}`;
  }
  return clean;
};

const EXTENSION: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
};

export const chatImageExtension = (mime: string): string | undefined => EXTENSION[mime];

/**
 * A name no earlier one of this message has: `image.png`, `image-2.png`, `image-3.png`. A pasted image with no
 * name is `image` with the extension its type gives.
 */
export const uniqueChatFileName = (
  name: string | undefined,
  mime: string,
  taken: Iterable<string>,
): string => {
  const used = new Set(taken);
  const base = name ?? `image.${chatImageExtension(mime) ?? "bin"}`;
  if (!used.has(base)) return base;
  const dot = base.lastIndexOf(".");
  const stem = dot > 0 ? base.slice(0, dot) : base;
  const ext = dot > 0 ? base.slice(dot) : "";
  for (let n = 2; ; n++) {
    const next = `${stem}-${n}${ext}`;
    if (!used.has(next)) return next;
  }
};

/** A path that stays below its folder: relative, no `..`, no backslash, no drive letter, no NUL. */
export const isSafeRelativePath = (path: string): boolean =>
  path.length > 0 &&
  path.length <= 400 &&
  !path.includes("\0") &&
  !path.includes("\\") &&
  !path.startsWith("/") &&
  !/^[A-Za-z]:/.test(path) &&
  path.split("/").every((part) => part !== "" && part !== "." && part !== "..");

/** The line the agent and the feed read for a file: English, the name only. */
export const attachedLine = (names: readonly string[]): string =>
  names.length === 0 ? "" : `Attached: ${names.join(", ")}`;

/**
 * What claude takes of one image: its API refuses an image over 5 MB as base64 (about 3.75 MB of bytes) and
 * scales one larger than about 1568 px on the longer side itself, so 2000 px and 3.5 MB keep it clear of both.
 * Its limits are the strictest of the three engines that take a person's files (codex and opencode pass an image on
 * to an API that takes more), so the window fits every image to them.
 */
export const CLAUDE_IMAGE_FIT = { maxSide: 2000, maxBytes: 3.5 * 1024 * 1024 } as const;
