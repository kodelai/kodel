/**
 * The person's trust of a plugin, held by the process that runs it (plugin api 2, part 4: revocation). Taking the
 * trust away, removing the plugin, changing its permissions or updating it writes or removes its record; every process
 * started under the old record stops: at its next call, and, while it lives, within `TRUST_WATCH_MS` without one. A call
 * after that is refused (`PLUGIN_UNTRUSTED`), so a run already going gets no more of the plugin.
 */
import { KodelError } from "@kodel-ai/pipeline-core";
import type { TrustRecord } from "@kodel-ai/pipeline-core/plugins";
import type { PluginStore } from "./store";

/** How often a live process asks whether its trust still holds. */
export const TRUST_WATCH_MS = 5_000;

export class TrustGuard {
  private lost = false;
  private timer: NodeJS.Timeout | undefined;

  constructor(
    private readonly store: PluginStore,
    private readonly project: string,
    private readonly plugin: string,
    private readonly record: TrustRecord,
    private readonly watchMs: number = TRUST_WATCH_MS,
  ) {}

  private refused(): KodelError {
    return new KodelError(
      "PLUGIN_UNTRUSTED",
      `the trust of plugin "${this.plugin}" was taken away or changed since it started: only the person can turn it on again`,
      undefined,
      { plugin: this.plugin },
    );
  }

  /** Throws `PLUGIN_UNTRUSTED` (and calls `onLost` once) when the record is not the one the process started under. */
  async check(onLost: () => void): Promise<void> {
    if (!this.lost && !(await this.store.stillTrusted(this.project, this.plugin, this.record))) {
      this.lost = true;
      this.stop();
      onLost();
    }
    if (this.lost) throw this.refused();
  }

  /** Ask every `watchMs` while a process lives; `onLost` stops it. */
  watch(onLost: () => void): void {
    this.stop();
    this.timer = setInterval(() => {
      void this.check(onLost).catch(() => undefined);
    }, this.watchMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
  }
}
