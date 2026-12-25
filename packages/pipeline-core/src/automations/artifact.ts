/**
 * The files a start leaves behind: any kind, no limit of kodel's on their size, number or age. The node decides what
 * a file is from its bytes and its name, never the agent. A text is redacted and has versions the person can read; the
 * rest is kept as it is and only saved, except a picture or a video, which the window can show.
 */
import { z } from "zod/v3";

export const ARTIFACT_NAME_MAX = 100;
export const ARTIFACT_ID = /^f-[0-9a-f]{12}$/;

/** Why a file cannot have this name; nothing when it can. */
export function artifactNameProblem(name: string): string | undefined {
  if (name.length === 0 || name.length > ARTIFACT_NAME_MAX) {
    return `a name is 1 to ${ARTIFACT_NAME_MAX} characters`;
  }
  // biome-ignore lint/suspicious/noControlCharactersInRegex: these are the characters refused
  if (/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069/\\:*?"<>|]/.test(name)) {
    return 'a name has none of / \\ : * ? " < > | and no control characters';
  }
  if (name.startsWith(".") || name.startsWith(" ") || /[. ]$/.test(name)) {
    return "a name does not begin with a dot or a space, nor end with one";
  }
  return undefined;
}

export const ARTIFACT_KINDS = [
  "markdown",
  "code",
  "log",
  "csv",
  "text",
  "image",
  "video",
  "pdf",
  "archive",
  "file",
] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];
/** The kinds kept as text: redacted, readable in the window, with versions. */
export const isTextKind = (kind: ArtifactKind): boolean =>
  kind === "markdown" || kind === "code" || kind === "log" || kind === "csv" || kind === "text";

export const artifactRecordSchema = z
  .object({
    v: z.number().int().positive(),
    /** The same for every version of a name. */
    id: z.string().regex(ARTIFACT_ID),
    name: z.string().max(ARTIFACT_NAME_MAX),
    version: z.number().int().positive(),
    kind: z.enum(ARTIFACT_KINDS),
    mime: z.string().max(100),
    bytes: z.number().int().nonnegative(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type ArtifactRecord = z.infer<typeof artifactRecordSchema>;

const extensionOf = (name: string): string => {
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
};

const starts = (bytes: Uint8Array, ...want: number[]): boolean =>
  want.every((b, i) => bytes[i] === b);
const ascii = (bytes: Uint8Array, from: number, text: string): boolean =>
  [...text].every((c, i) => bytes[from + i] === c.charCodeAt(0));

const ARCHIVES = new Set(["zip", "gz", "tgz", "bz2", "xz", "zst", "7z", "rar", "tar"]);

/**
 * What a file is, by its first bytes. `text` says whether the whole file is UTF-8 text (the caller read it all); a
 * picture's and a video's bytes come first, so a name never makes one.
 */
export function artifactKindOf(
  name: string,
  head: Uint8Array,
  text: boolean,
): { kind: ArtifactKind; mime: string } {
  if (starts(head, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a))
    return { kind: "image", mime: "image/png" };
  if (starts(head, 0xff, 0xd8, 0xff)) return { kind: "image", mime: "image/jpeg" };
  if (ascii(head, 0, "GIF87a") || ascii(head, 0, "GIF89a"))
    return { kind: "image", mime: "image/gif" };
  if (ascii(head, 0, "RIFF") && ascii(head, 8, "WEBP"))
    return { kind: "image", mime: "image/webp" };
  if (starts(head, 0x1a, 0x45, 0xdf, 0xa3) && extensionOf(name) === "webm")
    return { kind: "video", mime: "video/webm" };
  if (ascii(head, 4, "ftyp") && extensionOf(name) === "mp4")
    return { kind: "video", mime: "video/mp4" };
  if (ascii(head, 0, "%PDF-")) return { kind: "pdf", mime: "application/pdf" };
  const extension = extensionOf(name);
  if (!text) {
    const archive =
      ARCHIVES.has(extension) ||
      starts(head, 0x1f, 0x8b) ||
      (ascii(head, 0, "PK") && ["", "zip"].includes(extension));
    return archive
      ? { kind: "archive", mime: "application/octet-stream" }
      : { kind: "file", mime: "application/octet-stream" };
  }
  const mime = "text/plain; charset=utf-8";
  if (extension === "md" || extension === "markdown") return { kind: "markdown", mime };
  if (extension === "log") return { kind: "log", mime };
  if (extension === "csv" || extension === "tsv") return { kind: "csv", mime };
  if (extension === "txt" || extension === "") return { kind: "text", mime };
  return { kind: "code", mime };
}
