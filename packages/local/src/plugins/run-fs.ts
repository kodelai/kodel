/**
 * The node's look at a path of a run's working copy for a plugin (`ctx.run.*`, docs/plans/plugin_api_design.md,
 * "Paths"). The working copy is written by the run's agent, so any name on the way may be a symbolic link to `.git`,
 * to the person's home or to another run: no link is followed, on any component, and a name must be the name on disk
 * (on a file system that ignores case, `SRC/a.ts` is refused where `src/a.ts` is meant, so a rule matched on one
 * spelling never reaches a file of another).
 *
 * Node has no `openat`, so a look cannot rule out a folder swapped for a link right after it. The look refuses every
 * path a plugin may not use; the work itself is done inside the run's sandbox (`run-io.ts`), where a race the agent
 * wins reaches only what the agent may reach. `readRunFile` reads in the node's own process, and is used only where
 * the node has no sandbox and the agent the person's rights.
 */
import { constants } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import { KodelError } from "@kodel-ai/pipeline-core";

/** A path the node will not use: a link on the way, a folder that changed, a name that differs on disk. */
export class PathRefused extends Error {}

interface Seen {
  path: string;
  dev: number;
  ino: number;
}

const isMissing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

/** The name as the folder holds it; refused when it differs from the one asked (case), or is not there. */
async function exactName(dir: string, name: string): Promise<void> {
  const names = await readdir(dir);
  if (names.includes(name)) return;
  // A file system that keeps names decomposed (NFD) holds the same name in another form.
  if (names.some((n) => n.normalize("NFC") === name)) return;
  const other = names.find((n) => n.normalize("NFC").toLowerCase() === name.toLowerCase());
  throw new PathRefused(
    other === undefined
      ? `"${name}" is not a name in its folder`
      : `"${name}" differs in case from "${other}" on disk`,
  );
}

/**
 * The folders from `root` down to the parent of `rel`, each a real folder and no link; made when `create` is set and
 * they are missing. Returns the parent folder and what was seen, for the look after the work.
 */
async function walk(
  root: string,
  rel: string,
): Promise<{ dir: string; name: string; seen: Seen[] }> {
  const parts = rel.split("/");
  const name = parts.pop() as string;
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) throw new PathRefused("the working copy is not a folder");
  const seen: Seen[] = [{ path: root, dev: rootInfo.dev, ino: rootInfo.ino }];
  let dir = root;
  for (const part of parts) {
    const next = join(dir, part);
    const info = await lstat(next).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (info === undefined) throw new KodelError("FILE_NOT_FOUND", `${rel}: no such file`);
    await exactName(dir, part);
    if (info.isSymbolicLink()) {
      throw new PathRefused(`${parts.slice(0, seen.length).join("/")} is a symbolic link`);
    }
    if (!info.isDirectory()) throw new KodelError("FILE_NOT_FOUND", `${rel}: no such file`);
    seen.push({ path: next, dev: info.dev, ino: info.ino });
    dir = next;
  }
  return { dir, name, seen };
}

/** The folders on the way are still the ones the work began with. */
async function again(seen: readonly Seen[]): Promise<void> {
  for (const s of seen) {
    const info = await lstat(s.path).catch(() => undefined);
    if (!info || info.isSymbolicLink() || info.dev !== s.dev || info.ino !== s.ino) {
      throw new PathRefused("a folder on the way changed while the file was used");
    }
  }
}

export interface ReadResult {
  text: string;
  bytes: number;
}

/** Read a regular file of the working copy, at most `maxBytes`; undefined when it does not exist and `missing` is ok. */
export async function readRunFile(root: string, rel: string, maxBytes: number): Promise<Buffer> {
  const { dir, name, seen } = await walk(root, rel);
  const path = join(dir, name);
  const info = await lstat(path).catch((error: unknown) => {
    if (isMissing(error)) throw new KodelError("FILE_NOT_FOUND", `${rel}: no such file`);
    throw error;
  });
  if (info.isSymbolicLink()) throw new PathRefused(`${rel} is a symbolic link`);
  if (!info.isFile()) throw new PathRefused(`${rel} is not a regular file`);
  await exactName(dir, name);
  if (info.size > maxBytes) {
    throw new KodelError(
      "PLUGIN_RESPONSE_TOO_LARGE",
      `${rel} is ${info.size} bytes; a read answers at most ${maxBytes}`,
      undefined,
      { bytes: info.size, limit: maxBytes },
    );
  }
  // O_NONBLOCK: a FIFO put there after the look does not hold the node.
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) {
      throw new PathRefused(`${rel} changed while it was read`);
    }
    const buffer = Buffer.alloc(Math.min(opened.size, maxBytes + 1));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > maxBytes) {
      throw new KodelError(
        "PLUGIN_RESPONSE_TOO_LARGE",
        `${rel} grew past ${maxBytes} bytes while it was read`,
      );
    }
    await again(seen);
    return buffer.subarray(0, bytesRead);
  } finally {
    await handle.close();
  }
}

/**
 * Look at a path without touching a file: every folder that exists on the way is a real folder (no link) with its
 * name on disk; the file, when it exists, is a regular file. The work itself is then done where a race the agent wins
 * reaches only what the agent may reach (`run-io.ts`). A folder still missing ends the look: it is made there.
 */
export async function inspectRunPath(
  root: string,
  rel: string,
): Promise<{ exists: boolean; mode?: number }> {
  const parts = rel.split("/");
  const name = parts.pop() as string;
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) throw new PathRefused("the working copy is not a folder");
  let dir = root;
  for (const [i, part] of parts.entries()) {
    const next = join(dir, part);
    const info = await lstat(next).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (info === undefined) return { exists: false };
    await exactName(dir, part);
    if (info.isSymbolicLink()) {
      throw new PathRefused(`${parts.slice(0, i + 1).join("/")} is a symbolic link`);
    }
    if (!info.isDirectory()) {
      throw new PathRefused(`${parts.slice(0, i + 1).join("/")} is not a folder`);
    }
    dir = next;
  }
  const info = await lstat(join(dir, name)).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (info === undefined) return { exists: false };
  if (info.isSymbolicLink()) throw new PathRefused(`${rel} is a symbolic link`);
  if (!info.isFile()) throw new PathRefused(`${rel} is not a regular file`);
  await exactName(dir, name);
  return { exists: true, mode: info.mode & 0o777 };
}
