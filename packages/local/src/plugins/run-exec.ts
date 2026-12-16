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
import { access, lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { KodelError, type ProcessSandbox } from "@kodel-ai/pipeline-core";
import {
  classifyExecChanges,
  type PermissionDecision,
  parseRawDiff,
} from "@kodel-ai/pipeline-core/plugins";
import { inspectRunPath, PathRefused } from "./run-fs";
import { gitIn, gitText, isObjectId } from "./run-git";
import { boxedIo, type RunIo, runInBox } from "./run-io";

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
  /** The run's branch, when it has one. */
  branch?: string | undefined;
  /** The run's working copy as the sandbox of its workspace reads and writes it: what is carried back goes there. */
  runIo: RunIo;
  /** Told of each path carried back, as it is written: a call that stops halfway still says what it changed. */
  onWritten?: (path: string) => void;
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

/**
 * What must not move in the run's repository while a command runs: its `HEAD`, the branch `HEAD` names and its index
 * (looked at, never read: the index is the agent's to swap for a link). Other refs of the repository are other runs'
 * and the person's: they may move meanwhile. Nothing is ever put back: the sandbox keeps the command from them, and
 * a change means the call fails.
 */
async function repoState(dir: string): Promise<string> {
  const head = (await gitIn(dir, ["rev-parse", "--verify", "--quiet", "HEAD"])).stdout
    .toString()
    .trim();
  const symbolic = (await gitIn(dir, ["symbolic-ref", "--quiet", "HEAD"])).stdout.toString().trim();
  const branch =
    symbolic === ""
      ? ""
      : (await gitIn(dir, ["rev-parse", "--verify", "--quiet", symbolic])).stdout.toString().trim();
  const indexPath = (
    await gitText(dir, ["rev-parse", "--path-format=absolute", "--git-path", "index"])
  ).trim();
  const index = await lstat(indexPath).catch(() => undefined);
  const seen =
    index === undefined
      ? "none"
      : `${index.isSymbolicLink() ? "link" : "file"} ${index.ino} ${index.size} ${index.mtimeMs}`;
  return [head, symbolic, branch, seen].join("\0");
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
    // The command is done: what it left in its group (holding its output open, say) goes with it.
    child.on("exit", () => killGroup());
    child.on("close", (code, sig) => done(code ?? (sig ? 128 : 1)));
  });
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
  let gitdir: string | undefined;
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
    // Read while the copy is still the node's alone: after the command its `.git` pointer is the command's.
    gitdir = (await gitText(copy, ["rev-parse", "--path-format=absolute", "--git-dir"])).trim();
    await copyEntries(dir, copy);
    await gitText(copy, ["read-tree", head]);
    // Both snapshots are made in the copy's sandbox: after the command, a folder of the copy may be a link anywhere.
    const copyIo = boxedIo(input.sandbox, copy);
    const t0 = await copyIo.snapshot([]);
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
    if ((await repoState(dir)) !== before) {
      throw failed(
        plugin,
        "found the run's HEAD, branch or index changed while the command ran: nothing was carried back",
      );
    }
    // The copy's own index is the command's to change: it is read again from HEAD so it lists what t0 listed.
    await runInBox(input.sandbox, copy, ["git", "read-tree", head]);
    const t1 = await copyIo.snapshot([]);
    // From here only objects are read, in the run's repository (which shares them with the copy).
    const raw = await gitText(dir, ["diff-tree", "-r", "-z", "--raw", "--no-renames", t0, t1]);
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
    const modes = new Map<string, number>();
    for (const c of sorted.carry) {
      const old = was.get(c.path) ?? "";
      const at = await inspectRunPath(dir, c.path).catch((error: unknown) => {
        if (error instanceof PathRefused)
          throw failed(plugin, `cannot carry ${c.path} back: ${error.message}`);
        throw error;
      });
      if (at.mode !== undefined) modes.set(c.path, at.mode);
      const now = at.exists ? await input.runIo.hash(c.path) : undefined;
      if (/^0+$/.test(old) ? now !== undefined : now !== old) {
        throw failed(
          plugin,
          `found ${c.path} changed in the run meanwhile: nothing was carried back`,
        );
      }
    }
    for (const c of sorted.carry) {
      if (c.op === "delete") await input.runIo.remove(c.path);
      else {
        const blob = await gitIn(dir, ["cat-file", "blob", c.sha as string]);
        if (blob.code !== 0) throw failed(plugin, `lost the content of ${c.path}`);
        await input.runIo.write(c.path, blob.stdout, modes.get(c.path) ?? 0o644);
      }
      input.onWritten?.(c.path);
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
    // What the command wrote in the copy's own folder of `.git/worktrees` can make `worktree remove` refuse: the
    // folder goes all the same (`rm` follows no link inside it), unless it is itself a link.
    if (gitdir !== undefined && basename(dirname(gitdir)) === "worktrees") {
      const info = await lstat(gitdir).catch(() => undefined);
      if (info?.isDirectory())
        await rm(gitdir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
}
