/**
 * The chips of the files a person attaches to a message (`docs/attachments.md`): what a chip is, how the files
 * are named and counted, when a message may go, and how a large image is shrunk. Pure: no DOM, no network; the
 * composer (`conversation.tsx`) does the reading, the shrinking and the upload, and tells this model what happened.
 */
import {
  CHAT_FILE_MAX_BYTES,
  CHAT_FILES_PENDING_MAX,
  CHAT_FILES_PER_MESSAGE,
  chatFileName,
  uniqueChatFileName,
} from "@kodel-ai/pipeline-core";

export type ChipState = "preparing" | "uploading" | "ready" | "error";

export interface Chip {
  /** The window's own key, from the moment the file is taken. */
  key: string;
  /** The name the file is shown and sent under (unique among the chips of the message). */
  name: string;
  size: number;
  mime: string;
  kind: "image" | "file";
  state: ChipState;
  /** 0 to 1 while uploading, where the transport can tell. */
  progress?: number;
  error?: string;
  /** The node's id of the uploaded file: only when `ready`. */
  id?: string;
  /** A `data:` URL of an image (the window's CSP allows no `blob:`). */
  preview?: string;
  /** A file the node still held after the window was reloaded: no preview, and maybe too old. */
  restored?: boolean;
}

/** The most an image may be before it is shrunk: it is shrunk to fit, so only a file that cannot be is refused. */
export const IMAGE_INPUT_MAX_BYTES = 50 * 1024 * 1024;
export const IMAGE_MAX_SIDE = 2048;
export const IMAGE_MAX_BYTES = 4 * 1024 * 1024;

const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

/** The window can shrink these (a canvas reads them); an animated GIF is left as it is. */
export const isShrinkable = (mime: string): boolean =>
  mime === "image/png" || mime === "image/jpeg" || mime === "image/webp";
export const isImageMime = (mime: string): boolean => IMAGE_TYPES.has(mime);

export interface IncomingFile {
  name?: string;
  size: number;
  mime: string;
  /** A folder: it cannot be sent. */
  directory?: boolean;
}

export interface AddResult {
  chips: Chip[];
  /** What was refused and why, for the person to read; the others were taken. */
  refused: string[];
  /** The chips made, in the order of `files` (a refused file has none), each with the index of its file. */
  added: { chip: Chip; index: number }[];
}

let counter = 0;
const keyOf = () => `c${Date.now().toString(36)}${(counter++).toString(36)}`;

/**
 * Takes the files as chips: at most five in a message and ten waiting, a unique name for each (a pasted image has
 * none: `image.png`, `image-2.png`), nothing over the limit, never a folder.
 */
export function chipsAdd(
  chips: readonly Chip[],
  files: readonly IncomingFile[],
  waiting = 0,
): AddResult {
  const out = [...chips];
  const added: { chip: Chip; index: number }[] = [];
  const refused: string[] = [];
  for (const [index, file] of files.entries()) {
    const label = file.name ?? "image";
    if (file.directory === true) {
      refused.push(`${label}: a folder cannot be attached`);
      continue;
    }
    if (out.length >= CHAT_FILES_PER_MESSAGE) {
      refused.push(`${label}: at most ${CHAT_FILES_PER_MESSAGE} files go with a message`);
      continue;
    }
    if (out.length + waiting >= CHAT_FILES_PENDING_MAX) {
      refused.push(`${label}: too many files wait to be sent`);
      continue;
    }
    const image = isImageMime(file.mime);
    const limit = image ? IMAGE_INPUT_MAX_BYTES : CHAT_FILE_MAX_BYTES;
    if (file.size > limit) {
      refused.push(
        `${label}: larger than ${Math.round(limit / (1024 * 1024))} MB${image ? "" : " (the limit for a file)"}`,
      );
      continue;
    }
    const clean = file.name === undefined || file.name === "" ? undefined : chatFileName(file.name);
    const name = uniqueChatFileName(
      clean,
      file.mime,
      out.map((c) => c.name),
    );
    const chip: Chip = {
      key: keyOf(),
      name,
      size: file.size,
      mime: file.mime,
      kind: image ? "image" : "file",
      state: image && isShrinkable(file.mime) ? "preparing" : "uploading",
    };
    out.push(chip);
    added.push({ chip, index });
  }
  return { chips: out, refused, added };
}

/** One chip changed; a key that is gone (the person took the chip away meanwhile) changes nothing. */
export const chipsUpdate = (
  chips: readonly Chip[],
  key: string,
  patch: Partial<Omit<Chip, "key">>,
): Chip[] => chips.map((c) => (c.key === key ? { ...c, ...patch } : c));

export const chipsRemove = (chips: readonly Chip[], key: string): Chip[] =>
  chips.filter((c) => c.key !== key);

/** A file the node still holds, as a chip after the window was reloaded. */
export function chipsFromWaiting(
  waiting: readonly {
    id: string;
    name: string;
    size: number;
    mime: string;
    kind: "image" | "file";
  }[],
): Chip[] {
  return waiting.map((w) => ({
    key: `w${w.id}`,
    name: w.name,
    size: w.size,
    mime: w.mime,
    kind: w.kind,
    state: "ready" as const,
    id: w.id,
    restored: true,
  }));
}

/** Why a message cannot go now, in the words the button's hint shows; nothing when it can. */
export function sendBlocked(chips: readonly Chip[]): string | undefined {
  if (chips.some((c) => c.state === "preparing" || c.state === "uploading")) {
    return "Wait for the files to finish uploading";
  }
  if (chips.some((c) => c.state === "error")) return "Retry or remove the file that failed";
  return undefined;
}

/**
 * An upload ended with `att`. The chip is ready; but a chip the person took away meanwhile is gone, and the file the
 * node now holds is `orphan`: the caller asks the node to drop it (a cancel that came as the upload ended).
 */
export function chipsUploaded(
  chips: readonly Chip[],
  key: string,
  att: { id: string; name: string; size: number; mime: string; kind: "image" | "file" },
): { chips: Chip[]; orphan?: string } {
  if (!chips.some((c) => c.key === key)) return { chips: [...chips], orphan: att.id };
  return {
    chips: chipsUpdate(chips, key, {
      state: "ready",
      id: att.id,
      size: att.size,
      mime: att.mime,
      kind: att.kind,
      progress: 1,
    }),
  };
}

/** Whether a message can go: words or at least one file, and no chip that is not ready. */
export const canSend = (text: string, chips: readonly Chip[]): boolean =>
  sendBlocked(chips) === undefined && (text.trim() !== "" || chips.length > 0);

/** The ids of the ready chips, in order: what `send` names. */
export const readyIds = (chips: readonly Chip[]): string[] =>
  chips.flatMap((c) => (c.state === "ready" && c.id !== undefined ? [c.id] : []));

/**
 * Whether the composer offers files: the session takes them (the node says so from its record), and the window can
 * send them (the desktop app's channel does only once it carries bytes).
 */
export function attachAvailable(input: {
  /** The session's view, `attachments` as the node said it. */
  session: { attachments?: boolean } | undefined;
  /** A screen that has no route for files (a plugin's session, a run's agent chat). */
  wired: boolean;
  /** The window's channel can carry a file. */
  transport: boolean;
}): boolean {
  return input.wired && input.transport && input.session?.attachments === true;
}

// ── what a paste or a drop holds ─────────────────────────────────────────────

/** The parts of a `DataTransfer` that are read, so a test can give a plain object. */
export interface TransferLike {
  files?: ArrayLike<File>;
  items?: ArrayLike<{
    kind: string;
    type: string;
    getAsFile(): File | null;
    webkitGetAsEntry?(): { isDirectory: boolean } | null;
  }>;
}

export interface Collected {
  files: { file: File; directory?: false }[];
  folders: number;
}

/** The files of a paste or a drop, and how many folders came with them (a folder is refused with a word). */
export function collectFiles(transfer: TransferLike | null | undefined): Collected {
  const out: Collected = { files: [], folders: 0 };
  if (transfer === null || transfer === undefined) return out;
  const items = Array.from(transfer.items ?? []);
  if (items.length > 0) {
    for (const item of items) {
      if (item.kind !== "file") continue;
      if (item.webkitGetAsEntry?.()?.isDirectory === true) {
        out.folders++;
        continue;
      }
      const file = item.getAsFile();
      if (file !== null) out.files.push({ file });
    }
    return out;
  }
  for (const file of Array.from(transfer.files ?? [])) out.files.push({ file });
  return out;
}

// ── shrinking an image ───────────────────────────────────────────────────────

export interface FitLimits {
  /** The longer side, in pixels, and the size, in bytes, an engine takes at most. */
  maxSide: number;
  maxBytes: number;
}

export const DEFAULT_FIT: FitLimits = { maxSide: IMAGE_MAX_SIDE, maxBytes: IMAGE_MAX_BYTES };

/** The limits to shrink to: the smaller of the window's and the engine's. */
export const fitLimits = (engine?: Partial<FitLimits>): FitLimits => ({
  maxSide: Math.min(DEFAULT_FIT.maxSide, engine?.maxSide ?? DEFAULT_FIT.maxSide),
  maxBytes: Math.min(DEFAULT_FIT.maxBytes, engine?.maxBytes ?? DEFAULT_FIT.maxBytes),
});

export type FitPlan =
  | { keep: true }
  | { keep: false; width: number; height: number; type: "image/png" | "image/jpeg" | "image/webp" };

/**
 * What to do with a picture: leave it when it is within the limits (or cannot be shrunk without harm: an animated
 * GIF, a type the canvas does not read), else scale it down to the longer side and encode it again.
 */
export function fitPlan(
  image: { width: number; height: number; bytes: number; mime: string },
  limits: FitLimits = DEFAULT_FIT,
): FitPlan {
  if (!isShrinkable(image.mime)) return { keep: true };
  const longer = Math.max(image.width, image.height);
  if (longer <= limits.maxSide && image.bytes <= limits.maxBytes) return { keep: true };
  const scale = Math.min(1, limits.maxSide / longer);
  const width = Math.max(1, Math.round(image.width * scale));
  const height = Math.max(1, Math.round(image.height * scale));
  // The type stays what it was (a PNG keeps its transparency); a result still over the size is encoded again
  // by the composer as WebP, which keeps transparency too, with the qualities below.
  const type = image.mime as "image/png" | "image/jpeg" | "image/webp";
  return { keep: false, width, height, type };
}

/** The qualities a canvas encode is tried with, from the best, until the result is within the size. */
export const FIT_QUALITIES: readonly number[] = [0.92, 0.82, 0.7, 0.55];

/** The largest file the viewer shows as text; a larger one is saved. */
export const TEXT_VIEW_MAX_BYTES = 256 * 1024;

/** Documents that may be plain ASCII inside and are still not texts to read: they are saved, never shown as text. */
const DOCUMENT_EXTENSIONS = new Set([
  "pdf",
  "ps",
  "eps",
  "rtf",
  "doc",
  "docx",
  "odt",
  "xls",
  "xlsx",
  "ods",
  "ppt",
  "pptx",
  "odp",
  "epub",
  "zip",
  "gz",
  "tar",
  "svg",
]);

/**
 * The text of a sent file, when it is one the viewer can show: valid UTF-8, no NUL, at most `TEXT_VIEW_MAX_BYTES`,
 * and not a document by its name or its first bytes (a PDF can be ASCII from end to end). Anything else is
 * `undefined`: it is saved instead.
 */
export function textOfFile(bytes: Uint8Array, name: string): string | undefined {
  if (bytes.byteLength > TEXT_VIEW_MAX_BYTES) return undefined;
  const extension = /\.([A-Za-z0-9]+)$/.exec(name)?.[1]?.toLowerCase();
  if (extension !== undefined && DOCUMENT_EXTENSIONS.has(extension)) return undefined;
  if (new TextDecoder().decode(bytes.subarray(0, 5)) === "%PDF-") return undefined;
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
  return text.includes("\u0000") ? undefined : text.replace(/^﻿/, "");
}
