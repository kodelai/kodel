/**
 * The files of a start (`docs/automations.md`, "Artifacts"): written by the session's own server while the start goes
 * on, read by the node and by later starts of the same automation.
 *
 * The server runs outside the sandbox of the agent, so a path the agent names is opened here with the rights of the
 * person: only a plain file inside the session's working folder is taken, checked on the open file, and never one
 * that holds secrets by its name.
 */
import { createHash, randomBytes } from "node:crypto";
import { constants, realpathSync } from "node:fs";
import {
  appendFile,
  type FileHandle,
  lstat,
  mkdir,
  open,
  rename,
  rm,
  stat,
  statfs,
} from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { secretPathReason } from "@kodel-ai/pipeline-core";
import {
  type ArtifactRecord,
  artifactKindOf,
  artifactNameProblem,
  artifactRecordSchema,
  isTextKind,
  START_VERSION,
} from "@kodel-ai/pipeline-core/automations";
import { readLines, startDir } from "./store";

/** What stays free on the node's disk: a file that would leave less is refused. */
export const ARTIFACT_FREE_BYTES = 1024 * 1024 * 1024;
/** A text is redacted in pieces of about this size, cut where no secret is cut. */
const PIECE = 4 * 1024 * 1024;
const COPY = 1024 * 1024;

export class ArtifactError extends Error {}

const recordsFile = (dir: string): string => join(dir, "artifacts.jsonl");
const artifactIdOf = (name: string): string =>
  `f-${createHash("sha256").update(name).digest("hex").slice(0, 12)}`;

const decode = (raw: unknown) => {
  const read = artifactRecordSchema.safeParse(raw);
  return read.success && read.data.v === START_VERSION
    ? { ok: true as const, value: read.data }
    : { ok: false as const };
};

/** Every version of every file of a start, in the order they were written. */
export const readArtifactVersions = (
  base: string,
  automation: string,
  start: string,
): Promise<ArtifactRecord[]> => readLines(recordsFile(startDir(base, automation, start)), decode);

export interface ArtifactFile {
  /** The newest version. */
  latest: ArtifactRecord;
  /** The versions that can be read, oldest first: every one of a text, the newest of the rest. */
  versions: ArtifactRecord[];
}

export function artifactFiles(records: readonly ArtifactRecord[]): ArtifactFile[] {
  const byId = new Map<string, ArtifactRecord[]>();
  for (const record of records) byId.set(record.id, [...(byId.get(record.id) ?? []), record]);
  return [...byId.values()].map((versions) => {
    const latest = versions[versions.length - 1] as ArtifactRecord;
    return {
      latest,
      versions: isTextKind(latest.kind) ? versions.filter((v) => isTextKind(v.kind)) : [latest],
    };
  });
}

const blobFile = (dir: string, id: string, version: number): string =>
  join(dir, "artifacts", `${id}.${version}`);

/** The bytes of a version, opened; the caller closes it. */
export async function openArtifact(
  base: string,
  automation: string,
  start: string,
  record: ArtifactRecord,
): Promise<{ handle: FileHandle; bytes: number }> {
  const handle = await open(
    blobFile(startDir(base, automation, start), record.id, record.version),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  return { handle, bytes: (await handle.stat()).size };
}

/** The file an agent named, opened, once it is known to be a plain file inside `root`. */
async function openInside(
  root: string,
  path: string,
): Promise<{ handle: FileHandle; size: number }> {
  const refuse = (why: string): never => {
    throw new ArtifactError(`${path.slice(0, 200)}: ${why}`);
  };
  const top = realpathSync.native(root);
  let real: string;
  try {
    real = realpathSync.native(isAbsolute(path) ? path : resolve(top, path));
  } catch {
    return refuse("there is no such file");
  }
  const inside = relative(top, real);
  if (inside === "" || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    return refuse("only a file of the working folder can be kept: copy it there first");
  }
  const secret = secretPathReason(inside.split(sep).join("/"));
  if (secret !== undefined) return refuse(secret);
  // Non-blocking: a pipe put there must not hold the server.
  const handle = await open(
    real,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  ).catch(() => refuse("it cannot be opened"));
  try {
    const facts = await handle.stat();
    if (!facts.isFile()) refuse("it is not a file");
    // A second name of a file outside the folder would pass every check of the path.
    if (facts.nlink > 1)
      refuse("it has more than one name (a hard link): copy it to a new file first");
    // The folder is the agent's: what was opened must still be what that path names.
    const now = await lstat(real).catch(() => undefined);
    if (
      now === undefined ||
      now.ino !== facts.ino ||
      now.dev !== facts.dev ||
      realpathSync.native(real) !== real
    ) {
      refuse("it changed while it was read");
    }
    return { handle, size: facts.size };
  } catch (error) {
    await handle.close().catch(() => undefined);
    throw error;
  }
}

/** The bytes of a source one piece at a time. */
type Source = { size: number; read(at: number, length: number): Promise<Buffer> };

const sourceOf = (handle: FileHandle, size: number): Source => ({
  size,
  async read(at, length) {
    const buffer = Buffer.alloc(length);
    let got = 0;
    while (got < length) {
      const { bytesRead } = await handle.read(buffer, got, length - got, at + got);
      if (bytesRead === 0) break;
      got += bytesRead;
    }
    return buffer.subarray(0, got);
  },
});

const sourceOfText = (bytes: Buffer): Source => ({
  size: bytes.length,
  read: async (at, length) => bytes.subarray(at, at + length),
});

/** Whether the whole of it is UTF-8 text: no NUL, nothing that does not decode. */
async function isText(source: Source): Promise<boolean> {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    for (let at = 0; at < source.size; ) {
      const piece = await source.read(at, COPY);
      if (piece.length === 0) break;
      if (piece.includes(0)) return false;
      at += piece.length;
      decoder.decode(piece, { stream: at < source.size });
    }
    return true;
  } catch {
    return false;
  }
}

/** Where a piece of a long text may end so that no secret is cut: after a line, before a private key that goes on. */
function cutOf(text: string): number {
  const key = text.lastIndexOf("-----BEGIN ");
  if (key > 0 && text.indexOf("-----END ", key) < 0 && text.length - key < 256 * 1024) {
    const line = text.lastIndexOf("\n", key);
    return line < 0 ? key : line + 1;
  }
  const line = text.lastIndexOf("\n");
  if (line >= 0) return line + 1;
  const comma = Math.max(text.lastIndexOf(","), text.lastIndexOf(" "));
  return comma > 0 ? comma + 1 : text.length;
}

async function writeText(
  source: Source,
  out: FileHandle,
  redact: (text: string) => string,
): Promise<number> {
  const decoder = new TextDecoder("utf-8");
  let held = "";
  let written = 0;
  const put = async (text: string) => {
    const bytes = Buffer.from(redact(text));
    await out.write(bytes);
    written += bytes.length;
  };
  for (let at = 0; at < source.size; ) {
    const piece = await source.read(at, COPY);
    if (piece.length === 0) break;
    at += piece.length;
    held += decoder.decode(piece, { stream: at < source.size });
    if (held.length >= PIECE && at < source.size) {
      const cut = cutOf(held);
      await put(held.slice(0, cut));
      held = held.slice(cut);
    }
  }
  await put(held);
  return written;
}

async function writeBytes(source: Source, out: FileHandle): Promise<number> {
  let written = 0;
  while (written < source.size) {
    const piece = await source.read(written, COPY);
    if (piece.length === 0) break;
    await out.write(piece);
    written += piece.length;
  }
  return written;
}

export interface WriteArtifactInput {
  base: string;
  automation: string;
  start: string;
  name: string;
  from: { content: string } | { path: string; root: string };
  redact: (text: string) => string;
  now: number;
  /** The free bytes of the disk; read from the disk unless a test gives them. */
  freeBytes?: (dir: string) => Promise<number>;
}

const freeOf = async (dir: string): Promise<number> => {
  const facts = await statfs(dir);
  return facts.bavail * facts.bsize;
};

/** Keep a file. A name written again makes a new version. One call at a time a start (its server has one writer). */
export async function writeArtifact(input: WriteArtifactInput): Promise<ArtifactRecord> {
  const problem = artifactNameProblem(input.name);
  if (problem !== undefined) throw new ArtifactError(problem);
  const dir = startDir(input.base, input.automation, input.start);
  const secret = secretPathReason(input.name);
  if (secret !== undefined) throw new ArtifactError(secret);
  let handle: FileHandle | undefined;
  let source: Source;
  if ("content" in input.from) source = sourceOfText(Buffer.from(input.from.content));
  else {
    const opened = await openInside(input.from.root, input.from.path);
    handle = opened.handle;
    source = sourceOf(opened.handle, opened.size);
  }
  const id = artifactIdOf(input.name);
  await mkdir(join(dir, "artifacts"), { recursive: true, mode: 0o700 });
  const tmp = join(dir, "artifacts", `.new-${randomBytes(8).toString("hex")}`);
  try {
    if ((await (input.freeBytes ?? freeOf)(dir)) - source.size < ARTIFACT_FREE_BYTES) {
      throw new ArtifactError(
        "the disk of the node is almost full: the file was not kept. Say so in your summary",
      );
    }
    const text = await isText(source);
    const { kind, mime } = artifactKindOf(input.name, await source.read(0, 64), text);
    const out = await open(tmp, "wx", 0o600);
    let bytes: number;
    try {
      bytes = isTextKind(kind)
        ? await writeText(source, out, input.redact)
        : await writeBytes(source, out);
    } finally {
      await out.close();
    }
    const known = (await readArtifactVersions(input.base, input.automation, input.start)).filter(
      (r) => r.id === id,
    );
    const last = known[known.length - 1];
    const record: ArtifactRecord = {
      v: START_VERSION,
      id,
      name: input.name,
      version: (last?.version ?? 0) + 1,
      kind,
      mime,
      bytes,
      at: input.now,
    };
    await rename(tmp, blobFile(dir, id, record.version));
    await appendFile(recordsFile(dir), `${JSON.stringify(artifactRecordSchema.parse(record))}\n`, {
      mode: 0o600,
    });
    // Only a text keeps its versions.
    if (last !== undefined && !isTextKind(last.kind)) {
      await rm(blobFile(dir, id, last.version), { force: true });
    }
    return record;
  } finally {
    await handle?.close().catch(() => undefined);
    await rm(tmp, { force: true });
  }
}

/** The bytes the files of a start take on the disk. */
export async function artifactBytes(
  base: string,
  automation: string,
  start: string,
): Promise<number> {
  const dir = startDir(base, automation, start);
  let bytes = 0;
  for (const file of artifactFiles(await readArtifactVersions(base, automation, start))) {
    for (const record of file.versions) {
      bytes += await stat(blobFile(dir, record.id, record.version)).then(
        (facts) => facts.size,
        () => 0,
      );
    }
  }
  return bytes;
}
