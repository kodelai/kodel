/**
 * `ctx.run.exec` (plugin api 2, docs/plans/plugin_api_design.md, section 7 "exec", decision 10): a plugin's command runs
 * in the run's workspace with its sandbox, like a `command` step, but on a copy of the working copy, so nothing it does
 * reaches the run unchecked.
 *
 * The copy is a detached git worktree of the run's repository at the run's `HEAD`, with every file of the working copy
 * (changes, untracked and ignored files included, `.git` excepted) copied over it (a clone of each file where the
 * file system makes one: APFS, btrfs, xfs). Being detached, the copy holds no branch of the run: the sandbox opens to it
 * its own folder in `.git/worktrees`, never the run's branch, `HEAD` or index.
 *
 * After the command the copy is compared with what it was before (two snapshots, `GitSnapshotter`): each change must
 * be a file under `write`, keep its mode and make no link; then it is carried back, and only if the run's file is
 * still what the copy started from. One change outside `write` carries nothing and fails the call. Files git ignores
 * are not compared and never carried. The run's `HEAD`, refs and index are read before and after and must not move.
 * The command's whole process group is killed at its end, on its deadline and on a cancel.
 */
import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { KodelError, type ProcessSandbox } from "@kodel-ai/pipeline-core";
import {
  classifyExecChanges,
  type PermissionDecision,
  parseRawDiff,
} from "@kodel-ai/pipeline-core/plugins";
import { GitSnapshotter } from "../git";
import { readRunFile, removeRunFile, runFileExists, writeRunFile } from "./run-fs";
import { gitIn, gitText, isObjectId } from "./run-git";

export interface ExecInput {
  plugin: string;
  /** The run's working copy of this repository: the top of its git worktree or clone. */
  dir: string;
  argv: string[];
  timeoutMs: number;
  signal?: AbortSignal;
  /** The sandbox of the run's workspace; never `none` (the caller refuses that). */
  sandbox: ProcessSandbox;
  /** The environment of the command, before the sandbox: no secret of the plugin is in it. */
  env: Record<string, string>;
  /** Whether a change of this path may be carried back (`write`, as the person granted it). */
  mayWrite: (path: string) => PermissionDecision;
  maxOutputBytes: number;
}

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  /** A stream cut at the limit. */
  truncated?: ("stdout" | "stderr")[];
  /** The paths carried back to the run's working copy. */
  changed: string[];
}

const failed = (plugin: string, message: string, details?: Record<string, unknown>) =>
  new KodelError("PLUGIN_FAILED", `plugin "${plugin}": exec ${message}`, undefined, {
    plugin,
    ...details,
  });

/** What must not move in the run's repository while a command runs: `HEAD`, every ref and the index. */
interface RepoState {
  head: Buffer;
  headPath: string;
  index: Buffer | undefined;
  indexPath: string;
  refs: Map<string, string>;
}

async function repoState(dir: string): Promise<RepoState> {
  const path = async (name: string) =>
    (await gitText(dir, ["rev-parse", "--path-format=absolute", "--git-path", name])).trim();
  const headPath = await path("HEAD");
  const indexPath = await path("index");
  const refs = new Map<string, string>();
  for (const line of (
    await gitText(dir, ["for-each-ref", "--format=%(objectname) %(refname)"])
  ).split("\n")) {
    const at = line.indexOf(" ");
    if (at > 0) refs.set(line.slice(at + 1), line.slice(0, at));
  }
  return {
    head: await readFile(headPath),
    headPath,
    index: await readFile(indexPath).catch(() => undefined),
    indexPath,
    refs,
  };
}

const sameBytes = (a: Buffer | undefined, b: Buffer | undefined) =>
  a === undefined || b === undefined ? a === b : a.equals(b);

/**
 * Put back what moved in the run's repository (the sandbox keeps a command from it; this is the second fence) and say
 * whether anything had.
 */
async function restoreState(dir: string, before: RepoState): Promise<boolean> {
  const now = await repoState(dir);
  let moved = false;
  for (const [ref, oid] of now.refs) {
    const was = before.refs.get(ref);
    if (was === oid) continue;
    moved = true;
    await gitIn(dir, was === undefined ? ["update-ref", "-d", ref] : ["update-ref", ref, was]);
  }
  for (const [ref, oid] of before.refs) {
    if (now.refs.has(ref)) continue;
    moved = true;
    await gitIn(dir, ["update-ref", ref, oid]);
  }
  if (!sameBytes(now.head, before.head)) {
    moved = true;
    await writeFile(before.headPath, before.head);
  }
  if (!sameBytes(now.index, before.index)) {
    moved = true;
    if (before.index === undefined) await rm(before.indexPath, { force: true });
    else await writeFile(before.indexPath, before.index);
  }
  return moved;
}

/** Copy the entries of `from` (but `.git`) into `to`, as clones of the files where the file system makes them. */
async function copyEntries(from: string, to: string): Promise<void> {
  const names = (await readdir(from)).filter((n) => n !== ".git");
  if (names.length === 0) return;
  const sources = names.map((n) => join(from, n));
  const run = (args: string[]) =>
    new Promise<number>((resolve) => {
      const child = spawn("cp", [...args, ...sources, `${to}/`], { stdio: "ignore" });
      child.on("error", () => resolve(1));
      child.on("exit", (code) => resolve(code ?? 1));
    });
  // `-P`: a link is copied as a link, never followed into what it names.
  const tries =
    process.platform === "darwin"
      ? [
          ["-c", "-R", "-P"],
          ["-R", "-P"],
        ]
      : [
          ["-R", "-P", "--reflink=auto"],
          ["-R", "-P"],
        ];
  for (const args of tries) {
    if ((await run(args)) === 0) return;
  }
  throw new Error("the working copy could not be copied");
}

/** The program of argv[0]: a path inside the copy, an absolute one, or a name on `PATH`. */
async function findProgram(
  name: string,
  copy: string,
  pathEnv: string,
): Promise<string | undefined> {
  const executable = (p: string) =>
    access(p, constants.X_OK).then(
      () => true,
      () => false,
    );
  if (name.includes("/")) {
    const p = name.startsWith("/") ? name : join(copy, name);
    return (await executable(p)) ? name : undefined;
  }
  for (const dir of pathEnv.split(delimiter)) {
    if (dir !== "" && (await executable(join(dir, name)))) return name;
  }
  return undefined;
}

interface Spawned {
  code: number;
  stdout: string;
  stderr: string;
  truncated: ("stdout" | "stderr")[];
  timedOut: boolean;
  cancelled: boolean;
}

function runBoxed(
  argv: string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs: number,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Spawned> {
  return new Promise((resolve) => {
    const child = spawn(argv[0] as string, argv.slice(1), {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const streams = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
    const sizes = { stdout: 0, stderr: 0 };
    const truncated = new Set<"stdout" | "stderr">();
    const collect = (which: "stdout" | "stderr") => (chunk: Buffer) => {
      const room = maxBytes - sizes[which];
      if (room <= 0) {
        truncated.add(which);
        return;
      }
      const part = chunk.length > room ? chunk.subarray(0, room) : chunk;
      if (part.length < chunk.length) truncated.add(which);
      streams[which].push(part);
      sizes[which] += part.length;
    };
    child.stdout?.on("data", collect("stdout"));
    child.stderr?.on("data", collect("stderr"));
    let timedOut = false;
    let cancelled = false;
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          // gone
        }
      }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup();
    }, timeoutMs);
    const onAbort = () => {
      cancelled = true;
      killGroup();
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const done = (code: number) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      // What the command left running in its group ends with it.
      killGroup();
      resolve({
        code,
        stdout: Buffer.concat(streams.stdout).toString("utf8"),
        stderr: Buffer.concat(streams.stderr).toString("utf8"),
        truncated: [...truncated],
        timedOut,
        cancelled,
      });
    };
    child.on("error", (error) => {
      streams.stderr.push(Buffer.from(String(error.message)));
      done(127);
    });
    child.on("close", (code, sig) => done(code ?? (sig ? 128 : 1)));
  });
}

/** Put back the git files of the copy the command could have changed, before the node runs git in it again. */
async function restorePointers(copy: string, gitdir: string): Promise<void> {
  await rm(join(copy, ".git"), { recursive: true, force: true });
  await writeFile(join(copy, ".git"), `gitdir: ${gitdir}\n`);
  await writeFile(join(gitdir, "gitdir"), `${join(copy, ".git")}\n`);
  await writeFile(join(gitdir, "commondir"), "../..\n");
  await rm(join(gitdir, "config.worktree"), { force: true });
}

export async function execInCopy(input: ExecInput): Promise<ExecResult> {
  const { dir, plugin } = input;
  const head = (await gitIn(dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout
    .toString()
    .trim();
  if (!isObjectId(head)) throw failed(plugin, "needs a commit in the run's repository");
  const before = await repoState(dir);
  const holder = await mkdtemp(join(tmpdir(), "kodel-exec-"));
  const copy = join(holder, "copy");
  let added = false;
  try {
    await gitText(dir, [
      "worktree",
      "add",
      "--detach",
      "--no-checkout",
      "--quiet",
      "--",
      copy,
      head,
    ]);
    added = true;
    const gitdir = (
      await gitText(copy, ["rev-parse", "--path-format=absolute", "--git-dir"])
    ).trim();
    await copyEntries(dir, copy);
    await gitText(copy, ["read-tree", head]);
    const snapshots = new GitSnapshotter(copy, { exclude: [] });
    const t0 = await snapshots.snapshot();
    const program = await findProgram(input.argv[0] as string, copy, input.env.PATH ?? "");
    if (program === undefined) {
      throw failed(
        plugin,
        `"${input.argv[0]}": no such program on this node (kodel installs none; put it on the node's PATH)`,
      );
    }
    let boxed: { argv: string[]; cwd: string; env: Record<string, string> };
    try {
      boxed = input.sandbox.wrap({ argv: input.argv, cwd: copy, env: input.env, area: copy });
    } catch (error) {
      throw failed(plugin, `was not started: ${(error as Error).message}`);
    }
    const out = await runBoxed(
      boxed.argv,
      boxed.cwd,
      boxed.env,
      input.timeoutMs,
      input.maxOutputBytes,
      input.signal,
    );
    // First, whatever else the command did: the run's HEAD, refs and index as they were.
    if (await restoreState(dir, before)) {
      throw failed(
        plugin,
        "moved the run's HEAD, refs or index: they were put back, and nothing was carried back",
      );
    }
    if (out.cancelled) {
      throw new KodelError(
        "PLUGIN_CANCELLED",
        `plugin "${plugin}": exec was cancelled`,
        undefined,
        {
          plugin,
        },
      );
    }
    if (out.timedOut) {
      throw new KodelError(
        "PLUGIN_TIMEOUT",
        `plugin "${plugin}": exec did not end within ${Math.round(input.timeoutMs / 1000)} s and was killed`,
        undefined,
        { plugin },
      );
    }
    await restorePointers(copy, gitdir);
    const t1 = await snapshots.snapshot();
    const raw = await gitText(copy, ["diff-tree", "-r", "-z", "--raw", "--no-renames", t0, t1]);
    const parsed = parseRawDiff(raw);
    if ("problem" in parsed) throw failed(plugin, parsed.problem);
    const sorted = classifyExecChanges(parsed.changes, input.mayWrite);
    if (sorted.refused.length > 0) {
      throw new KodelError(
        "PLUGIN_PERMISSION_DENIED",
        `plugin "${plugin}" may not ${sorted.refused[0]}${sorted.refused.length > 1 ? ` (and ${sorted.refused.length - 1} more)` : ""}: the command's changes were not carried back`,
        undefined,
        { plugin, refused: sorted.refused.slice(0, 50), code: out.code },
      );
    }

    // Carried only where the run's file is still the one the copy started from.
    const was = new Map(parsed.changes.map((c) => [c.path, c.oldSha]));
    for (const c of sorted.carry) {
      const old = was.get(c.path) ?? "";
      const zero = /^0+$/.test(old);
      const now = (await runFileExists(dir, c.path))
        ? (
            await gitText(dir, ["hash-object", "--no-filters", "--stdin"], {
              input: await readRunFile(dir, c.path, Number.MAX_SAFE_INTEGER),
            })
          ).trim()
        : undefined;
      if (zero ? now !== undefined : now !== old) {
        throw failed(
          plugin,
          `found ${c.path} changed in the run meanwhile: nothing was carried back`,
        );
      }
    }
    for (const c of sorted.carry) {
      if (c.op === "delete") await removeRunFile(dir, c.path);
      else {
        const blob = await gitIn(dir, ["cat-file", "blob", c.sha as string]);
        if (blob.code !== 0) throw failed(plugin, `lost the content of ${c.path}`);
        await writeRunFile(dir, c.path, blob.stdout);
      }
    }
    return {
      code: out.code,
      stdout: out.stdout,
      stderr: out.stderr,
      ...(out.truncated.length === 0 ? {} : { truncated: out.truncated }),
      changed: sorted.carry.map((c) => c.path),
    };
  } finally {
    // The sandbox keeps a private home for each area: the copy's goes with it.
    await input.sandbox.release(copy).catch(() => undefined);
    if (added) {
      await gitIn(dir, ["worktree", "remove", "--force", "--force", copy]).catch(() => undefined);
    }
    await rm(holder, { recursive: true, force: true }).catch(() => undefined);
  }
}
