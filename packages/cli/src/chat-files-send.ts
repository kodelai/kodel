/**
 * What a send does with the files a person attached (`docs/attachments.md`): the pending files the message names are
 * copied into the agent's folder, and the session gets their names, kinds and paths (its holder gives them to the engine,
 * also with the first turn of a conversation continued in a new session). A send that fails removes the
 * copies it made and leaves the files pending; one that succeeds marks them sent.
 */

import { join } from "node:path";
import {
  ChatFileError,
  type ChatFileOwner,
  ChatFileStore,
  copyForAgent,
  removeCopies,
  removeOwnerCopies,
} from "@kodel-ai/local";
import type { ChatFileDescriptor, SessionAttachment } from "@kodel-ai/pipeline-core";

/** The engines whose holders take a person's files with a message. */
export const ATTACHMENT_ENGINES: ReadonlySet<string> = new Set(["claude", "codex", "opencode"]);

export interface PreparedFiles {
  attachments: SessionAttachment[];
  /** The send did not happen: the copies are removed, the files stay pending. */
  undo(): Promise<void>;
  /** The send happened: the files are sent. */
  done(): Promise<void>;
}

/** `ChatFileError` code → what a client is told. */
export const chatFileStatus = (code: ChatFileError["code"]): number =>
  code === "too_large" ? 413 : code === "not_found" ? 404 : code === "bad_name" ? 400 : 409;

export async function prepareFiles(
  store: ChatFileStore,
  owner: ChatFileOwner,
  workdir: string,
  ids: readonly string[],
): Promise<PreparedFiles> {
  const pending = await store.resolve(owner, ids);
  const made: { id: string; name: string }[] = [];
  const attachments: SessionAttachment[] = [];
  const undo = async (): Promise<void> => {
    await removeCopies(workdir, owner, made).catch(() => undefined);
  };
  try {
    for (const file of pending) {
      const path = await copyForAgent(workdir, owner, file);
      made.push({ id: file.descriptor.id, name: file.descriptor.name });
      attachments.push({
        id: file.descriptor.id,
        name: file.descriptor.name,
        mime: file.descriptor.mime,
        kind: file.descriptor.kind,
        path,
        source: file.source,
      });
    }
  } catch (error) {
    await undo();
    throw error;
  }
  return {
    attachments,
    undo,
    done: () => store.markSent(owner, ids),
  };
}

export const viewOfFile = (d: ChatFileDescriptor) => ({
  id: d.id,
  name: d.name,
  mime: d.mime,
  size: d.size,
  kind: d.kind,
  created_at: d.created_at,
});
export type ChatFileView = ReturnType<typeof viewOfFile>;

export type AttachFailure = { ok: false; code: ChatFileError["code"]; reason: string };

/** What a route of the files a session's chat takes does, over one owner at a time. */
export interface ChatAttach {
  upload(
    id: string,
    name: string,
    body: AsyncIterable<Uint8Array>,
    opts: { declared?: number; signal?: AbortSignal },
  ): Promise<{ ok: true; attachment: ChatFileView } | AttachFailure>;
  list(id: string): Promise<{ ok: true; attachments: ChatFileView[] } | AttachFailure>;
  remove(id: string, att: string): Promise<{ ok: true } | AttachFailure>;
  /** A file this chat was given or will be, while the node keeps it: what the window shows in the feed or saves. */
  content(
    id: string,
    att: string,
  ): Promise<{ ok: true; mime: string; name: string; bytes: Buffer } | AttachFailure>;
}

/** The three actions over a store; `check` says whose files an id is, or why it has none (no such session, no support). */
export function chatAttach(
  storeOf: () => ChatFileStore | undefined,
  check: (id: string) => Promise<{ ok: true; owner: ChatFileOwner } | AttachFailure>,
): ChatAttach {
  const failed = (error: unknown): AttachFailure => {
    if (error instanceof ChatFileError)
      return { ok: false, code: error.code, reason: error.message };
    throw error;
  };
  const none: AttachFailure = {
    ok: false,
    code: "unsupported",
    reason: "this node keeps no attached files",
  };
  return {
    async upload(id, name, body, opts) {
      const store = storeOf();
      if (store === undefined) return none;
      const found = await check(id);
      if (!found.ok) return found;
      try {
        return {
          ok: true,
          attachment: viewOfFile(await store.upload(found.owner, name, body, opts)),
        };
      } catch (error) {
        return failed(error);
      }
    },
    async list(id) {
      const store = storeOf();
      if (store === undefined) return none;
      const found = await check(id);
      if (!found.ok) return found;
      return { ok: true, attachments: (await store.list(found.owner)).map(viewOfFile) };
    },
    async remove(id, att) {
      const store = storeOf();
      if (store === undefined) return none;
      const found = await check(id);
      if (!found.ok) return found;
      return (await store.remove(found.owner, att))
        ? { ok: true }
        : { ok: false, code: "not_found", reason: "there is no such file waiting to be sent" };
    },
    async content(id, att) {
      const store = storeOf();
      if (store === undefined) return none;
      const found = await check(id);
      if (!found.ok) return found;
      // A worker's chat shows the person's files and what the agent's tools showed them (`files.shared`).
      const file =
        (await store.content(found.owner, att)) ??
        (found.owner.kind === "worker"
          ? await store.content({ kind: "agent", wid: found.owner.wid }, att)
          : undefined);
      return file === undefined
        ? { ok: false, code: "not_found", reason: "the node keeps no such file any more" }
        : { ok: true, ...file };
    },
  };
}

/** A chat that takes no files: what a build or a stub with no store answers. */
export const NO_ATTACH: ChatAttach = {
  upload: async () => ({ ok: false, code: "unsupported", reason: "no files are attached here" }),
  list: async () => ({ ok: false, code: "unsupported", reason: "no files are attached here" }),
  remove: async () => ({ ok: false, code: "unsupported", reason: "no files are attached here" }),
  content: async () => ({ ok: false, code: "unsupported", reason: "no files are attached here" }),
};

/**
 * The files of a worker session that was removed (`agent rm`, `agent prune`): its originals at the node and the copies
 * in its working folder, unless another record still carries its name (the conversation goes on). A session of
 * another kind has none; a failure is not the removal's.
 */
export async function forgetSessionFiles(
  base: string,
  entry: { name?: string; cwd?: string } | undefined,
  /** The records that are left after the removal: a continued conversation keeps the name of the one it continues. */
  remaining: readonly { name?: string }[],
): Promise<void> {
  const name = entry?.name;
  if (name === undefined || !name.startsWith("kx-")) return;
  if (remaining.some((other) => other.name === name)) return;
  const wid = name.slice(3);
  try {
    await new ChatFileStore({ root: join(base, "chat-files") }).removeSession(wid);
    if (entry?.cwd !== undefined) {
      await removeOwnerCopies(entry.cwd, { kind: "worker", project: "-", wid });
    }
  } catch {
    // A name that is no session's, or a folder gone: the sweep takes what is left.
  }
}
