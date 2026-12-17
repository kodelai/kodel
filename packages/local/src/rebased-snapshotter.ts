/**
 * The changes of a run whose branch was brought up to date with its base (`upstream.ts`): what the base branch changed
 * meanwhile is in the run's files, and is not the run's. A `diff` check, the files a person is shown at a gate and the
 * run's list of changes leave it out.
 *
 * A path is left out of the changes from tree `from` to tree `to` when `from` holds it as the run's base commit did and
 * `to` holds it as the base branch has it at the run's fork: the change is the base branch's, whole. A path both the
 * base branch and the run changed is counted whole, the base's lines with the run's: more is shown, never less.
 */

import type { ChangeSet } from "@kodel-ai/pipeline-core";
import type { FileStat, Snapshotter } from "./git";
import { checkTreeId, type Deadline, git } from "./git-run";
import type { PatchOptions, PatchOutput } from "./patch";

/** Where the run's work began, and where its branch leaves the base branch now (a later commit of it). */
export interface MovedBase {
  base: string;
  fork: string;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The raw entries of a diff, per path relative to `cwd`: the side before and after, mode and object. */
async function rawDiff(cwd: string, from: string, to: string): Promise<Map<string, string>> {
  const { stdout } = await git(
    [
      "diff",
      "--raw",
      "-z",
      "--no-abbrev",
      "--no-renames",
      "--no-textconv",
      "--no-ext-diff",
      "--relative",
      "--end-of-options",
      from,
      to,
    ],
    cwd,
  );
  const out = new Map<string, string>();
  const parts = stdout.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const meta = parts[i] ?? "";
    const path = parts[i + 1] ?? "";
    if (!meta.startsWith(":") || path === "") continue;
    // ":<mode before> <mode after> <object before> <object after> <status>": the status is left out.
    out.set(path, meta.slice(1).split(" ").slice(0, 4).join(" "));
  }
  return out;
}

export class RebasedSnapshotter implements Snapshotter {
  constructor(
    private readonly inner: Snapshotter,
    /** Read at each question: `undefined` when the base did not move, or that cannot be told. */
    private readonly moved: () => Promise<MovedBase | undefined>,
  ) {}

  get root(): string {
    return this.inner.root;
  }

  isRepo(timeoutMs?: number): Promise<boolean> {
    return this.inner.isRepo(timeoutMs);
  }

  snapshot(deadline?: Deadline): Promise<string> {
    return this.inner.snapshot(deadline);
  }

  async snapshotOfCommit(commit: string): Promise<string> {
    if (this.inner.snapshotOfCommit === undefined) {
      throw new Error("the files of a commit cannot be read here");
    }
    return this.inner.snapshotOfCommit(commit);
  }

  /** The paths whose change from `from` to `to` is the base branch's, whole. */
  async upstreamOnly(from: string, to: string): Promise<Set<string>> {
    checkTreeId(from, "the first snapshot");
    checkTreeId(to, "the second snapshot");
    const moved = await this.moved().catch(() => undefined);
    if (moved === undefined || moved.base === moved.fork) return new Set();
    if (!OBJECT_ID.test(moved.base) || !OBJECT_ID.test(moved.fork)) return new Set();
    const [upstream, ours] = await Promise.all([
      rawDiff(this.root, moved.base, moved.fork),
      rawDiff(this.root, from, to),
    ]);
    const out = new Set<string>();
    for (const [path, entry] of ours) if (upstream.get(path) === entry) out.add(path);
    return out;
  }

  async numstat(from: string, to: string): Promise<FileStat[]> {
    const [all, upstream] = await Promise.all([
      this.inner.numstat(from, to),
      this.upstreamOnly(from, to),
    ]);
    return upstream.size === 0 ? all : all.filter((f) => !upstream.has(f.path));
  }

  async changes(from: string, to: string): Promise<ChangeSet> {
    const changes: ChangeSet = {};
    for (const f of await this.numstat(from, to)) {
      const lines = f.binary ? 1 : f.added + f.removed;
      if (lines > 0) changes[f.path] = lines;
    }
    return changes;
  }

  async changesSince(baseline: string): Promise<ChangeSet> {
    return this.changes(baseline, await this.snapshot());
  }

  async patch(
    from: string,
    to: string,
    path: string,
    maxBytes?: number,
    redact?: (text: string) => string,
    context?: number,
  ): Promise<{ text: string; truncated: boolean }> {
    if ((await this.upstreamOnly(from, to)).has(path)) return { text: "", truncated: false };
    return this.inner.patch(from, to, path, maxBytes, redact, context);
  }

  async patchSince(
    baseline: string,
    path: string,
    redact?: (text: string) => string,
    context?: number,
  ): Promise<{ text: string; truncated: boolean }> {
    return this.patch(baseline, await this.snapshot(), path, undefined, redact, context);
  }

  /** The whole patch a run keeps of a hand-in (`history.changes`) is kept as the files say. */
  patchBetween(from: string, to: string, options: PatchOptions): Promise<PatchOutput> {
    return this.inner.patchBetween(from, to, options);
  }
}
