/**
 * The node's side of `ctx.run.*` (docs/plans/plugin_api_design.md, sections 7 and 17): the `host.run.*`
 * calls of a plugin process, answered for the run the call is bound to.
 *
 * The plugin runtime binds every call it makes to a plugin (a tool called on a run's step, a step hook, a check, the
 * run's UI) to (plugin, project, run, attempt), from the agent's session and never from the call's arguments, and
 * hands that binding here with each `host.run.*` the plugin asks. Outside a run there is no binding and no `ctx.run`.
 * Every call is checked again: the run is still going (`PLUGIN_NO_RUN`), the permission is declared and granted by the
 * person (`PLUGIN_PERMISSION_DENIED`), the path is a path of the working copy and no link is followed. With the node's
 * sandbox off (`sandbox.mode: none`) `write`, `apply` and `exec` are refused.
 */

import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { KodelError, type ProcessSandbox, type SandboxMode } from "@kodel-ai/pipeline-core";
import {
  applyHunks,
  checkGranted,
  checkPathPattern,
  isRunMethod,
  isWorkflowPath,
  matchPath,
  type NarrowedPermissions,
  type PermissionDecision,
  type PermissionRequest,
  type PluginPermissions,
  parsePatch,
  parseRunParams,
  RUN_LIMITS,
  type RunInfo,
  type RunMethod,
  type RunParams,
  runPath,
  splitCommand,
} from "@kodel-ai/pipeline-core/plugins";
import { pushRunHead, tokenRemote } from "../code-runner";
import { withoutCredential } from "../project-remote";
import { fetchBaseInto, readUpstream } from "../upstream";
import { BASE_ENV } from "./process";
import { execInCopy } from "./run-exec";
import { inspectRunPath, PathRefused } from "./run-fs";
import { gitIn, gitText, isObjectId, nulPaths } from "./run-git";
import { boxedIo, directIo, type RunIo, runInBox } from "./run-io";

/** One working copy of the run. */
export interface RunRepoBinding {
  /** Its name in `ctx.run.repos` and in `{ repo }`; a permission entry's `repo` names it. */
  name: string;
  /** The top of its git worktree (or clone, in a workspace of several repositories). */
  dir: string;
  /** The run's branch here; absent when the run works in the repository root. */
  branch?: string;
  /** The commit the run's work began at: the base of `diff`. */
  base?: string;
  /** The branch the run's work goes into (the base of its pull request): never pushed to. */
  baseBranch?: string;
  /** A repository of a workspace of clones, published from the node's mirror: not pushed by a plugin yet. */
  clone?: boolean;
  /**
   * Its remote as the node knows it (`projectRemote`: the project's catalog, else the main checkout's `origin`), as it
   * is written: what a push goes to and what the plugin is told (without a credential). Never the working copy's own
   * configuration, which the run's agent may rewrite. No remote: the plugin is told none and a push is refused.
   */
  remote?: string;
  /** Where its push goes, when the node knows another address for that than `remote` (a `pushurl` of origin). */
  pushUrl?: string;
}

/** What the runtime binds to one call of a plugin made inside a run. */
export interface RunBinding {
  plugin: string;
  run: { id: string; attempt: number; round?: number; task?: string };
  repos: RunRepoBinding[];
  /** The manifest's `permissions`. */
  permissions: PluginPermissions | undefined;
  /** The person's narrowing of them at the trust, where trust keeps one. */
  narrowed?: NarrowedPermissions;
  /** The step the call is made on: `push: true` there lets the plugin push (the pipeline author's yes). */
  step?: {
    slug?: string;
    push?: boolean;
    kind?: string;
    settings?: Record<string, unknown>;
    /** What the step sets for plugins (`plugins`, over the pipeline's `defaults.plugins`), by plugin id. */
    plugins?: Record<string, Record<string, unknown>>;
  };
  /** The sandbox of the run's workspace (the one its `command` steps run in); throws when it cannot be had. */
  sandbox: () => ProcessSandbox;
  /** Whether the run is still going: an ended run answers `PLUGIN_NO_RUN`. */
  live: () => boolean | Promise<boolean>;
  /** The node's sign-in of a name (`github`), for the push. */
  credential?: (name: string) => Promise<string | undefined>;
  /** Told of each change the plugin made, for the run's journal ("changed by plugin X"). */
  onAction?: (action: RunAction) => void | Promise<void>;
  /** The node's environment: `PATH` and the locale given to a command. */
  env?: Record<string, string | undefined>;
}

export interface RunAction {
  plugin: string;
  kind: "write" | "apply" | "exec" | "push";
  repo: string;
  paths: string[];
  /** `push`: the commit pushed; `exec`: the command. */
  detail?: string;
}

const denied = (plugin: string, reason: string): KodelError =>
  new KodelError("PLUGIN_PERMISSION_DENIED", `plugin "${plugin}" may not ${reason}`, undefined, {
    plugin,
  });

const invalid = (message: string): KodelError => new KodelError("INVALID_ARGUMENTS", message);

/** `ctx.run`'s fields, read when the call is bound: the runtime gives them to the process with the call. */
export async function runInfoOf(binding: RunBinding): Promise<RunInfo> {
  const repos = await Promise.all(
    binding.repos.map(async (r) => {
      const head = (
        await gitIn(r.dir, ["rev-parse", "--verify", "--quiet", "HEAD"]).catch(() => undefined)
      )?.stdout
        .toString()
        .trim();
      // The node's own record of the remote; a credential kept in it is the person's, never the plugin's.
      const remote = r.remote === undefined ? undefined : withoutCredential(r.remote);
      return {
        name: r.name,
        ...(r.branch === undefined ? {} : { branch: r.branch }),
        ...(r.base === undefined ? {} : { base: r.base }),
        ...(head === undefined || head === "" ? {} : { head }),
        ...(remote === undefined || remote === "" ? {} : { remote }),
      };
    }),
  );
  return {
    id: binding.run.id,
    attempt: binding.run.attempt,
    ...(binding.run.round === undefined ? {} : { round: binding.run.round }),
    ...(binding.run.task === undefined ? {} : { task: binding.run.task }),
    repos,
  };
}

function repoOf(binding: RunBinding, name: string | undefined): RunRepoBinding {
  if (name === undefined) {
    const only = binding.repos.length === 1 ? binding.repos[0] : undefined;
    if (only) return only;
    throw invalid(
      `the run has ${binding.repos.length} repositories (${binding.repos.map((r) => r.name).join(", ")}): name one with { repo }`,
    );
  }
  const found = binding.repos.find((r) => r.name === name);
  if (!found) {
    throw invalid(
      `the run has no repository "${name}" (${binding.repos.map((r) => r.name).join(", ")})`,
    );
  }
  return found;
}

function grant(binding: RunBinding, request: PermissionRequest): PermissionDecision[] {
  const check = checkGranted(binding.permissions, binding.narrowed, request);
  if (!check.allowed) throw denied(binding.plugin, check.reason);
  return check.decisions;
}

/** A path of the call in its one form, or a refusal naming what it asked. */
function pathOf(binding: RunBinding, kind: "read" | "write", path: string): string {
  const n = runPath(path);
  if ("problem" in n) throw denied(binding.plugin, `${kind} ${JSON.stringify(path)}: ${n.problem}`);
  return n.path;
}

/** The sandbox of the run's workspace; refused when the person's mode does not work here. */
function sandboxOf(binding: RunBinding, kind: string): ProcessSandbox {
  try {
    return binding.sandbox();
  } catch (error) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `plugin "${binding.plugin}": ${kind} needs the node's sandbox, and it is unavailable: ${(error as Error).message}`,
      undefined,
      { plugin: binding.plugin },
    );
  }
}

/**
 * Where the files of a repository are read and written for this call (`run-io.ts`): inside the run's sandbox, or by
 * the node when it has none, and then only read: `write`, `apply` and `exec` are refused without a sandbox.
 */
function ioFor(
  binding: RunBinding,
  repo: RunRepoBinding,
  kind: string,
  changes: boolean,
): { io: RunIo; sandbox: ProcessSandbox } {
  const sandbox = sandboxOf(binding, kind);
  const mode: SandboxMode = sandbox.mode;
  if (mode === "none") {
    if (changes) {
      throw denied(
        binding.plugin,
        `${kind}: the node runs without a sandbox (sandbox.mode: none), and a plugin then never changes a working copy`,
      );
    }
    return { io: directIo(repo.dir), sandbox };
  }
  return { io: boxedIo(sandbox, repo.dir), sandbox };
}

/** Whether git ignores a path of the working copy (a tracked file never is). Read from stdin: no pathspec magic. */
async function ignored(dir: string, path: string): Promise<boolean> {
  const answer = await gitIn(dir, ["check-ignore", "-z", "--stdin"], { input: `${path}\0` });
  if (answer.code === 0) return answer.stdout.toString("utf8") !== "";
  if (answer.code === 1) return false;
  throw new Error(`git check-ignore failed: ${answer.stderr}`);
}

/** `diff` answers for the files `read` reaches: it needs `read`, declared and granted. */
function readsAnything(binding: RunBinding): void {
  const declared = binding.permissions?.read ?? [];
  const narrowed = binding.narrowed?.read;
  if (declared.length === 0) throw denied(binding.plugin, "diff: the plugin declares no read");
  if (narrowed !== undefined && narrowed.length === 0) {
    throw denied(binding.plugin, "diff: read is not granted by the person");
  }
}

/** Map what the file layer refused into the plugin's refusal. */
async function guarded<T>(binding: RunBinding, what: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof PathRefused) throw denied(binding.plugin, `${what}: ${error.message}`);
    throw error;
  }
}

async function record(binding: RunBinding, action: Omit<RunAction, "plugin">): Promise<void> {
  await binding.onAction?.({ plugin: binding.plugin, ...action });
}

// ---------------------------------------------------------------------------------------------- the methods

async function read(binding: RunBinding, p: RunParams["host.run.read"]): Promise<string> {
  const repo = repoOf(binding, p.repo);
  const path = pathOf(binding, "read", p.path);
  // The permission first: a file the plugin may not read is not even looked for.
  grant(binding, { read: { path, repo: repo.name } });
  const { io } = ioFor(binding, repo, "read", false);
  const what = `read ${JSON.stringify(path)}`;
  // The way to it is looked at before git is asked about it: no link on the way, the names as on disk.
  const at = await guarded(binding, what, () => inspectRunPath(repo.dir, path));
  if (!at.exists) throw new KodelError("FILE_NOT_FOUND", `${path}: no such file in ${repo.name}`);
  if (await ignored(repo.dir, path)) {
    grant(binding, { read: { path, repo: repo.name, ignored: true } });
  }
  return (await guarded(binding, what, () => io.read(path, RUN_LIMITS.readBytes))).toString("utf8");
}

async function files(binding: RunBinding, p: RunParams["host.run.files"]): Promise<string[]> {
  const repo = repoOf(binding, p.repo);
  const problem = checkPathPattern(p.glob);
  if (problem) throw invalid(`files ${JSON.stringify(p.glob)}: ${problem}`);
  const listed = nulPaths(
    await gitText(repo.dir, ["ls-files", "-z", "--cached", "--others", "--exclude-standard"]),
  ).map((path) => ({ path, ignored: false }));
  if (p.ignored === true) {
    const more = nulPaths(
      await gitText(repo.dir, ["ls-files", "-z", "--others", "--ignored", "--exclude-standard"]),
    );
    listed.push(...more.map((path) => ({ path, ignored: true })));
  }
  const out = new Set<string>();
  for (const entry of listed) {
    const n = runPath(entry.path);
    if ("problem" in n || !matchPath(p.glob, n.path) || out.has(n.path)) continue;
    const check = checkGranted(binding.permissions, binding.narrowed, {
      read: { path: n.path, repo: repo.name, ...(entry.ignored ? { ignored: true } : {}) },
    });
    if (!check.allowed) continue;
    // Deleted from the working copy, a link or a folder (a submodule): not a file to read. Only names are answered
    // here, never content; a read checks the whole way.
    const info = await lstat(join(repo.dir, n.path)).catch(() => undefined);
    if (!info?.isFile()) continue;
    out.add(n.path);
    if (out.size > RUN_LIMITS.files) {
      throw new KodelError(
        "PLUGIN_RESPONSE_TOO_LARGE",
        `files ${JSON.stringify(p.glob)} matches more than ${RUN_LIMITS.files} files: ask for a narrower pattern`,
      );
    }
  }
  return [...out].sort();
}

const baseOf = (binding: RunBinding, repo: RunRepoBinding): string => {
  if (repo.base === undefined || !isObjectId(repo.base)) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `plugin "${binding.plugin}": the run has no base commit in ${repo.name} to diff against`,
    );
  }
  return repo.base;
};

async function diff(
  binding: RunBinding,
  p: RunParams["host.run.diff"],
): Promise<{ diff: string; hidden: string[] }> {
  const repo = repoOf(binding, p.repo);
  const base = baseOf(binding, repo);
  readsAnything(binding);
  const { io } = ioFor(binding, repo, "diff", false);
  // The working copy as it is now, changes not yet committed and new files included; ignored files are not in it.
  // The tree is made where the agent's races reach nothing more than the agent; what follows reads only objects.
  const tree = await io.snapshot();
  const changed = nulPaths(
    await gitText(repo.dir, ["diff", "--name-only", "-z", "--no-renames", base, tree]),
  );
  const shown: string[] = [];
  const hidden: string[] = [];
  for (const path of changed) {
    const check = checkGranted(binding.permissions, binding.narrowed, {
      read: { path, repo: repo.name },
    });
    (check.allowed ? shown : hidden).push(path);
  }
  let text = "";
  for (let i = 0; i < shown.length; i += 200) {
    const answer = await gitIn(
      repo.dir,
      [
        "diff",
        "--no-color",
        "--no-renames",
        "--no-textconv",
        "--no-ext-diff",
        base,
        tree,
        "--",
        ...shown.slice(i, i + 200),
      ],
      { env: { GIT_LITERAL_PATHSPECS: "1" } },
    );
    if (answer.code !== 0) throw new Error(`git diff failed: ${answer.stderr}`);
    text += answer.stdout.toString("utf8");
    if (Buffer.byteLength(text) > RUN_LIMITS.readBytes) {
      throw new KodelError(
        "PLUGIN_RESPONSE_TOO_LARGE",
        `the run's diff is more than ${RUN_LIMITS.readBytes} bytes`,
        undefined,
        { limit: RUN_LIMITS.readBytes },
      );
    }
  }
  return { diff: text, hidden };
}

async function head(
  binding: RunBinding,
  p: RunParams["host.run.head"],
): Promise<{ head: string; clean: boolean }> {
  const repo = repoOf(binding, p.repo);
  const { io } = ioFor(binding, repo, "head", false);
  const at = (await gitIn(repo.dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout
    .toString()
    .trim();
  const tree = (await gitIn(repo.dir, ["rev-parse", "--verify", "--quiet", "HEAD^{tree}"])).stdout
    .toString()
    .trim();
  // Clean: the working copy's tree is HEAD's. No `git status`: it would run what the agent put in a submodule's config.
  const now = await io.snapshot([]);
  return { head: at, clean: isObjectId(tree) && now === tree };
}

async function write(binding: RunBinding, p: RunParams["host.run.write"]): Promise<void> {
  const repo = repoOf(binding, p.repo);
  const path = pathOf(binding, "write", p.path);
  grant(binding, { write: { path, repo: repo.name } });
  const { io } = ioFor(binding, repo, "write", true);
  const what = `write ${JSON.stringify(path)}`;
  const at = await guarded(binding, what, () => inspectRunPath(repo.dir, path));
  await guarded(binding, what, () => io.write(path, p.text, at.mode ?? 0o644));
  await record(binding, { kind: "write", repo: repo.name, paths: [path] });
}

/** The most files one patch may change. */
const PATCH_MAX_FILES = 1_000;

const utf8 = (bytes: Buffer, path: string): string => {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new KodelError(
      "INVALID_ARGUMENTS",
      `${path} is not UTF-8 text: a patch changes only text files`,
    );
  }
};

async function apply(
  binding: RunBinding,
  p: RunParams["host.run.apply"],
): Promise<{ changed: string[] }> {
  const repo = repoOf(binding, p.repo);
  const parsed = parsePatch(p.patch);
  if ("problem" in parsed) throw denied(binding.plugin, `apply the patch: ${parsed.problem}`);
  if (parsed.files.length > PATCH_MAX_FILES) {
    throw invalid(`the patch changes ${parsed.files.length} files; at most ${PATCH_MAX_FILES}`);
  }
  // Every path of the patch is checked before anything is read or written: one refusal refuses the patch.
  const plan = parsed.files.map((f) => {
    const oldPath = f.oldPath === undefined ? undefined : pathOf(binding, "write", f.oldPath);
    const newPath = f.newPath === undefined ? undefined : pathOf(binding, "write", f.newPath);
    if (oldPath !== undefined) {
      grant(
        binding,
        f.op === "copy"
          ? { read: { path: oldPath, repo: repo.name } }
          : { write: { path: oldPath, repo: repo.name } },
      );
    }
    if (newPath !== undefined) grant(binding, { write: { path: newPath, repo: repo.name } });
    return { ...f, oldPath, newPath };
  });
  const { io } = ioFor(binding, repo, "apply", true);
  const results: { path: string; text?: string; mode: number }[] = [];
  let bytes = 0;
  await guarded(binding, "apply the patch", async () => {
    for (const f of plan) {
      let original: string | undefined;
      let mode = 0o644;
      if (f.op === "add") {
        if ((await inspectRunPath(repo.dir, f.newPath as string)).exists) {
          throw denied(binding.plugin, `apply the patch: ${f.newPath} exists already`);
        }
      } else {
        const from = f.oldPath as string;
        const at = await inspectRunPath(repo.dir, from);
        if (!at.exists)
          throw new KodelError("FILE_NOT_FOUND", `${from}: no such file in ${repo.name}`);
        // A file git ignores (.env) is reached only as `read` reaches it: by a rule with ignored: true.
        if (await ignored(repo.dir, from)) {
          grant(binding, { read: { path: from, repo: repo.name, ignored: true } });
        }
        mode = at.mode ?? mode;
        original = utf8(await io.read(from, RUN_LIMITS.writeBytes), from);
      }
      const next = applyHunks(original, f.hunks);
      if ("problem" in next) {
        throw new KodelError(
          "INVALID_ARGUMENTS",
          `the patch does not apply to ${f.oldPath ?? f.newPath}: ${next.problem}`,
        );
      }
      if (f.op === "delete") {
        if (next.text !== "") {
          throw new KodelError(
            "INVALID_ARGUMENTS",
            `the patch deletes ${f.oldPath} but leaves lines in it`,
          );
        }
        results.push({ path: f.oldPath as string, mode });
        continue;
      }
      if (f.op === "rename" || f.op === "copy") {
        if ((await inspectRunPath(repo.dir, f.newPath as string)).exists) {
          throw denied(binding.plugin, `apply the patch: ${f.newPath} exists already`);
        }
      }
      bytes += Buffer.byteLength(next.text);
      if (bytes > RUN_LIMITS.writeBytes) {
        throw invalid(`the patch writes more than ${RUN_LIMITS.writeBytes} bytes`);
      }
      results.push({ path: f.newPath as string, text: next.text, mode });
      if (f.op === "rename") results.push({ path: f.oldPath as string, mode });
    }
  });
  const written: string[] = [];
  try {
    await guarded(binding, "apply the patch", async () => {
      for (const r of results) {
        if (r.text === undefined) await io.remove(r.path);
        else await io.write(r.path, r.text, r.mode);
        written.push(r.path);
      }
    });
  } finally {
    // What was changed is said, even when the patch stopped halfway.
    if (written.length > 0)
      await record(binding, { kind: "apply", repo: repo.name, paths: written });
  }
  return { changed: written };
}

/** Commands of a plugin at once in one run. */
const running = new Map<string, number>();

async function exec(
  binding: RunBinding,
  p: RunParams["host.run.exec"],
  signal: AbortSignal | undefined,
): Promise<{ code: number; stdout: string; stderr: string; truncated?: string[] }> {
  const repo = repoOf(binding, p.repo);
  const argv = typeof p.command === "string" ? splitCommand(p.command) : [...p.command];
  if (!Array.isArray(argv)) throw invalid(`exec: ${argv.problem}`);
  grant(binding, { exec: { command: argv, repo: repo.name } });
  const { io, sandbox } = ioFor(binding, repo, "exec", true);
  const key = `${binding.plugin}\0${binding.run.id}`;
  const busy = running.get(key) ?? 0;
  if (busy >= RUN_LIMITS.execPerProcess) {
    throw new KodelError(
      "PLUGIN_RATE_LIMITED",
      `plugin "${binding.plugin}" already runs ${busy} commands in this run: wait for one to end`,
      undefined,
      { plugin: binding.plugin, retry_after_s: 5 },
    );
  }
  running.set(key, busy + 1);
  const written: string[] = [];
  try {
    const env: Record<string, string> = {};
    const source = binding.env ?? process.env;
    for (const name of BASE_ENV) {
      const v = source[name];
      if (v !== undefined) env[name] = v;
    }
    const result = await execInCopy({
      plugin: binding.plugin,
      dir: repo.dir,
      branch: repo.branch,
      argv,
      timeoutMs: (p.timeout_s ?? RUN_LIMITS.execDefaultS) * 1000,
      ...(signal === undefined ? {} : { signal }),
      sandbox,
      runIo: io,
      env,
      mayWrite: (path) => {
        const check = checkGranted(binding.permissions, binding.narrowed, {
          write: { path, repo: repo.name },
        });
        return check.decisions[0] ?? { kind: "write", allowed: false, reason: check.reason };
      },
      maxOutputBytes: RUN_LIMITS.execOutputBytes,
      onWritten: (path) => {
        written.push(path);
      },
    });
    return {
      code: result.code,
      stdout: result.stdout,
      stderr: result.stderr,
      ...(result.truncated === undefined ? {} : { truncated: result.truncated }),
    };
  } finally {
    const left = (running.get(key) ?? 1) - 1;
    if (left <= 0) running.delete(key);
    else running.set(key, left);
    if (written.length > 0) {
      await record(binding, {
        kind: "exec",
        repo: repo.name,
        paths: written,
        detail: JSON.stringify(argv),
      });
    }
  }
}

async function push(
  binding: RunBinding,
  p: RunParams["host.run.push"],
  signal?: AbortSignal,
): Promise<{ pushed: string }> {
  const repo = repoOf(binding, p.repo);
  if (binding.step?.push !== true) {
    throw denied(
      binding.plugin,
      "push on this step: the pipeline allows a push only on a step with push: true",
    );
  }
  grant(binding, { push: true });
  if (repo.clone) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `plugin "${binding.plugin}": push in a workspace of several repositories is not supported yet; a code-host step publishes it`,
    );
  }
  const branch = repo.branch;
  if (branch === undefined || branch === "") {
    throw denied(
      binding.plugin,
      "push: the run has no branch of its own (it works in the repository root)",
    );
  }
  const current = (await gitIn(repo.dir, ["symbolic-ref", "--quiet", "--short", "HEAD"])).stdout
    .toString()
    .trim();
  if (current !== branch) {
    throw denied(
      binding.plugin,
      `push: the working copy is ${current === "" ? "not on a branch" : `on "${current}"`}, not on the run's branch "${branch}"`,
    );
  }
  const originHead = (
    await gitIn(repo.dir, ["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
  ).stdout
    .toString()
    .trim()
    .replace(/^origin\//, "");
  const forbidden = [repo.baseBranch, originHead].filter(
    (b): b is string => b !== undefined && b !== "",
  );
  if (forbidden.includes(branch)) {
    throw denied(
      binding.plugin,
      `push to "${branch}": it is the repository's default branch or the base of the run's work`,
    );
  }
  // One commit, read once: the one checked is the one pushed, whatever the agent commits meanwhile.
  const sha = (await gitIn(repo.dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout
    .toString()
    .trim();
  if (!isObjectId(sha)) throw denied(binding.plugin, "push: the run's branch has no commit");
  const credential = binding.credential ?? (async () => undefined);
  if (repo.base !== undefined && isObjectId(repo.base)) {
    const since = async (from: string) =>
      nulPaths(await gitText(repo.dir, ["diff", "--name-only", "-z", "--no-renames", from, sha]));
    let paths = await since(repo.base);
    if (paths.some(isWorkflowPath) && repo.baseBranch !== undefined && repo.remote !== undefined) {
      // The base may have moved on, and the agent brought the branch up to date with it: what the base branch changed
      // meanwhile (a workflow of its own) is not the run's. Its fork is read against the base as the remote has it.
      const upstream = await readUpstream({
        cwd: repo.dir,
        base: repo.base,
        baseBranch: repo.baseBranch,
        head: sha,
        url: repo.remote,
        ...(tokenRemote(repo.remote) ? { token: await credential("github") } : {}),
      });
      // The run's own commits are those read in the node's repository: in this one the agent's refs (replace refs, a
      // commit-graph) could make the fork another commit.
      if (upstream !== undefined && upstream.fork !== repo.base) paths = upstream.workflowsOwn;
    }
    if (paths.some(isWorkflowPath)) grant(binding, { push: { workflows: true } });
  } else {
    // Without a base the commits of the push cannot be read for workflows: only a plugin allowed them pushes.
    grant(binding, { push: { workflows: true } });
  }
  // The checks above take time: a step that closed or a call given up on meanwhile pushes nothing.
  if (signal?.aborted || !(await binding.live())) {
    throw new KodelError(
      "PLUGIN_NO_RUN",
      `push: the step of run ${binding.run.id} ended before the push`,
      undefined,
      { plugin: binding.plugin, run: binding.run.id },
    );
  }
  let pushed: string;
  try {
    if (repo.remote === undefined) {
      throw denied(binding.plugin, "push: the node knows no remote of this repository to push to");
    }
    pushed = await pushRunHead({
      cwd: repo.dir,
      branch,
      credential,
      head: sha,
      pushUrl: repo.pushUrl ?? repo.remote,
      ...(repo.baseBranch === undefined ? {} : { baseBranch: repo.baseBranch }),
      ...(repo.base === undefined ? {} : { base: repo.base }),
    });
  } catch (error) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `plugin "${binding.plugin}": ${(error as Error).message}`,
      undefined,
      {
        plugin: binding.plugin,
      },
    );
  }
  await record(binding, { kind: "push", repo: repo.name, paths: [], detail: pushed });
  return { pushed };
}

/**
 * Bring the base branch of the run's work into the working copy's objects (`ctx.run.fetchBase`, e2e F28): the agent's
 * sandbox has no sign-in, so a pull request that conflicts with its base could never be brought up to date. The node
 * fetches it with its own sign-in into a repository of its own and copies the objects over (`fetchBaseInto`); the
 * agent merges the tip it is told. The `push` permission: the plugin reaches the code host with the node's sign-in, as
 * a push does. Nothing of the working copy changes, so no step needs `push: true`.
 */
async function fetchBase(
  binding: RunBinding,
  p: RunParams["host.run.fetchBase"],
  signal?: AbortSignal,
): Promise<{
  branch: string;
  tip: string;
  merged: boolean;
  behind: number;
  conflicts?: string[];
}> {
  const repo = repoOf(binding, p.repo);
  grant(binding, { push: true });
  if (repo.clone) {
    throw new KodelError(
      "PLUGIN_FAILED",
      `plugin "${binding.plugin}": fetchBase in a workspace of several repositories is not supported yet`,
    );
  }
  const branch = repo.baseBranch;
  if (branch === undefined || branch === "") {
    throw denied(binding.plugin, "fetchBase: the node knows no base branch of the run's work");
  }
  if (repo.remote === undefined) {
    throw denied(binding.plugin, "fetchBase: the node knows no remote of this repository");
  }
  const head = (await gitIn(repo.dir, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"])).stdout
    .toString()
    .trim();
  if (!isObjectId(head)) throw denied(binding.plugin, "fetchBase: the run's branch has no commit");
  const credential = binding.credential ?? (async () => undefined);
  try {
    const fetched = await fetchBaseInto({
      cwd: repo.dir,
      head,
      baseBranch: branch,
      url: repo.remote,
      ...(tokenRemote(repo.remote) ? { token: await credential("github") } : {}),
    });
    const { pack, ...answer } = fetched;
    if (pack !== undefined && pack.length > 0) {
      // A call given up on, or a step that closed meanwhile, puts nothing into the run's objects.
      if (signal?.aborted || !(await binding.live())) {
        throw new KodelError(
          "PLUGIN_NO_RUN",
          `fetchBase: the step of run ${binding.run.id} ended before the base was brought in`,
          undefined,
          { plugin: binding.plugin, run: binding.run.id },
        );
      }
      // Taken in by git inside the run's sandbox, the agent's own: its repository (a link it planted in place of
      // `objects/pack`, a `commondir` pointing elsewhere) reaches only what the agent may write anyway.
      const r = await runInBox(
        binding.sandbox(),
        repo.dir,
        ["git", "index-pack", "--stdin", "--fix-thin"],
        {
          input: pack,
          env: binding.env ?? process.env,
          maxBytes: 64 * 1024,
        },
      );
      if (r.code !== 0) throw new Error(`${branch} could not be put into the run's repository`);
    }
    return { branch, ...answer };
  } catch (error) {
    if (error instanceof KodelError) throw error;
    throw new KodelError(
      "PLUGIN_FAILED",
      `plugin "${binding.plugin}": ${(error as Error).message}`,
      undefined,
      { plugin: binding.plugin },
    );
  }
}

/**
 * Answer one `host.run.*` call of a plugin for the run it is bound to. The answer is what the method returns to the
 * plugin; a refusal is a `KodelError` the runtime sends back as the call's error (its code in `data.code`).
 */
export async function callRun(
  binding: RunBinding | undefined,
  method: string,
  params: unknown,
  signal?: AbortSignal,
): Promise<unknown> {
  if (!isRunMethod(method)) throw invalid(`${method} is not a method of ctx.run`);
  if (binding === undefined) {
    throw new KodelError(
      "PLUGIN_NO_RUN",
      `${method.slice("host.".length)} was called outside a run: ctx.run exists only on a run's step, hook, check or screen`,
    );
  }
  if (!(await binding.live())) {
    throw new KodelError(
      "PLUGIN_NO_RUN",
      `the run ${binding.run.id} has ended: its working copy is no longer the plugin's to use`,
      undefined,
      { plugin: binding.plugin, run: binding.run.id },
    );
  }
  const parsed = parseRunParams(method, params);
  if ("problem" in parsed) throw invalid(parsed.problem);
  const m: RunMethod = method;
  switch (m) {
    case "host.run.read":
      return read(binding, parsed.params as RunParams["host.run.read"]);
    case "host.run.files":
      return files(binding, parsed.params as RunParams["host.run.files"]);
    case "host.run.diff":
      return diff(binding, parsed.params as RunParams["host.run.diff"]);
    case "host.run.head":
      return head(binding, parsed.params as RunParams["host.run.head"]);
    case "host.run.write":
      await write(binding, parsed.params as RunParams["host.run.write"]);
      return {};
    case "host.run.apply":
      return apply(binding, parsed.params as RunParams["host.run.apply"]);
    case "host.run.exec":
      return exec(binding, parsed.params as RunParams["host.run.exec"], signal);
    case "host.run.push":
      return push(binding, parsed.params as RunParams["host.run.push"], signal);
    case "host.run.fetchBase":
      return fetchBase(binding, parsed.params as RunParams["host.run.fetchBase"], signal);
  }
}
