/**
 * Where the node touches the files of a run's working copy for a plugin. The working copy is the agent's, and the agent
 * works while the plugin calls: any folder on a path may be swapped for a link between the node's look and its
 * read, write or delete. Node has no `openat`, so no look made in the node's own process can rule that out.
 *
 * So the work is done inside the sandbox of the run's workspace, the one the agent itself runs in: a race the agent
 * wins there reaches only what the agent may reach anyway. The node's look first (`inspectRunPath`: no link on the
 * way, the names as on disk) still refuses every path a plugin may not use when nobody races. With the node's sandbox
 * off (`sandbox.mode: none`) the agent already has the person's rights, a race wins it nothing, and the node reads
 * directly; a plugin never changes a working copy then.
 *
 * Inside the sandbox only the system's own programs run (`sh`, `head`, `mkdir`, `mv`, `rm`, `git`), with a minimal
 * environment, a deadline and the whole process group killed at its end.
 */
import { spawn } from "node:child_process";
import { KodelError, type ProcessSandbox } from "@kodel-ai/pipeline-core";
import { GitSnapshotter } from "../git";
import { BASE_ENV } from "./process";
import { readRunFile } from "./run-fs";
import { gitIn, isObjectId } from "./run-git";

export interface RunIo {
  /** A regular file, at most `maxBytes` (`PLUGIN_RESPONSE_TOO_LARGE` past it). */
  read(rel: string, maxBytes: number): Promise<Buffer>;
  /** Write a file, making the folders on the way, with this mode. */
  write(rel: string, data: Buffer | string, mode: number): Promise<void>;
  remove(rel: string): Promise<void>;
  /** The git blob id of a file's content, unfiltered; undefined when there is none. */
  hash(rel: string): Promise<string | undefined>;
  /** The tree of the working copy as it is now: tracked files and new ones, not those git ignores. */
  snapshot(exclude?: readonly string[]): Promise<string>;
}

const DEADLINE_MS = 120_000;

/** The environment of what runs in the sandbox: the node's `PATH` and locale, nothing else. */
function boxEnv(source: Record<string, string | undefined>): Record<string, string> {
  const env: Record<string, string> = { GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" };
  for (const name of BASE_ENV) {
    const v = source[name];
    if (v !== undefined) env[name] = v;
  }
  return env;
}

interface Boxed {
  code: number;
  stdout: Buffer;
  stderr: string;
}

/** Run argv in the sandbox, in `area` (its working directory); stdout is cut past `maxBytes`. */
export function runInBox(
  sandbox: ProcessSandbox,
  area: string,
  argv: string[],
  o: {
    input?: Buffer | string;
    maxBytes?: number;
    env?: Record<string, string | undefined>;
    timeoutMs?: number;
  } = {},
): Promise<Boxed> {
  const wrapped = sandbox.wrap({
    argv,
    cwd: area,
    env: boxEnv(o.env ?? process.env),
    area,
  });
  const max = o.maxBytes ?? 64 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const child = spawn(wrapped.argv[0] as string, wrapped.argv.slice(1), {
      cwd: wrapped.cwd,
      env: wrapped.env,
      stdio: ["pipe", "pipe", "pipe"],
      detached: process.platform !== "win32",
      windowsHide: true,
    });
    const out: Buffer[] = [];
    let size = 0;
    let err = "";
    let over = false;
    const killGroup = () => {
      if (child.pid === undefined) return;
      try {
        process.kill(-child.pid, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    };
    const timer = setTimeout(() => {
      killGroup();
      reject(
        new Error(
          `${argv[0]} did not end within ${Math.round((o.timeoutMs ?? DEADLINE_MS) / 1000)} s`,
        ),
      );
    }, o.timeoutMs ?? DEADLINE_MS);
    child.stdout?.on("data", (chunk: Buffer) => {
      if (size + chunk.length > max) {
        over = true;
        out.push(chunk.subarray(0, Math.max(0, max - size)));
        size = max;
        killGroup();
        return;
      }
      out.push(chunk);
      size += chunk.length;
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (err.length < 4_000) err += chunk.toString("utf8");
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    // The program is done: what it left in its group goes with it.
    child.on("exit", () => killGroup());
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: over ? 0 : (code ?? 1), stdout: Buffer.concat(out), stderr: err.trim() });
    });
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(o.input ?? "");
  });
}

const tooLarge = (rel: string, max: number) =>
  new KodelError("PLUGIN_RESPONSE_TOO_LARGE", `${rel} is more than ${max} bytes`, undefined, {
    limit: max,
  });

/** A snapshot made inside the sandbox: a private index in the sandbox's temporary folder, `git add -A`, the tree. */
const SNAPSHOT_SCRIPT = [
  "set -e",
  'tmp="$TMPDIR"; test -n "$tmp" || tmp=/tmp',
  'GIT_INDEX_FILE="$tmp/kodel-snapshot-$$"',
  "export GIT_INDEX_FILE",
  'trap \'rm -f "$GIT_INDEX_FILE" "$GIT_INDEX_FILE.lock"\' EXIT',
  'if git rev-parse -q --verify "HEAD^{tree}" >/dev/null 2>&1; then git read-tree HEAD; else git read-tree --empty; fi',
  'git -c core.hooksPath=/dev/null -c core.fsmonitor=false add -A -- "$@"',
  "git write-tree",
].join("\n");

/** The files of a working copy, read and written inside the sandbox of its workspace. */
export function boxedIo(sandbox: ProcessSandbox, area: string): RunIo {
  const sh = (script: string, args: string[], o: Parameters<typeof runInBox>[3] = {}) =>
    runInBox(sandbox, area, ["/bin/sh", "-c", script, "sh", ...args], o);
  return {
    async read(rel, maxBytes) {
      const r = await sh('exec head -c "$1" -- "./$2" </dev/null', [String(maxBytes + 1), rel], {
        maxBytes: maxBytes + 1,
      });
      if (r.code !== 0) throw new Error(`${rel} could not be read: ${r.stderr}`);
      if (r.stdout.length > maxBytes) throw tooLarge(rel, maxBytes);
      return r.stdout;
    },
    async write(rel, data, mode) {
      const r = await sh(
        [
          "set -e",
          'd=$(dirname -- "./$2")',
          'mkdir -p -- "$d"',
          't="$d/.kodel-plugin-$$.tmp"',
          '(umask 077; cat > "$t")',
          'chmod "$1" "$t"',
          'mv -f -- "$t" "./$2"',
        ].join("\n"),
        [mode.toString(8), rel],
        { input: data },
      );
      if (r.code !== 0) throw new Error(`${rel} could not be written: ${r.stderr}`);
    },
    async remove(rel) {
      const r = await runInBox(sandbox, area, ["rm", "-f", "--", `./${rel}`]);
      if (r.code !== 0) throw new Error(`${rel} could not be removed: ${r.stderr}`);
    },
    async hash(rel) {
      const r = await runInBox(sandbox, area, [
        "git",
        "hash-object",
        "--no-filters",
        "--",
        `./${rel}`,
      ]);
      const id = r.stdout.toString("utf8").trim();
      return r.code === 0 && isObjectId(id) ? id : undefined;
    },
    async snapshot(exclude = [".kodel"]) {
      const r = await sh(SNAPSHOT_SCRIPT, [".", ...exclude.map((e) => `:(exclude,literal)${e}`)]);
      const tree = r.stdout.toString("utf8").trim().split("\n").pop() ?? "";
      if (r.code !== 0 || !isObjectId(tree)) {
        throw new Error(`the working copy could not be read: ${r.stderr.slice(0, 500)}`);
      }
      return tree;
    },
  };
}

/**
 * The files read by the node itself: only where the node has no sandbox (`none`), so the agent has the person's
 * rights and a race wins it nothing. Writing is never done here: a plugin changes a working copy only in a sandbox.
 */
export function directIo(dir: string): RunIo {
  const never = (): never => {
    throw new Error("a working copy is changed for a plugin only inside the node's sandbox");
  };
  return {
    read: (rel, maxBytes) => readRunFile(dir, rel, maxBytes),
    write: async () => never(),
    remove: async () => never(),
    async hash(rel) {
      const r = await gitIn(dir, ["hash-object", "--no-filters", "--", rel]);
      const id = r.stdout.toString("utf8").trim();
      return r.code === 0 && isObjectId(id) ? id : undefined;
    },
    snapshot: (exclude = [".kodel"]) =>
      new GitSnapshotter(dir, { exclude: [...exclude] }).snapshot(),
  };
}
