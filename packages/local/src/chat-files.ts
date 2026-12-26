/**
 * Files a person attaches to a message to an agent in a chat: the originals the node keeps (outside any folder an
 * agent writes to) and the copy it puts into the agent's working folder when the message is sent.
 *
 * The agent's folder is the agent's: a link it plants, or a folder it swaps for one, must never make the node write,
 * read or delete anything outside that folder. So the node makes the folders one component at a time without
 * following links, makes the copy with `O_EXCL` under a name it chose, and removes only what it still finds as a file
 * of its own at the place it made it.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import {
  copyFile,
  type FileHandle,
  link,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { join, sep } from "node:path";
import {
  CHAT_FILE_MAX_BYTES,
  CHAT_FILE_PENDING_TTL_MS,
  CHAT_FILE_SENT_TTL_MS,
  CHAT_FILES_PENDING_BYTES,
  CHAT_FILES_PENDING_MAX,
  CHAT_FILES_PER_MESSAGE,
  CHAT_IMAGE_MIMES,
  type ChatFileDescriptor,
  chatFileName,
  decodeChatFileDescriptor,
  encodeChatFileDescriptor,
  isSafeRelativePath,
} from "@kodel-ai/pipeline-core";
import { sniffImage } from "./attachments";
import { realPath } from "./real-path";

/** Whose files these are: a worker session of a project, or a conversation with a manager. */
export type ChatFileOwner =
  | { kind: "worker"; project: string; wid: string }
  | { kind: "manager"; conversation: string }
  /** The first message of a session that is not started yet: a random id the window made (`DRAFT_ID`). */
  | { kind: "draft"; draft: string }
  /** What the agent's tools of a worker session showed the person (`files.shared`), whichever project it is of. */
  | { kind: "agent"; wid: string };

/** A draft's id: 32 hex digits, made by the window for the composer of a new session. */
export const DRAFT_ID = /^[0-9a-f]{32}$/;
/** The folder of the drafts: a name no project id can have, so a sweep never takes it for one. */
const DRAFTS = ".drafts";
/** The folder of the agents' files, by session: a name no project id can have either. */
const AGENTS = ".agents";
/** What one session's tools may show the person, in all (each file under the 20 MB of any). */
const AGENT_FILES_MAX = 200;
const AGENT_FILES_BYTES = 500 * 1024 * 1024;

export type ChatFileCode =
  | "too_large"
  | "too_many"
  | "bad_name"
  | "not_found"
  | "unsupported"
  | "aborted";

export class ChatFileError extends Error {
  constructor(
    readonly code: ChatFileCode,
    message: string,
  ) {
    super(message);
    this.name = "ChatFileError";
  }
}

const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const ID = /^[0-9a-f]{32}$/;
/** The folder under a working folder where copies are put. Its name differs from the run attachments' on purpose. */
export const AGENT_COPY_FOLDER = ".kodel/chat-files";
/** How long a file may wait for its record before it is taken for a leftover. */
const ORPHAN_MS = 60_000;

const part = (value: string): string => {
  if (!PART.test(value) || value.includes("..")) {
    throw new ChatFileError("not_found", "there is no such session");
  }
  return value;
};

/** The folder of an owner's name inside the agent's folder for copies, and in the node's. */
export const ownerFolder = (owner: ChatFileOwner): string =>
  owner.kind === "worker" || owner.kind === "agent"
    ? part(owner.wid)
    : owner.kind === "manager"
      ? part(owner.conversation)
      : draftPart(owner.draft);

const draftPart = (draft: string): string => {
  if (!DRAFT_ID.test(draft)) throw new ChatFileError("not_found", "there is no such draft");
  return draft;
};

const ownerDir = (root: string, owner: ChatFileOwner): string =>
  owner.kind === "worker"
    ? join(root, part(owner.project), part(owner.wid))
    : owner.kind === "manager"
      ? join(root, "managers", part(owner.conversation))
      : owner.kind === "agent"
        ? join(root, AGENTS, part(owner.wid))
        : join(root, DRAFTS, draftPart(owner.draft));

export interface PendingFile {
  descriptor: ChatFileDescriptor;
  /** The node's original. */
  source: string;
}

export interface ChatFileStoreOptions {
  /** `<state base>/chat-files`. */
  root: string;
  now?: () => number;
}

const identityOk = (a: { dev: number; ino: number }, b: { dev: number; ino: number }) =>
  a.dev === b.dev && a.ino === b.ino;

export class ChatFileStore {
  private readonly root: string;
  private readonly now: () => number;

  constructor(options: ChatFileStoreOptions) {
    this.root = options.root;
    this.now = options.now ?? Date.now;
  }

  /**
   * Keeps what `body` yields as a pending file. The size is counted as it comes (a client's length is no promise), and
   * a body that ends early, or is aborted, leaves nothing. The type is found from the first bytes, never the name.
   */
  async upload(
    owner: ChatFileOwner,
    rawName: string,
    body: AsyncIterable<Uint8Array>,
    opts: { declared?: number; signal?: AbortSignal } = {},
  ): Promise<ChatFileDescriptor> {
    const name = chatFileName(rawName);
    if (name === undefined) throw new ChatFileError("bad_name", "the file has no usable name");
    if (opts.declared !== undefined && opts.declared > CHAT_FILE_MAX_BYTES) {
      throw new ChatFileError("too_large", "the file is larger than 20 MB");
    }
    const dir = ownerDir(this.root, owner);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const pending = await this.pendingOf(dir);
    if (pending.length >= CHAT_FILES_PENDING_MAX) {
      throw new ChatFileError("too_many", "too many files wait to be sent: send or remove some");
    }
    const held = pending.reduce((sum, p) => sum + p.size, 0);
    if (held + (opts.declared ?? 0) > CHAT_FILES_PENDING_BYTES) {
      throw new ChatFileError("too_large", "the files that wait to be sent are too large together");
    }
    const id = randomBytes(16).toString("hex");
    const temp = join(dir, `.tmp-${id}`);
    const file = await open(temp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    let size = 0;
    let head = Buffer.alloc(0);
    try {
      for await (const chunk of body) {
        if (opts.signal?.aborted) throw new ChatFileError("aborted", "the upload was cancelled");
        size += chunk.length;
        if (size > CHAT_FILE_MAX_BYTES) {
          throw new ChatFileError("too_large", "the file is larger than 20 MB");
        }
        if (held + size > CHAT_FILES_PENDING_BYTES) {
          throw new ChatFileError(
            "too_large",
            "the files that wait to be sent are too large together",
          );
        }
        if (head.length < 16) head = Buffer.concat([head, chunk.subarray(0, 16 - head.length)]);
        await file.write(chunk);
      }
      if (opts.signal?.aborted) throw new ChatFileError("aborted", "the upload was cancelled");
      await file.close();
    } catch (error) {
      await file.close().catch(() => undefined);
      await rm(temp, { force: true });
      throw error;
    }
    const type = sniffImage(head);
    const descriptor: ChatFileDescriptor = {
      v: 1,
      id,
      name,
      mime: type === undefined ? "application/octet-stream" : `image/${type}`,
      size,
      kind: type === undefined ? "file" : "image",
      created_at: this.now(),
    };
    // The file goes first: a record with no file beside it is dropped by `expire`, so a list that runs between the two
    // writes must not find a record whose file is not there yet.
    try {
      await rename(temp, join(dir, `${id}.bin`));
      await this.writeDescriptor(dir, descriptor);
    } catch (error) {
      await rm(temp, { force: true });
      await this.drop(dir, id);
      throw error;
    }
    return descriptor;
  }

  /**
   * A file the agent's tools show the person (`files.shared`): kept as sent at once, for the sent period, under the
   * same limits as a person's (20 MB) and found the same way by its bytes, never its name.
   */
  async keep(
    owner: ChatFileOwner,
    rawName: string,
    bytes: Uint8Array,
  ): Promise<ChatFileDescriptor> {
    // An agent's tools cannot fill the node's disk: a session keeps so many files, so many bytes.
    const dir = ownerDir(this.root, owner);
    let count = 0;
    let held = 0;
    for (const entry of await readdir(dir).catch(() => [] as string[])) {
      if (!entry.endsWith(".bin")) continue;
      count += 1;
      held += (await stat(join(dir, entry)).catch(() => undefined))?.size ?? 0;
    }
    if (count >= AGENT_FILES_MAX) {
      throw new ChatFileError("too_many", `a session keeps at most ${AGENT_FILES_MAX} shown files`);
    }
    if (held + bytes.length > AGENT_FILES_BYTES) {
      throw new ChatFileError(
        "too_large",
        "the shown files of this session are too large together",
      );
    }
    const descriptor = await this.upload(
      owner,
      rawName,
      (async function* () {
        yield bytes;
      })(),
      { declared: bytes.length },
    );
    const sent = { ...descriptor, sent_at: this.now() };
    await this.writeDescriptor(ownerDir(this.root, owner), sent);
    return sent;
  }

  /** The files of an owner that wait to be sent, oldest first; the expired ones are removed on the way. */
  async list(owner: ChatFileOwner): Promise<ChatFileDescriptor[]> {
    const dir = ownerDir(this.root, owner);
    await this.expire(dir);
    return await this.pendingOf(dir);
  }

  /** A pending file taken back by its person. */
  async remove(owner: ChatFileOwner, id: string): Promise<boolean> {
    if (!ID.test(id)) return false;
    const dir = ownerDir(this.root, owner);
    const found = await this.read(dir, id);
    if (found === undefined || found.sent_at !== undefined) return false;
    await this.drop(dir, id);
    return true;
  }

  /** The files a message names. Refused: more than five, an id twice, one that is not this owner's or is gone. */
  async resolve(owner: ChatFileOwner, ids: readonly string[]): Promise<PendingFile[]> {
    if (ids.length > CHAT_FILES_PER_MESSAGE) {
      throw new ChatFileError("too_many", "a message takes at most 5 files");
    }
    if (new Set(ids).size !== ids.length) {
      throw new ChatFileError("not_found", "a file is named twice");
    }
    const dir = ownerDir(this.root, owner);
    await this.expire(dir);
    const out: PendingFile[] = [];
    for (const id of ids) {
      const descriptor = ID.test(id) ? await this.read(dir, id) : undefined;
      if (descriptor === undefined || descriptor.sent_at !== undefined) {
        throw new ChatFileError("not_found", "an attached file is gone or was sent already");
      }
      out.push({ descriptor, source: join(dir, `${id}.bin`) });
    }
    return out;
  }

  /**
   * The original of a file of this owner's, waiting or sent, for the window to show or save while the node keeps it:
   * its bytes, its name and the type they are served as. An image is served as its own type only when its record and
   * its bytes agree; every other file as `application/octet-stream`, so nothing the person sent is ever run by the
   * window. Gone or past its time: none.
   */
  async content(
    owner: ChatFileOwner,
    id: string,
  ): Promise<{ mime: string; name: string; bytes: Buffer } | undefined> {
    if (!ID.test(id)) return undefined;
    const dir = ownerDir(this.root, owner);
    const found = await this.read(dir, id);
    if (found === undefined) return undefined;
    const limit = found.sent_at === undefined ? CHAT_FILE_PENDING_TTL_MS : CHAT_FILE_SENT_TTL_MS;
    if (this.now() - (found.sent_at ?? found.created_at) > limit) return undefined;
    let handle: FileHandle | undefined;
    try {
      handle = await open(join(dir, `${id}.bin`), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const info = await handle.stat();
      if (!info.isFile() || info.size > CHAT_FILE_MAX_BYTES) return undefined;
      const bytes = await handle.readFile();
      if (found.kind !== "image")
        return { mime: "application/octet-stream", name: found.name, bytes };
      const mime = `image/${sniffImage(bytes)}`;
      return (CHAT_IMAGE_MIMES as readonly string[]).includes(mime) && mime === found.mime
        ? { mime, name: found.name, bytes }
        : undefined;
    } catch {
      return undefined;
    } finally {
      await handle?.close();
    }
  }

  /** The files are given to the agent: they stop waiting, and their originals are kept for the sent period. */
  async markSent(owner: ChatFileOwner, ids: readonly string[]): Promise<void> {
    const dir = ownerDir(this.root, owner);
    for (const id of ids) {
      const found = await this.read(dir, id);
      if (found !== undefined) await this.writeDescriptor(dir, { ...found, sent_at: this.now() });
    }
  }

  /**
   * The files of a draft, given to the session its message started (`from` the draft, `to` the new session): each
   * file is linked under the new owner with its record, so the window shows and saves it there, while the draft's own
   * stays where the session's holder reads it and goes with the draft's sweep. A file system that links nothing gets
   * a copy. Refused, before anything is made, when one of them is not the draft's.
   */
  async share(from: ChatFileOwner, to: ChatFileOwner, ids: readonly string[]): Promise<void> {
    const source = ownerDir(this.root, from);
    const target = ownerDir(this.root, to);
    const found: ChatFileDescriptor[] = [];
    for (const id of ids) {
      const descriptor = ID.test(id) ? await this.read(source, id) : undefined;
      if (descriptor === undefined) {
        throw new ChatFileError("not_found", "an attached file is gone");
      }
      found.push(descriptor);
    }
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (const descriptor of found) {
      const bin = `${descriptor.id}.bin`;
      await rm(join(target, bin), { force: true });
      await link(join(source, bin), join(target, bin)).catch(() =>
        copyFile(join(source, bin), join(target, bin)),
      );
      // the bytes first: a record never names a file that is not beside it
      await this.writeDescriptor(target, descriptor);
    }
  }

  /** Everything of an owner: its session or conversation is gone. */
  async removeOwner(owner: ChatFileOwner): Promise<void> {
    await rm(ownerDir(this.root, owner), { recursive: true, force: true });
  }

  /** Everything of a worker session in whichever project it was (the session is removed, and its project is not known). */
  async removeSession(wid: string): Promise<void> {
    const folder = part(wid);
    for (const first of await readdir(this.root).catch(() => [] as string[])) {
      if (first === "managers" || !PART.test(first)) continue;
      await rm(join(this.root, first, folder), { recursive: true, force: true });
    }
    await rm(join(this.root, AGENTS, folder), { recursive: true, force: true });
  }

  /** Everything of a project (`project rm`). */
  async removeProject(project: string): Promise<void> {
    await rm(join(this.root, part(project)), { recursive: true, force: true });
  }

  /**
   * Removes the pending files past their hour and the sent ones past their week, and every owner folder `alive`
   * does not name (the session went while the node did not run). Leftover temporary files go too.
   */
  async sweep(alive?: (owner: ChatFileOwner) => boolean | Promise<boolean>): Promise<void> {
    const projects = await readdir(this.root).catch(() => [] as string[]);
    // a draft lives an hour, as a file that waits does: nothing else keeps it
    for (const draft of await readdir(join(this.root, DRAFTS)).catch(() => [] as string[])) {
      if (!DRAFT_ID.test(draft)) continue;
      const dir = join(this.root, DRAFTS, draft);
      // its holder reads a sent file at the first turn; the session keeps its own link to it
      await this.expire(dir, CHAT_FILE_PENDING_TTL_MS);
      await rmdir(dir).catch(() => undefined);
    }
    // what an agent showed lives as long as what a person sent, and goes with its session
    for (const wid of await readdir(join(this.root, AGENTS)).catch(() => [] as string[])) {
      if (!PART.test(wid)) continue;
      const dir = join(this.root, AGENTS, wid);
      if (alive !== undefined && !(await alive({ kind: "agent", wid }))) {
        await rm(dir, { recursive: true, force: true });
        continue;
      }
      await this.expire(dir);
      await rmdir(dir).catch(() => undefined);
    }
    for (const first of projects) {
      const base = join(this.root, first);
      const owners = await readdir(base).catch(() => [] as string[]);
      for (const second of owners) {
        const owner: ChatFileOwner =
          first === "managers"
            ? { kind: "manager", conversation: second }
            : { kind: "worker", project: first, wid: second };
        if (!PART.test(second) || !PART.test(first)) continue;
        if (alive !== undefined && !(await alive(owner))) {
          await rm(join(base, second), { recursive: true, force: true });
          continue;
        }
        await this.expire(join(base, second));
      }
    }
  }

  /** `sentTtl`: how long a sent file is kept; a session's for a week, a draft's no longer than one that waits. */
  private async expire(dir: string, sentTtl = CHAT_FILE_SENT_TTL_MS): Promise<void> {
    const names = await readdir(dir).catch(() => [] as string[]);
    const now = this.now();
    for (const entry of names) {
      if (entry.startsWith(".tmp-")) {
        const info = await stat(join(dir, entry)).catch(() => undefined);
        if (info !== undefined && now - info.mtimeMs > CHAT_FILE_PENDING_TTL_MS) {
          await rm(join(dir, entry), { force: true });
        }
        continue;
      }
      if (entry.endsWith(".bin")) {
        // A file whose record never came (the node stopped between the two writes).
        const id = entry.slice(0, -4);
        if (names.includes(`${id}.json`)) continue;
        const info = await stat(join(dir, entry)).catch(() => undefined);
        if (info !== undefined && now - info.mtimeMs > ORPHAN_MS)
          await rm(join(dir, entry), { force: true });
        continue;
      }
      if (!entry.endsWith(".json")) continue;
      const id = entry.slice(0, -5);
      const found = await this.read(dir, id);
      if (found === undefined) {
        await this.drop(dir, id);
        continue;
      }
      const limit = found.sent_at === undefined ? CHAT_FILE_PENDING_TTL_MS : sentTtl;
      if (now - (found.sent_at ?? found.created_at) > limit) await this.drop(dir, id);
    }
  }

  private async pendingOf(dir: string): Promise<ChatFileDescriptor[]> {
    const names = await readdir(dir).catch(() => [] as string[]);
    const out: ChatFileDescriptor[] = [];
    for (const entry of names) {
      if (!entry.endsWith(".json")) continue;
      const found = await this.read(dir, entry.slice(0, -5));
      if (found !== undefined && found.sent_at === undefined) out.push(found);
    }
    return out.sort((a, b) => a.created_at - b.created_at || a.id.localeCompare(b.id));
  }

  private async read(dir: string, id: string): Promise<ChatFileDescriptor | undefined> {
    if (!ID.test(id)) return undefined;
    try {
      const text = await readFile(join(dir, `${id}.json`), "utf8");
      const decoded = decodeChatFileDescriptor(text);
      if (!decoded.ok || decoded.descriptor.id !== id) return undefined;
      // A record with no file beside it is not a file.
      await stat(join(dir, `${id}.bin`));
      return decoded.descriptor;
    } catch {
      return undefined;
    }
  }

  private async writeDescriptor(dir: string, descriptor: ChatFileDescriptor): Promise<void> {
    const target = join(dir, `${descriptor.id}.json`);
    const temp = join(dir, `.tmp-${descriptor.id}-${randomBytes(4).toString("hex")}.json`);
    await writeFile(temp, encodeChatFileDescriptor(descriptor), { mode: 0o600 });
    await rename(temp, target);
  }

  private async drop(dir: string, id: string): Promise<void> {
    await rm(join(dir, `${id}.json`), { force: true });
    await rm(join(dir, `${id}.bin`), { force: true });
  }
}

// ── the copy in the agent's folder ───────────────────────────────────────────

/** Tests step in between the folders and the file, where an agent would swap one for a link. */
export interface CopyHooks {
  afterFolders?(folder: string): void | Promise<void>;
}

interface Folder {
  path: string;
  dev: number;
  ino: number;
}

/**
 * Makes `workdir/.kodel/chat-files/<owner>/<id>` one component at a time: each must be a real folder (not a link)
 * the node made or found, and its identity is kept so that a swap is noticed after.
 */
async function folderChain(workdir: string, parts: readonly string[]): Promise<Folder[]> {
  const root = await realPath(workdir);
  const rootInfo = await stat(root);
  const chain: Folder[] = [{ path: root, dev: rootInfo.dev, ino: rootInfo.ino }];
  let at = root;
  for (const name of parts) {
    at = join(at, name);
    try {
      await mkdir(at, { mode: 0o755 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const info = await lstat(at);
    if (!info.isDirectory()) {
      throw new ChatFileError("unsupported", "the agent's folder for files is not a real folder");
    }
    chain.push({ path: at, dev: info.dev, ino: info.ino });
  }
  return chain;
}

async function chainHolds(chain: readonly Folder[], workdir: string): Promise<boolean> {
  const root = await realPath(workdir);
  for (const folder of chain) {
    const info = await lstat(folder.path).catch(() => undefined);
    if (info === undefined || !info.isDirectory() || !identityOk(info, folder)) return false;
    const real = await realPath(folder.path).catch(() => undefined);
    if (real !== folder.path || !(real === root || real.startsWith(`${root}${sep}`))) return false;
  }
  return true;
}

/**
 * Copies an original into the agent's folder. Returns the path below `.kodel/chat-files`. Nothing outside `workdir`
 * is written whatever the agent planted: a link or a swapped folder refuses the copy, and what was made is removed.
 */
export async function copyForAgent(
  workdir: string,
  owner: ChatFileOwner,
  file: PendingFile,
  hooks: CopyHooks = {},
): Promise<string> {
  const name = file.descriptor.name;
  const relative = `${ownerFolder(owner)}/${file.descriptor.id}/${name}`;
  if (!isSafeRelativePath(relative)) throw new ChatFileError("bad_name", "the name is not usable");
  const parts = [".kodel", "chat-files", ownerFolder(owner), file.descriptor.id];
  const chain = await folderChain(workdir, parts);
  const folder = chain[chain.length - 1] as Folder;
  const changed = () =>
    new ChatFileError("unsupported", "the agent's folder for files changed during the copy");
  await hooks.afterFolders?.(folder.path);
  // Node has no `openat`: the folders are checked right before each file is made and right after, so a swap is
  // refused and what was made is removed. A swap in the instant between a check and an open is narrowed, not closed.
  if (!(await chainHolds(chain, workdir))) {
    await rmdir(folder.path).catch(() => undefined);
    throw changed();
  }
  // The folder of copies keeps git from showing them: its own ignore file, made only if it is not there.
  const ignore = join(chain[2]?.path ?? folder.path, ".gitignore");
  try {
    const made = await open(
      ignore,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o644,
    );
    try {
      await made.writeFile("*\n");
    } catch (error) {
      // An empty ignore file would stay and the next copy would trust it.
      if (await chainHolds(chain, workdir)) await unlink(ignore).catch(() => undefined);
      throw error;
    } finally {
      await made.close().catch(() => undefined);
    }
    // After a swap the path no longer names the file just made, so nothing is removed by it: the file left behind
    // holds only `*`.
    if (!(await chainHolds(chain, workdir))) throw changed();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  if (!(await chainHolds(chain, workdir))) {
    await rmdir(folder.path).catch(() => undefined);
    throw changed();
  }
  const target = join(folder.path, name);
  let out: FileHandle | undefined;
  let source: FileHandle | undefined;
  let made = false;
  try {
    out = await open(
      target,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o644,
    );
    made = true;
    source = await open(file.source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const buffer = Buffer.alloc(64 * 1024);
    for (;;) {
      const { bytesRead } = await source.read(buffer, 0, buffer.length, null);
      if (bytesRead === 0) break;
      await out.write(buffer, 0, bytesRead);
    }
    await out.close();
    out = undefined;
    // After the write: the place must still be the one made first, and the file one with a single link.
    const info = await lstat(target);
    if (!info.isFile() || info.nlink !== 1 || !(await chainHolds(chain, workdir))) {
      throw new ChatFileError("unsupported", "the copy was swapped while it was made");
    }
  } catch (error) {
    await out?.close().catch(() => undefined);
    // Only what this call made, and only where the folders are still the ones it made: after a swap the place is the
    // agent's, and what was written lies in the folder that was moved away.
    if (made && (await chainHolds(chain, workdir))) {
      await unlink(target).catch(() => undefined);
      await rmdir(folder.path).catch(() => undefined);
    }
    throw error;
  } finally {
    await source?.close().catch(() => undefined);
  }
  return relative;
}

/**
 * The folders `workdir/.kodel/chat-files/<owner>[/<id>]` as they are, none made: each must be a real folder (no link)
 * inside `workdir`. `undefined` when one is missing or is not.
 */
async function existingChain(
  workdir: string,
  parts: readonly string[],
): Promise<Folder[] | undefined> {
  const root = await realPath(workdir).catch(() => undefined);
  if (root === undefined) return undefined;
  const rootInfo = await stat(root).catch(() => undefined);
  if (rootInfo === undefined) return undefined;
  const chain: Folder[] = [{ path: root, dev: rootInfo.dev, ino: rootInfo.ino }];
  let at = root;
  for (const name of parts) {
    at = join(at, name);
    const info = await lstat(at).catch(() => undefined);
    if (info === undefined || !info.isDirectory()) return undefined;
    chain.push({ path: at, dev: info.dev, ino: info.ino });
  }
  return (await chainHolds(chain, workdir)) ? chain : undefined;
}

/**
 * Removes the copies of the files `ids` under `workdir`: only a regular file at the place the node made it, below
 * folders that are real folders inside `workdir`, and only while those folders are the same ones (device and inode)
 * right before each removal. A link or a folder that is not what was made is left alone.
 */
export async function removeCopies(
  workdir: string,
  owner: ChatFileOwner,
  files: readonly { id: string; name: string }[],
): Promise<void> {
  for (const file of files) {
    const parts = [".kodel", "chat-files", ownerFolder(owner), file.id];
    const chain = await existingChain(workdir, parts);
    if (chain === undefined) continue;
    const folder = chain[chain.length - 1] as Folder;
    const target = join(folder.path, file.name);
    const info = await lstat(target).catch(() => undefined);
    if (info?.isFile() === true && (await chainHolds(chain, workdir))) {
      await unlink(target).catch(() => undefined);
    }
    if (await chainHolds(chain, workdir)) await rmdir(folder.path).catch(() => undefined);
  }
}

/**
 * Everything the node put in a working folder for an owner (its session is gone). Links are never followed, and the
 * folders are checked right before the removal.
 */
export async function removeOwnerCopies(workdir: string, owner: ChatFileOwner): Promise<void> {
  const chain = await existingChain(workdir, [".kodel", "chat-files", ownerFolder(owner)]);
  if (chain === undefined) return;
  const base = (chain[chain.length - 1] as Folder).path;
  if (await chainHolds(chain, workdir)) await rm(base, { recursive: true, force: true });
}

/**
 * Removes the copies in a working folder that are older than `maxAgeMs` (the manager's folder, which no session's end
 * takes away). Only folders of the node's own making are looked at, each checked right before it goes.
 */
export async function sweepCopies(
  workdir: string,
  now: number,
  maxAgeMs: number = CHAT_FILE_SENT_TTL_MS,
): Promise<void> {
  const base = await existingChain(workdir, [".kodel", "chat-files"]);
  if (base === undefined) return;
  const basePath = (base[base.length - 1] as Folder).path;
  for (const owner of await readdir(basePath).catch(() => [] as string[])) {
    if (!PART.test(owner)) continue;
    for (const id of await readdir(join(basePath, owner)).catch(() => [] as string[])) {
      if (!ID.test(id)) continue;
      const chain = await existingChain(workdir, [".kodel", "chat-files", owner, id]);
      if (chain === undefined) continue;
      const folder = chain[chain.length - 1] as Folder;
      const info = await lstat(folder.path).catch(() => undefined);
      if (info === undefined || now - info.mtimeMs <= maxAgeMs) continue;
      if (await chainHolds(chain, workdir)) {
        await rm(folder.path, { recursive: true, force: true });
      }
    }
  }
}
