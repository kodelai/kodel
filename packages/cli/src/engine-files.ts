/**
 * What an engine is given of a file a person attached to a message (`docs/attachments.md`, "Files in a chat"). The
 * bytes come from the node's original, never from the agent's copy (the agent may have swapped that one), and what a
 * file is comes from its bytes, never from its name or the type the frame says. Each adapter turns the answer into its
 * own protocol; a file none of them can take goes as a line naming the agent's copy.
 */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { type EngineAttachment, imageSize, sniffImage } from "@kodel-ai/local";
import { CLAUDE_IMAGE_FIT } from "@kodel-ai/pipeline-core";

/** The image types the three engines take as images. */
export const ENGINE_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
]);
/** A larger image goes as a line naming its copy: an image an API refuses would stay in the conversation and fail every turn after. */
export const ENGINE_IMAGE_MAX_BYTES = CLAUDE_IMAGE_FIT.maxBytes;
/** The APIs take up to 8000 px a side; a larger picture goes as a path, though the window shrinks to 2000. */
export const ENGINE_IMAGE_MAX_SIDE = 8000;
/** A text file goes in the message up to this size; a larger one as a line naming its copy. */
export const ENGINE_TEXT_MAX_BYTES = 256 * 1024;
/** A PDF goes as a document up to this size (claude's API takes 32 MB a request, base64 a third larger). */
export const ENGINE_PDF_MAX_BYTES = 16 * 1024 * 1024;

export type EngineFileContent =
  | { kind: "image"; mime: string; bytes: Buffer }
  | { kind: "text"; text: string }
  | { kind: "pdf"; bytes: Buffer }
  /** Nothing the engine can be given in the message: the line names the agent's copy. */
  | { kind: "path" };

/** The node's original, opened without following a link, as a regular file of at most `max` bytes. */
async function readOriginalBytes(path: string, max: number): Promise<Buffer | undefined> {
  try {
    const handle = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    try {
      const info = await handle.stat();
      if (!info.isFile() || info.size > max) return undefined;
      return await handle.readFile();
    } finally {
      await handle.close();
    }
  } catch {
    return undefined;
  }
}

const PDF_MAGIC = Buffer.from("%PDF-");
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** An image of the type the frame names and of sides the APIs take; anything else is not one. */
function imageOf(bytes: Buffer, mime: string): EngineFileContent | undefined {
  if (!ENGINE_IMAGE_TYPES.has(mime) || bytes.length > ENGINE_IMAGE_MAX_BYTES) return undefined;
  if (`image/${sniffImage(bytes)}` !== mime) return undefined;
  const size = imageSize(bytes);
  if (
    size === undefined ||
    size.width <= 0 ||
    size.height <= 0 ||
    Math.max(size.width, size.height) > ENGINE_IMAGE_MAX_SIDE
  ) {
    return undefined;
  }
  return { kind: "image", mime, bytes };
}

/**
 * What the engine gets of one file: an image as an image, a PDF as a document, text (UTF-8 with no NUL, not blank) as
 * its words; anything else, and anything that cannot be read as it should, as a path. An agent with no tool to read
 * files (a manager of the node) sees a file only the first three ways.
 */
export async function readEngineFile(file: EngineAttachment): Promise<EngineFileContent> {
  const bytes = await readOriginalBytes(
    file.source,
    file.kind === "image" ? ENGINE_IMAGE_MAX_BYTES : ENGINE_PDF_MAX_BYTES,
  );
  if (bytes === undefined) return { kind: "path" };
  if (file.kind === "image") return imageOf(bytes, file.mime) ?? { kind: "path" };
  if (bytes.subarray(0, PDF_MAGIC.length).equals(PDF_MAGIC)) return { kind: "pdf", bytes };
  if (bytes.length > ENGINE_TEXT_MAX_BYTES || bytes.includes(0)) return { kind: "path" };
  let text: string;
  try {
    text = utf8.decode(bytes);
  } catch {
    return { kind: "path" };
  }
  return text.trim() === "" ? { kind: "path" } : { kind: "text", text };
}

/** The line of the message that names a file: its name, and the copy's path when the engine got nothing else of it. */
export const engineFileLine = (file: EngineAttachment, content: EngineFileContent): string =>
  content.kind === "path"
    ? `Attached: ${file.name} (file: ${file.copy})`
    : `Attached: ${file.name}`;

export const dataUrlOf = (mime: string, bytes: Buffer): string =>
  `data:${mime};base64,${bytes.toString("base64")}`;
