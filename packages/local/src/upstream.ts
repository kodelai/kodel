/**
 * The base of a run's work as it is now. A run begins at a commit of its base branch (`base`); while it goes, that
 * branch moves on, and the agent may bring the run's branch up to date with it (a rebase or a merge). From then on what
 * the base branch did in between is in the run's branch but is not the run's work: a push, a `diff` check and the
 * person's list of changes must not count it.
 *
 * Where the run's branch leaves the base branch now (its fork) is read against the base branch as the remote has it,
 * fetched by the node into a repository of its own: never against a ref of the run's repository, which the agent can
 * point anywhere (a commit of its own presented as the base's would hide its change from the checks). Only commits
 * reachable from that fetched tip count as the base's. When it cannot be read (the remote cannot be reached), the
 * work counts from `base`, as before: more is counted, never less.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { isWorkflowPath } from "@kodel-ai/pipeline-core/plugins";
import { git } from "./git";
import { NO_COMMIT_GRAPH, PLAIN_HISTORY, SAFE_CONFIG } from "./git-run";
import { readPlainFile } from "./sandbox/policy";
import { HARDENED_GIT as HARDENED, HARDENED_ENV } from "./workspace-clones";

/** A ref name as a project's catalog keeps a branch. */
const BRANCH = /^[A-Za-z0-9_][A-Za-z0-9._/-]{0,199}$/;
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/**
 * The repository borrows the run's objects (alternates), and git would read a commit-graph file of theirs too: one the
 * agent wrote could give a commit forged parents and make an agent's commit the fork. Commits are read from objects.
 */
const HARDENED_GIT = [...HARDENED, ...NO_COMMIT_GRAPH];

export interface UpstreamInput {
  /** The run's working copy: only its objects are read. */
  cwd: string;
  /** The commit the run's work began at. */
  base: string;
  /** The branch it came from, as the remote names it. */
  baseBranch: string;
  /** The commit of the run's branch to compare. */
  head: string;
  /** The remote as the node knows it (`projectRemote`), never the working copy's own `origin`. */
  url: string;
  /** The node's sign-in, for an https remote on github.com; the person's own git setup fetches otherwise. */
  token?: string;
  timeoutMs?: number;
}

export interface Upstream {
  /** The base branch's tip on the remote. */
  tip: string;
  /** Where `head` leaves the base branch now: `base` itself, or a later commit of the base branch. */
  fork: string;
  /** The paths the base branch changed from `base` to `fork`, from the repository's top: not the run's work. */
  paths: string[];
  /**
   * The same change entry by entry (`git diff --raw`: mode and object before and after), per path from the
   * repository's top. Read here, in the node's repository: in the run's, the agent's refs could make `fork` another
   * commit.
   */
  raw: Map<string, string>;
  /** The workflow files (`.github/workflows/`) in which `head` differs from the tip. */
  workflowsBehind: string[];
  /** The workflow files the run's own commits change (from `fork` to `head`). */
  workflowsOwn: string[];
  /**
   * What the base branch holds now against `base`, entry by entry per path from the repository's top (`base` to the
   * tip): a change of the run's that the base already holds (its branch merged, squashed or not) is not the run's.
   */
  inBase: Map<string, string>;
  /**
   * Every commit of `head` since `base` is already in the base branch: `head` is in its history (a merge, or a branch
   * stacked on it), or each file the commits change is in the tip as `head` has it (a squash).
   */
  merged: boolean;
}

const nul = (text: string): string[] => text.split("\0").filter((p) => p !== "");

/** The entries of `git diff --raw -z`, per path: ":<mode> <mode> <object> <object>", the status left out. */
export function rawEntries(stdout: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] ?? "";
    const path = parts[i + 1] ?? "";
    if (!meta.startsWith(":") || path === "") continue;
    out.set(path, meta.slice(1).split(" ").slice(0, 4).join(" "));
  }
  return out;
}

export const RAW_DIFF = [
  "diff",
  "--raw",
  "-z",
  "--no-abbrev",
  "--no-renames",
  "--no-textconv",
  "--no-ext-diff",
];

/**
 * Read the base branch from the remote and say where `head` leaves it. `undefined` when it cannot be told: the
 * remote cannot be read, or `base` is not in the base branch's history any more (it was rewritten), or `head` does
 * not come from it. When the base branch already holds `head` (the run's branch was merged, or one stacked on it),
 * `fork` is `head`: none of the commits is the run's own any more (`merged`).
 */
export async function readUpstream(input: UpstreamInput): Promise<Upstream | undefined> {
  if (!BRANCH.test(input.baseBranch) || input.baseBranch.includes("..")) return undefined;
  if (!OBJECT_ID.test(input.base) || !OBJECT_ID.test(input.head)) return undefined;
  if (input.url === "") return undefined;
  const timeoutMs = input.timeoutMs ?? 60_000;
  const repo = await borrowingRepo(input.cwd, timeoutMs).catch(() => undefined);
  if (repo === undefined) return undefined;
  const { dir } = repo;
  try {
    const env = { ...HARDENED_ENV, ...PLAIN_HISTORY, GIT_DIR: dir };
    try {
      await fetchTip(dir, input, timeoutMs);
    } catch {
      unreachable.set(remoteKey(input), Date.now());
      return undefined;
    }
    unreachable.delete(remoteKey(input));
    const read = async (args: string[]): Promise<string | undefined> =>
      git([...HARDENED_GIT, ...args], dir, env, undefined, timeoutMs).then(
        (r) => r.stdout,
        () => undefined,
      );
    const tip = (
      await read(["rev-parse", "--verify", "--quiet", "refs/kodel/tip^{commit}"])
    )?.trim();
    if (tip === undefined || !OBJECT_ID.test(tip)) return undefined;
    const fork = (await read(["merge-base", tip, input.head]))?.trim();
    if (fork === undefined || !OBJECT_ID.test(fork)) return undefined;
    const onBase = await git(
      [...HARDENED_GIT, "merge-base", "--is-ancestor", input.base, fork],
      dir,
      env,
      undefined,
      timeoutMs,
    ).then(
      () => true,
      () => false,
    );
    if (!onBase) return undefined;
    // Each must be read: a diff that failed would say "nothing changed", and fewer workflows would be the run's.
    const rawOut =
      fork === input.base
        ? ""
        : await read([...RAW_DIFF, "--end-of-options", input.base, fork, "--"]);
    const behindOut = await read([
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      tip,
      input.head,
      "--",
    ]);
    const ownOut = await read([
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      fork,
      input.head,
      "--",
    ]);
    const inBaseOut =
      tip === input.base
        ? ""
        : await read([...RAW_DIFF, "--end-of-options", input.base, tip, "--"]);
    const headOut =
      fork === input.head
        ? ""
        : await read([...RAW_DIFF, "--end-of-options", input.base, input.head, "--"]);
    if (
      rawOut === undefined ||
      behindOut === undefined ||
      ownOut === undefined ||
      inBaseOut === undefined ||
      headOut === undefined
    )
      return undefined;
    const raw = rawEntries(rawOut);
    const inBase = rawEntries(inBaseOut);
    const ofHead = rawEntries(headOut);
    const merged =
      fork === input.head ||
      (ofHead.size > 0 && [...ofHead].every(([path, entry]) => inBase.get(path) === entry));
    const paths = [...raw.keys()];
    const workflowsBehind = nul(behindOut).filter(isWorkflowPath);
    const workflowsOwn = nul(ownOut).filter(isWorkflowPath);
    return { tip, fork, paths, raw, workflowsBehind, workflowsOwn, inBase, merged };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The common directory of the run's repository (its objects, refs and config), and a bare repository of the node's own
 * that borrows its objects: what is fetched lands there, and nothing of the run's repository (its refs, its config,
 * its hooks, its replace refs) is read or written.
 */
async function borrowingRepo(
  cwd: string,
  timeoutMs: number,
): Promise<{ common: string; dir: string } | undefined> {
  let common: string;
  try {
    const out = await git(
      ["rev-parse", "--path-format=absolute", "--git-common-dir"],
      cwd,
      {},
      undefined,
      timeoutMs,
    );
    common = out.stdout.trim();
  } catch {
    return undefined;
  }
  if (!isAbsolute(common)) return undefined;
  const dir = await mkdtemp(join(tmpdir(), "kodel-upstream-"));
  try {
    await git([...HARDENED_GIT, "init", "--quiet", "--bare", dir], dir, HARDENED_ENV);
    await writeFile(join(dir, "objects", "info", "alternates"), `${join(common, "objects")}\n`);
    const shallow = readPlainFile(join(common, "shallow"), 64 * 1024 * 1024);
    if (shallow !== undefined) await writeFile(join(dir, "shallow"), shallow);
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return { common, dir };
}

/** Fetch the base branch's tip into `refs/kodel/tip` of the node's repository `dir`; throws when it cannot. */
async function fetchTip(
  dir: string,
  input: { baseBranch: string; url: string; token?: string },
  timeoutMs: number,
  extra: string[] = [],
): Promise<void> {
  const refspec = `+refs/heads/${input.baseBranch}:refs/kodel/tip`;
  const args = (auth: string[]) => [
    ...HARDENED_GIT,
    ...auth,
    ...extra,
    "fetch",
    "--quiet",
    "--no-tags",
    "--no-write-fetch-head",
    "--end-of-options",
    input.url,
    refspec,
  ];
  if (input.token !== undefined && input.token !== "") {
    await git(
      args(tokenConfig()),
      dir,
      { ...HARDENED_ENV, ...PLAIN_HISTORY, GIT_DIR: dir, [TOKEN_ENV]: input.token },
      undefined,
      timeoutMs,
    );
    return;
  }
  // The person's own git setup reads it, as a push without the node's sign-in does.
  await git(
    args([]),
    dir,
    { GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", ...PLAIN_HISTORY, GIT_DIR: dir },
    undefined,
    timeoutMs,
  );
}

/** What `fetchBaseInto` brought: the base branch's tip, now in the run's objects, and how `head` stands to it. */
export interface FetchedBase {
  tip: string;
  /** `head` already holds `tip`. */
  merged: boolean;
  /** Commits of the base branch `head` does not hold. */
  behind: number;
  /** The files a merge of `tip` into `head` would leave conflicted; absent when git could not tell. */
  conflicts?: string[];
  /** The objects `head` lacks, as a thin pack; absent when `head` holds `tip`. */
  pack?: Buffer;
}

/**
 * Fetch the base branch of a run's work from the remote the node knows, with the node's sign-in, and put its objects
 * into the run's repository, so that the agent can merge it in its own sandbox, where it has no sign-in (e2e F28).
 * The fetch is made in a repository of the node's own (`borrowingRepo`): the run's config, which the agent can write
 * (`url.*.insteadOf`, a credential helper, hooks), never sees the token or runs anything. Nothing is written into the
 * run's repository here: the node, outside any sandbox, would follow the links the agent may plant there
 * (`objects/pack` made a link elsewhere). The caller hands `pack` to the run's repository from inside the run's
 * sandbox. Throws an error that names no address and no output of git when it cannot.
 */
export async function fetchBaseInto(input: {
  cwd: string;
  head: string;
  baseBranch: string;
  url: string;
  token?: string;
  timeoutMs?: number;
}): Promise<FetchedBase> {
  if (!BRANCH.test(input.baseBranch) || input.baseBranch.includes("..")) {
    throw new Error(`"${input.baseBranch}" is not a branch name`);
  }
  if (!OBJECT_ID.test(input.head)) throw new Error("the run's branch has no commit");
  if (input.url === "") throw new Error("the node knows no remote of this repository");
  const timeoutMs = input.timeoutMs ?? 120_000;
  const repo = await borrowingRepo(input.cwd, timeoutMs).catch(() => undefined);
  if (repo === undefined) throw new Error("the run's repository cannot be read");
  const { common, dir } = repo;
  try {
    try {
      await fetchTip(dir, input, timeoutMs);
    } catch {
      unreachable.set(remoteKey(input), Date.now());
      throw new Error(`${input.baseBranch} could not be fetched from the remote`);
    }
    unreachable.delete(remoteKey(input));
    const env = { ...HARDENED_ENV, ...PLAIN_HISTORY, GIT_DIR: dir };
    const run = (args: string[]) =>
      git([...HARDENED_GIT, ...args], dir, env, undefined, timeoutMs).then((r) => r.stdout.trim());
    const tip = await run(["rev-parse", "--verify", "--quiet", "refs/kodel/tip^{commit}"]).catch(
      () => "",
    );
    if (!OBJECT_ID.test(tip)) throw new Error(`${input.baseBranch} could not be read`);
    const merged = await run(["merge-base", "--is-ancestor", tip, input.head]).then(
      () => true,
      () => false,
    );
    const counted = merged
      ? "0"
      : await run(["rev-list", "--count", `${input.head}..${tip}`]).catch(() => "");
    const behind = Number.parseInt(counted, 10);
    if (!Number.isInteger(behind)) throw new Error(`${input.baseBranch} could not be compared`);
    const conflicts = merged ? [] : await mergeConflicts(dir, env, input.head, tip, timeoutMs);
    const pack = merged ? undefined : await packOf(dir, env, input.head, tip, timeoutMs);
    return {
      tip,
      merged,
      behind,
      ...(conflicts === undefined ? {} : { conflicts }),
      ...(pack === undefined ? {} : { pack }),
    };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The objects of `tip` that `head` does not hold, as a thin pack (its deltas may lean on objects of `head`): what the
 * run's repository takes in with `git index-pack --stdin --fix-thin`, run in the run's sandbox.
 */
function packOf(
  dir: string,
  env: Record<string, string>,
  head: string,
  tip: string,
  timeoutMs: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      "git",
      [...SAFE_CONFIG, ...HARDENED_GIT, "pack-objects", "--stdout", "--revs", "--thin", "-q"],
      {
        cwd: dir,
        env: { ...process.env, ...env },
        encoding: "buffer",
        maxBuffer: 512 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error, stdout) => {
        if (error !== null) reject(new Error("the base's objects could not be packed"));
        else resolve(stdout);
      },
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(`${tip}\n^${head}\n`);
  });
}

/**
 * The files a merge of `tip` into `head` would leave conflicted, read in the node's repository (`merge-tree`, which
 * changes no working copy and, there, follows no merge driver the run's config names); `undefined` when this git
 * cannot tell (older than 2.38).
 */
function mergeConflicts(
  dir: string,
  env: Record<string, string>,
  head: string,
  tip: string,
  timeoutMs: number,
): Promise<string[] | undefined> {
  return new Promise((resolve) => {
    execFile(
      "git",
      [
        ...SAFE_CONFIG,
        ...HARDENED_GIT,
        "merge-tree",
        "--write-tree",
        "--name-only",
        "--no-messages",
        "-z",
        head,
        tip,
      ],
      {
        cwd: dir,
        env: { ...process.env, ...env },
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: timeoutMs,
        killSignal: "SIGKILL",
        windowsHide: true,
      },
      (error, stdout) => {
        const code = (error as { code?: unknown } | null)?.code;
        if (error !== null && code !== 1) return resolve(undefined);
        // The tree written, then each conflicted file (a NUL after each).
        const [, ...files] = stdout.split("\0").filter((x) => x !== "");
        resolve(code === 1 ? [...new Set(files)] : []);
      },
    );
  });
}

const TOKEN_ENV = "KODEL_FETCH_TOKEN";

/** As for the push (`pushCommand`): the machine's helpers set aside, ours reads the token from the environment. */
function tokenConfig(): string[] {
  const v = `$${TOKEN_ENV}`;
  return [
    "-c",
    "http.sslVerify=true",
    "-c",
    "credential.helper=",
    "-c",
    `credential.https://github.com.helper=!f() { test "$1" = get || exit 0; test -n "${v}" || exit 0; echo username=x-access-token; echo "password=${v}"; }; f`,
  ];
}

/**
 * Whether the run's branch may have been brought up to date with its base, as its own repository tells: where `head`
 * leaves the base branch's ref there (`origin/<branch>`, the node's `refs/kodel/base/<branch>`, else `<branch>`) is
 * past `base`. Only a hint, never trusted: it spares the fetch when nothing moved. A ref the agent moved can only make
 * the fetch happen.
 */
export async function mayHaveMoved(input: {
  cwd: string;
  base: string;
  baseBranch: string;
  head: string;
}): Promise<boolean> {
  if (!BRANCH.test(input.baseBranch) || input.baseBranch.includes("..")) return false;
  if (input.head === input.base) return false;
  for (const ref of [
    `refs/remotes/origin/${input.baseBranch}`,
    // Where the node fetched the base of a new worktree (`GitWorktreeProvider`).
    `refs/kodel/base/${input.baseBranch}`,
    `refs/heads/${input.baseBranch}`,
  ]) {
    const fork = await git(["merge-base", ref, input.head], input.cwd, PLAIN_HISTORY).then(
      (r) => r.stdout.trim(),
      () => "",
    );
    if (OBJECT_ID.test(fork) && fork !== input.base) return true;
  }
  return false;
}

/**
 * When the base branch last could not be fetched, per remote and branch: every head of every run asks the same remote,
 * and while it is down none waits for it again before `RETRY_MS`.
 */
const unreachable = new Map<string, number>();
const remoteKey = (input: { url: string; baseBranch: string }): string =>
  `${input.url}\0${input.baseBranch}`;

/** One answer per base and head: a head's fork does not change as the base branch grows. */
const memo = new Map<string, { at: number; value: Upstream | undefined }>();
/** Reads under way: the views of one gate ask at once, and wait for one fetch. */
const pending = new Map<string, Promise<Upstream | undefined>>();
const MEMO_MAX = 128;
/** A failed read is tried again after this long. */
const RETRY_MS = 60_000;

/**
 * `readUpstream` for the views of a run (its changes, its checks): asked only when the run's repository hints that the
 * branch moved, remembered per base and head, and given a short time.
 */
export async function upstreamFor(
  input: UpstreamInput & {
    now?: () => number;
    /** Ask the remote whatever the run's repository hints: a run that goes on with earlier work may be merged. */
    always?: boolean;
  },
): Promise<Upstream | undefined> {
  const now = input.now ?? Date.now;
  const key = `${input.url}\0${input.baseBranch}\0${input.base}\0${input.head}`;
  const known = memo.get(key);
  if (known !== undefined && (known.value !== undefined || now() - known.at < RETRY_MS)) {
    return known.value;
  }
  const running = pending.get(key);
  if (running !== undefined) return running;
  const down = unreachable.get(remoteKey(input));
  if (down !== undefined && Date.now() - down < RETRY_MS) return undefined;
  const read = (async () => {
    if (input.always !== true && !(await mayHaveMoved(input))) return undefined;
    const value = await readUpstream({ ...input, timeoutMs: input.timeoutMs ?? 15_000 });
    if (memo.size >= MEMO_MAX) {
      const oldest = memo.keys().next().value;
      if (oldest !== undefined) memo.delete(oldest);
    }
    memo.set(key, { at: now(), value });
    return value;
  })().finally(() => pending.delete(key));
  pending.set(key, read);
  return read;
}
