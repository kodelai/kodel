/**
 * The person's trust of a plugin, held by the process that runs it (plugin api 2, part 4: revocation). Taking the
 * trust away, removing the plugin, changing its permissions or updating it writes or removes its record; every process
 * started under the old record stops: at its next call, and, while it lives, within `TRUST_WATCH_MS` without one.
 *
 * A record that is gone, or one that no longer fits what the process holds, refuses every call after it
 * (`PLUGIN_UNTRUSTED`). A record written anew that still trusts what the process holds (the person changed its
 * permissions, or trusted it again) is taken: the process stops, and the next call starts it under the new grant.
 */
import { KodelError } from "@kodel-ai/pipeline-core";
import type { TrustRecord } from "@kodel-ai/pipeline-core/plugins";
import type { PluginStore } from "./store";

/** How often a live process asks whether its trust still holds. */
export const TRUST_WATCH_MS = 5_000;

export interface TrustHooks {
  /** Stop the process at once, with the calls it has. */
  stop(): void;
  /**
   * Read the plugin again under the record as it is now (`PluginStore.prepare`) and return that record; throws when it
   * is not trusted as the process holds it.
   */
  reload(): Promise<TrustRecord>;
}

export class TrustGuard {
  private lost: KodelError | undefined;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: PluginStore,
    private readonly project: string,
    private readonly plugin: string,
    private record: TrustRecord,
    private readonly watchMs: number = TRUST_WATCH_MS,
  ) {}

  private refused(cause?: unknown): KodelError {
    const why = cause instanceof Error ? `: ${cause.message}` : "";
    return new KodelError(
      "PLUGIN_UNTRUSTED",
      `the trust of plugin "${this.plugin}" was taken away or no longer fits since it started${why}`,
      undefined,
      { plugin: this.plugin },
    );
  }

  /**
   * Before a call: throws `PLUGIN_UNTRUSTED` when the trust was taken away. A record written anew stops the process
   * and reads the plugin again under it; one that cannot be taken refuses this call and every later one.
   */
  async check(hooks: TrustHooks): Promise<void> {
    if (this.lost !== undefined) throw this.lost;
    if (await this.store.stillTrusted(this.project, this.plugin, this.record)) return;
    hooks.stop();
    const now = await this.store.readTrust(this.project, this.plugin).catch(() => undefined);
    if (now === undefined) {
      this.lost = this.refused();
      this.halt();
      throw this.lost;
    }
    try {
      this.record = await hooks.reload();
    } catch (e) {
      this.lost = this.refused(e);
      this.halt();
      throw this.lost;
    }
  }

  /** Ask every `watchMs` while a process lives; a record that changed stops it (the next call reads it again). */
  watch(stop: () => void): void {
    this.halt();
    this.timer = setInterval(() => {
      void this.store
        .stillTrusted(this.project, this.plugin, this.record)
        .then((ok) => {
          if (!ok) {
            this.halt();
            stop();
          }
        })
        .catch(() => undefined);
    }, this.watchMs);
    this.timer.unref?.();
  }

  /** Stop asking (the process ended or was closed). */
  halt(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
