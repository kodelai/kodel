/**
 * The changes of a run whose branch was brought up to date with its base (`upstream.ts`): what the base branch changed
 * meanwhile is in the run's files, and is not the run's. A `diff` check, the files a person is shown at a gate and the
 * run's list of changes leave it out. So is a change the base branch already holds as the run has it: the work of an
 * earlier run of the task that was merged (squashed or not) is not this run's.
 *
 * A path is left out of the changes from tree `from` to tree `to` when `from` holds it as the run's base commit did and
 * `to` holds it as the base branch has it at the run's fork: the change is the base branch's, whole. A path both the
 * base branch and the run changed is counted whole, the base's lines with the run's: more is shown, never less.
 */

import type { ChangeSet } from "@kodel-ai/pipeline-core";
import type { FileStat, Snapshotter } from "./git";
import { checkTreeId, type Deadline, git, repoPrefix } from "./git-run";
import type { PatchOptions, PatchOutput } from "./patch";
import { RAW_DIFF, rawEntries } from "./upstream";

/** Where the run's work began, where its branch leaves the base branch now, and what the base changed between. */
export interface MovedBase {
  base: string;
  fork: string;
  /**
   * The base branch's change from `base` to `fork`, entry by entry per path from the repository's top
   * (`Upstream.raw`): read in the node's own repository, never in the run's.
   */
  raw: Map<string, string>;
  /** The base branch's tip on the remote, and what it holds against `base` (`Upstream.inBase`). */
  tip: string;
  inBase: Map<string, string>;
}

const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** The raw entries of a diff of two snapshots (trees), per path relative to `cwd`. */
async function rawDiff(cwd: string, from: string, to: string): Promise<Map<string, string>> {
  const { stdout } = await git([...RAW_DIFF, "--relative", "--end-of-options", from, to], cwd);
  return rawEntries(stdout);
}

/** The sets already told, per repository, fork and pair of snapshots: a gate's view asks once per file. */
const told = new Map<string, Set<string>>();
const TOLD_MAX = 256;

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
    if (moved === undefined || (moved.raw.size === 0 && moved.inBase.size === 0)) return new Set();
    if (![moved.base, moved.fork, moved.tip].every((id) => OBJECT_ID.test(id))) return new Set();
    const key = `${this.root}\0${moved.base}\0${moved.fork}\0${moved.tip}\0${from}\0${to}`;
    const known = told.get(key);
    if (known !== undefined) return known;
    const [prefix, ours] = await Promise.all([repoPrefix(this.root), rawDiff(this.root, from, to)]);
    const under = prefix === "" ? "" : `${prefix}/`;
    const out = new Set<string>();
    for (const [path, entry] of ours) {
      const top = `${under}${path}`;
      if (moved.raw.get(top) === entry || moved.inBase.get(top) === entry) out.add(path);
    }
    if (told.size >= TOLD_MAX) {
      const oldest = told.keys().next().value;
      if (oldest !== undefined) told.delete(oldest);
    }
    told.set(key, out);
    return out;
  }

  /** The paths the last list of changes left out as the base's: what a person is told was not counted. */
  leftOut: string[] = [];

  async numstat(from: string, to: string): Promise<FileStat[]> {
    const [all, upstream] = await Promise.all([
      this.inner.numstat(from, to),
      this.upstreamOnly(from, to),
    ]);
    this.leftOut = all.filter((f) => upstream.has(f.path)).map((f) => f.path);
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
