/**
 * The processes of plugins of api 2 (part 3): one per plugin and project, so a request never meets the permissions or
 * the `storageDir` of another project.
 *
 * - A process starts at its first call and stops after `idleMs` without one; the next call starts it again.
 * - A change of what the process was started with (its options, its permissions, its code: the `fingerprint`) starts a
 *   new process for the next call; the old one finishes the calls it has and then stops. No call in flight is lost.
 * - A process that died is replaced at the next call.
 */
import { createHash } from "node:crypto";
import { PLUGIN_RUNTIME_LIMITS } from "@kodel-ai/pipeline-core/plugins";
import type { PluginProcess } from "./process";

export interface PoolKey {
  plugin: string;
  project: string;
  /** What the process was started with: a different one starts a new process. */
  fingerprint: string;
}

interface Entry {
  fingerprint: string;
  ready: Promise<PluginProcess>;
  /** Set once the process answered `initialize`: before that it is starting, not dead. */
  started?: PluginProcess;
  inflight: number;
  retiring: boolean;
  idle?: NodeJS.Timeout;
}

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

  constructor(o: { idleMs?: number } = {}) {
    this.idleMs = o.idleMs ?? PLUGIN_RUNTIME_LIMITS.idleMs;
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
    const name = `${key.plugin}\u0000${key.project}`;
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
      fresh.ready.catch(() => {
        if (this.entries.get(name) === fresh) this.entries.delete(name);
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
    const entry = this.entries.get(`${key.plugin}\u0000${key.project}`);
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

  private async stopEntry(entry: Entry): Promise<void> {
    try {
      const proc = await entry.ready;
      await proc.stop();
    } catch {
      // it never started, or it is gone already
    }
  }

  /** Stop every process (the node stops, or the plugin was removed: `plugin` alone). */
  async close(plugin?: string): Promise<void> {
    const all: Promise<void>[] = [];
    for (const [name, entry] of this.entries) {
      if (plugin !== undefined && !name.startsWith(`${plugin}\u0000`)) continue;
      this.entries.delete(name);
      entry.retiring = true;
      if (entry.idle !== undefined) clearTimeout(entry.idle);
      all.push(this.stopEntry(entry));
    }
    await Promise.all(all);
  }
}
