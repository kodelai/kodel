/**
 * The dynamic tools a node keeps (part 8 of the plugin api): the last list each plugin's process gave for a project, read
 * and checked by `readDynamicTools`. A list is asked
 *
 * - when a process starts (a call finds that the process it runs on is not the one that gave the list: the process
 *   restarted, or its options or secrets changed and the pool started a new one);
 * - when the plugin calls `host.tools.changed()`, at most once in `DYNAMIC_TOOLS_LIMITS.changedMs`.
 *
 * Whoever serves the tools listens (`onChange`) and tells its agents (`notifications/tools/list_changed`). A list that
 * cannot be read gives no tool (fail closed): the reason is kept with it.
 */
import {
  DYNAMIC_TOOLS_LIMITS,
  type DynamicToolList,
  plainDynamicText,
  readDynamicTools,
  sameDynamicTools,
} from "@kodel-ai/pipeline-core/plugins";
import type { PluginProcess } from "./process";

export interface DynamicKey {
  plugin: string;
  /** The project the process serves; `@manager` for the node's manager. */
  project: string;
}

/** What the node knows of a plugin's dynamic list for a project. */
export interface KeptDynamicList extends DynamicToolList {
  /** When the list was read. */
  at: number;
  /** Why no list could be read (the plugin failed or answered something else); `tools` is empty then. */
  error?: string;
}

interface Kept {
  list: KeptDynamicList;
  /** The process that gave it: a call on another process asks again first. */
  by: PluginProcess;
}

const name = (k: DynamicKey) => `${k.plugin}\u0000${k.project}`;

export class DynamicToolsKeeper {
  private readonly kept = new Map<string, Kept>();
  private readonly asking = new Map<
    string,
    { by: PluginProcess; list: Promise<KeptDynamicList> }
  >();
  private readonly lastAsked = new Map<string, number>();
  /** The pending ask of `changed()` per key, with the newest way to ask (that of the process that asked last). */
  private readonly timers = new Map<
    string,
    { timer: NodeJS.Timeout; again: () => Promise<unknown> }
  >();
  private readonly listeners = new Set<(key: DynamicKey) => void>();

  constructor(private readonly now: () => number = Date.now) {}

  /** The last list of a plugin for a project, if one was read. */
  current(key: DynamicKey): KeptDynamicList | undefined {
    return this.kept.get(name(key))?.list;
  }

  /** Whether `proc` gave the list kept now (else a call on it asks again first: its `call`s are not known). */
  listedBy(key: DynamicKey, proc: PluginProcess): boolean {
    return this.kept.get(name(key))?.by === proc;
  }

  /** Be told when a plugin's list changed; returns the way to stop. */
  onChange(fn: (key: DynamicKey) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * Ask `proc` for its list now and keep it; one ask at a time per process. `fresh`: the plugin said its list changed,
   * so an ask already going (begun before that) is waited for and a new one made.
   */
  async ask(
    key: DynamicKey,
    proc: PluginProcess,
    fixed: readonly string[],
    fresh = false,
  ): Promise<KeptDynamicList> {
    const k = name(key);
    const going = this.asking.get(k);
    if (going !== undefined && going.by === proc) {
      if (!fresh) return going.list;
      await going.list.catch(() => undefined);
      return this.ask(key, proc, fixed);
    }
    const list = this.read(key, proc, fixed);
    this.asking.set(k, { by: proc, list });
    try {
      return await list;
    } finally {
      if (this.asking.get(k)?.list === list) this.asking.delete(k);
    }
  }

  private async read(
    key: DynamicKey,
    proc: PluginProcess,
    fixed: readonly string[],
  ): Promise<KeptDynamicList> {
    const k = name(key);
    this.lastAsked.set(k, this.now());
    let list: KeptDynamicList;
    try {
      const answer = await proc.call(
        "tools.dynamic.list",
        {},
        { timeoutMs: DYNAMIC_TOOLS_LIMITS.listMs },
      );
      const read = readDynamicTools((answer as { tools?: unknown } | null)?.tools, {
        plugin: key.plugin,
        fixed,
      });
      list = { ...read, at: this.now() };
    } catch (error) {
      list = {
        tools: [],
        refused: [],
        at: this.now(),
        error: plainDynamicText(error instanceof Error ? error.message : String(error), 1000),
      };
    }
    const before = this.kept.get(k)?.list;
    this.kept.set(k, { list, by: proc });
    if (before === undefined ? list.tools.length > 0 : !sameDynamicTools(before.tools, list.tools))
      this.emit(key);
    return list;
  }

  /**
   * The plugin asked to be listed again (`host.tools.changed()`): `again` asks through the pool, now or, within
   * `changedMs` of the last ask, once that time is up. Several asks in that time make one.
   */
  changed(key: DynamicKey, again: () => Promise<unknown>): void {
    const k = name(key);
    const pending = this.timers.get(k);
    if (pending !== undefined) {
      pending.again = again;
      return;
    }
    const wait = Math.max(
      0,
      (this.lastAsked.get(k) ?? 0) + DYNAMIC_TOOLS_LIMITS.changedMs - this.now(),
    );
    const timer = setTimeout(() => {
      const entry = this.timers.get(k);
      this.timers.delete(k);
      void entry?.again().catch(() => undefined);
    }, wait);
    timer.unref?.();
    this.timers.set(k, { timer, again });
  }

  /** Forget the lists of a plugin (it was removed or is no longer trusted), or all of them. */
  forget(plugin?: string): void {
    for (const [k, { timer }] of this.timers) {
      if (plugin !== undefined && !k.startsWith(`${plugin}\u0000`)) continue;
      clearTimeout(timer);
      this.timers.delete(k);
    }
    for (const k of [...this.kept.keys()]) {
      if (plugin !== undefined && !k.startsWith(`${plugin}\u0000`)) continue;
      this.kept.delete(k);
      this.lastAsked.delete(k);
    }
  }

  private emit(key: DynamicKey): void {
    for (const fn of [...this.listeners]) {
      try {
        fn(key);
      } catch {
        // a listener's fault is its own
      }
    }
  }
}

/** The dynamic lists of this process's plugins (one keeper per node process, beside the pool). */
export const dynamicTools = new DynamicToolsKeeper();
