/**
 * Files of a run's working copy as the node reads and writes them for a plugin (`ctx.run.read`, `write`, `apply`,
 * docs/plans/plugin_api_design.md, "Paths"). The working copy is written by the run's agent, so any name on the way
 * may be a symbolic link to `.git`, to the person's home or to another run: no link is followed, on any component.
 *
 * Node has no `openat`. The equivalent here: every folder on the way is looked at with `lstat` (a link is refused,
 * never resolved), the file is opened with `O_NOFOLLOW`, and after the work the folders are looked at again and must
 * be the same ones (device and inode). A name must also be the name on disk: on a file system that ignores case,
 * `SRC/a.ts` is refused where `src/a.ts` is meant, so a rule matched on one spelling never reaches a file of another.
 * A write goes to a fresh file beside the target (`O_EXCL`, which follows no link) and is renamed over it: a rename
 * replaces a link rather than writing through it.
 */
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, readdir, rename, rm, unlink } from "node:fs/promises";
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
  create: boolean,
): Promise<{ dir: string; name: string; seen: Seen[] }> {
  const parts = rel.split("/");
  const name = parts.pop() as string;
  const rootInfo = await lstat(root);
  if (!rootInfo.isDirectory()) throw new PathRefused("the working copy is not a folder");
  const seen: Seen[] = [{ path: root, dev: rootInfo.dev, ino: rootInfo.ino }];
  let dir = root;
  for (const part of parts) {
    const next = join(dir, part);
    let info = await lstat(next).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (info === undefined) {
      if (!create) throw new KodelError("FILE_NOT_FOUND", `${rel}: no such file`);
      await mkdir(next, { mode: 0o755 }).catch((error: unknown) => {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      });
      info = await lstat(next);
    } else {
      await exactName(dir, part);
    }
    if (info.isSymbolicLink()) {
      throw new PathRefused(`${parts.slice(0, seen.length).join("/")} is a symbolic link`);
    }
    if (!info.isDirectory()) {
      if (!create) throw new KodelError("FILE_NOT_FOUND", `${rel}: no such file`);
      throw new PathRefused(`${parts.slice(0, seen.length).join("/")} is not a folder`);
    }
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
  const { dir, name, seen } = await walk(root, rel, false);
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

/** Whether a regular file is at `rel` (false for none; a link or a folder there is refused). */
export async function runFileExists(root: string, rel: string): Promise<boolean> {
  try {
    const { dir, name } = await walk(root, rel, false);
    const info = await lstat(join(dir, name));
    if (info.isSymbolicLink()) throw new PathRefused(`${rel} is a symbolic link`);
    if (!info.isFile()) throw new PathRefused(`${rel} is not a regular file`);
    await exactName(dir, name);
    return true;
  } catch (error) {
    if (error instanceof KodelError && error.code === "FILE_NOT_FOUND") return false;
    if (isMissing(error)) return false;
    throw error;
  }
}

/** Write a regular file of the working copy, making the folders on the way; its mode is kept, a new one is 0644. */
export async function writeRunFile(
  root: string,
  rel: string,
  data: Buffer | string,
): Promise<void> {
  const { dir, name, seen } = await walk(root, rel, true);
  const path = join(dir, name);
  const before = await lstat(path).catch((error: unknown) => {
    if (isMissing(error)) return undefined;
    throw error;
  });
  if (before?.isSymbolicLink()) throw new PathRefused(`${rel} is a symbolic link`);
  if (before !== undefined && !before.isFile())
    throw new PathRefused(`${rel} is not a regular file`);
  if (before !== undefined) await exactName(dir, name);
  const temp = join(dir, `.kodel-plugin-${randomBytes(6).toString("hex")}.tmp`);
  const mode = before === undefined ? 0o644 : before.mode & 0o777;
  const handle = await open(
    temp,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW,
    mode,
  );
  try {
    await handle.writeFile(data);
    await handle.chmod(mode);
  } finally {
    await handle.close();
  }
  try {
    await again(seen);
    await rename(temp, path);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Remove a regular file of the working copy; a link or a folder there is refused. */
export async function removeRunFile(root: string, rel: string): Promise<void> {
  const { dir, name, seen } = await walk(root, rel, false);
  const path = join(dir, name);
  const info = await lstat(path).catch((error: unknown) => {
    if (isMissing(error)) throw new KodelError("FILE_NOT_FOUND", `${rel}: no such file`);
    throw error;
  });
  if (info.isSymbolicLink()) throw new PathRefused(`${rel} is a symbolic link`);
  if (!info.isFile()) throw new PathRefused(`${rel} is not a regular file`);
  await exactName(dir, name);
  await again(seen);
  await unlink(path);
}
