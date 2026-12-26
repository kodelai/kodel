/**
 * The processes of plugins (part 3): one per plugin and project, so a request never meets the permissions or
 * the `storageDir` of another project.
 *
 * - A process starts at its first call and stops after `idleMs` without one; the next call starts it again.
 * - A change of what the process was started with (its options, its permissions, its code: the `fingerprint`) starts a
 *   new process for the next call; the old one finishes the calls it has and then stops. No call in flight is lost.
 * - A process that died is replaced at the next call.
 * - A key with `valid` (the person's trust of the plugin, part 4) is checked before every call and, while its process
 *   lives, every `watchMs`: once it fails, no call starts the plugin again and its process stops at once, the calls
 *   in flight with it. Revoking trust or removing the plugin thus reaches the runs already going.
 */
import { createHash } from "node:crypto";
import { KodelError } from "@kodel-ai/pipeline-core";
import { PLUGIN_RUNTIME_LIMITS, type ProcessRole } from "@kodel-ai/pipeline-core/plugins";
import type { PluginProcess } from "./process";

export interface PoolKey {
  plugin: string;
  project: string;
  /**
   * The role of the process (`steps`, `tools`, `views`, …): one process per role, so a call of a view never shares a
   * process, its limits or its call ids with the work of a run. One process for the plugin and project when absent.
   */
  role?: ProcessRole;
  /** What the process was started with: a different one starts a new process. */
  fingerprint: string;
  /**
   * Whether the plugin may still run: false (or a throw) refuses the call with `PLUGIN_UNTRUSTED` and stops the
   * process. Asked before each call and while the process lives.
   */
  valid?: () => Promise<boolean>;
}

interface Entry {
  fingerprint: string;
  ready: Promise<PluginProcess>;
  /** Set once the process answered `initialize`: before that it is starting, not dead. */
  started?: PluginProcess;
  inflight: number;
  retiring: boolean;
  idle?: NodeJS.Timeout;
  watch?: NodeJS.Timeout;
}

/** The name a key's process is kept under: the plugin, the project and, when given, the role. */
const entryName = (key: PoolKey): string =>
  `${key.plugin}\u0000${key.project}${key.role === undefined ? "" : `\u0000${key.role}`}`;

/** How often the pool asks whether a live process may still run (`PoolKey.valid`). */
export const POOL_WATCH_MS = 5_000;

/** The fingerprint of a start: its options, permissions and code, in a stable order. */
export function fingerprintOf(parts: Record<string, unknown>): string {
  const stable = (v: unknown): unknown =>
    v !== null && typeof v === "object" && !Array.isArray(v)
      ? Object.fromEntries(
          Object.keys(v)
            .sort()
            .map((k) => [k, stable((v as Record<string, unknown>)[k])]),
        )
      : Array.isArray(v)
        ? v.map(stable)
        : v;
  return createHash("sha256")
    .update(JSON.stringify(stable(parts)))
    .digest("hex");
}

export class PluginProcessPool {
  private readonly entries = new Map<string, Entry>();
  private readonly idleMs: number;
  private readonly watchMs: number;

  constructor(o: { idleMs?: number; watchMs?: number } = {}) {
    this.idleMs = o.idleMs ?? PLUGIN_RUNTIME_LIMITS.idleMs;
    this.watchMs = o.watchMs ?? POOL_WATCH_MS;
  }

  /** The processes now kept (for tests and the plugin screen). */
  get size(): number {
    return this.entries.size;
  }

  /**
   * Run `work` with the process of a plugin and project, started by `make` when there is none or it was started with
   * something else.
   */
  async use<T>(
    key: PoolKey,
    make: () => PluginProcess,
    work: (proc: PluginProcess) => Promise<T>,
  ): Promise<T> {
    const name = entryName(key);
    if (key.valid !== undefined && !(await stillValid(key.valid))) {
      await this.close(key.plugin, key.project, { revoked: true });
      throw new KodelError(
        "PLUGIN_UNTRUSTED",
        `plugin "${key.plugin}" is no longer trusted here: only the person can turn it on again`,
        undefined,
        { plugin: key.plugin },
      );
    }
    let entry = this.entries.get(name);
    if (
      entry !== undefined &&
      (entry.fingerprint !== key.fingerprint ||
        (entry.started !== undefined && !entry.started.alive))
    ) {
      this.retire(name, entry);
      entry = undefined;
    }
    if (entry === undefined) {
      const proc = make();
      const fresh: Entry = {
        fingerprint: key.fingerprint,
        inflight: 0,
        retiring: false,
        ready: proc.start().then(() => {
          fresh.started = proc;
          return proc;
        }),
      };
      entry = fresh;
      this.entries.set(name, fresh);
      const valid = key.valid;
      if (valid !== undefined) {
        // The person may take the trust away while the process lives: it stops then, not at its next call.
        fresh.watch = setInterval(() => {
          void stillValid(valid).then((ok) => {
            if (!ok && !fresh.retiring) {
              if (this.entries.get(name) === fresh) this.entries.delete(name);
              fresh.retiring = true;
              void this.stopEntry(fresh, true);
            }
          });
        }, this.watchMs);
        fresh.watch.unref?.();
      }
      fresh.ready.catch(() => {
        if (this.entries.get(name) === fresh) this.entries.delete(name);
        if (fresh.watch !== undefined) clearInterval(fresh.watch);
        fresh.watch = undefined;
      });
    }
    const current = entry;
    current.inflight += 1;
    if (current.idle !== undefined) clearTimeout(current.idle);
    current.idle = undefined;
    try {
      return await work(await current.ready);
    } finally {
      current.inflight -= 1;
      this.settle(name, current);
    }
  }

  /**
   * The process now running for exactly this key (same fingerprint, started, alive, not retiring), or none. Nothing is
   * started and its idle time is not renewed: what a plugin asks for itself (`host.tools.changed()`) never keeps a
   * process alive or brings back one started with other options or code.
   */
  running(key: PoolKey): PluginProcess | undefined {
    const entry = this.entries.get(entryName(key));
    if (entry === undefined || entry.retiring || entry.fingerprint !== key.fingerprint)
      return undefined;
    const proc = entry.started;
    return proc?.alive === true ? proc : undefined;
  }

  private retire(name: string, entry: Entry): void {
    if (this.entries.get(name) === entry) this.entries.delete(name);
    entry.retiring = true;
    if (entry.idle !== undefined) clearTimeout(entry.idle);
    if (entry.inflight === 0) void this.stopEntry(entry);
  }

  private settle(name: string, entry: Entry): void {
    if (entry.inflight > 0) return;
    if (entry.retiring) {
      void this.stopEntry(entry);
      return;
    }
    entry.idle = setTimeout(() => {
      if (entry.inflight > 0) return;
      this.retire(name, entry);
    }, this.idleMs);
    entry.idle.unref?.();
  }

  /** `revoked`: killed at once, its calls failing, rather than let finish (the person took its trust away). */
  private async stopEntry(entry: Entry, revoked = false): Promise<void> {
    if (entry.watch !== undefined) clearInterval(entry.watch);
    entry.watch = undefined;
    if (entry.idle !== undefined) clearTimeout(entry.idle);
    try {
      const proc = await entry.ready;
      if (revoked) proc.kill("the person took its trust away");
      else await proc.stop();
    } catch {
      // it never started, or it is gone already
    }
  }

  /**
   * Stop processes at once, with the calls they have: every one (the node stops), a plugin's (it was removed or its
   * trust taken away), or a plugin's in one project.
   */
  async close(plugin?: string, project?: string, o: { revoked?: boolean } = {}): Promise<void> {
    const all: Promise<void>[] = [];
    for (const [name, entry] of this.entries) {
      if (plugin !== undefined && !name.startsWith(`${plugin}\u0000`)) continue;
      // Every role's process of the plugin and project.
      if (project !== undefined && !`${name}\u0000`.startsWith(`${plugin}\u0000${project}\u0000`))
        continue;
      this.entries.delete(name);
      entry.retiring = true;
      if (entry.idle !== undefined) clearTimeout(entry.idle);
      all.push(this.stopEntry(entry, o.revoked === true));
    }
    await Promise.all(all);
  }
}

const stillValid = async (valid: () => Promise<boolean>): Promise<boolean> => {
  try {
    return await valid();
  } catch {
    return false;
  }
};
