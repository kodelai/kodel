/** The usage data of this machine, made for this process (`docs/telemetry.md`). */
import { createHash, randomUUID } from "node:crypto";
import { release } from "node:os";
import { BUILD, IS_RELEASE } from "../build-info";
import type { Collector } from "./collect";
import { createSender, localReceiver } from "./sender";
import { TelemetryService } from "./service";
import { changeTelemetryState, readTelemetryState } from "./state-file";

export { TelemetryService } from "./service";

/** A UUID of version 8 (made by a rule of our own) from the hash of a text. */
export function uuidOf(text: string): string {
  const h = createHash("sha256").update(text).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-8${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

export function createTelemetry(options: {
  base: string;
  env: Record<string, string | undefined>;
  collect?: Collector;
}): TelemetryService {
  const local = localReceiver(options.env);
  return new TelemetryService({
    base: options.base,
    env: options.env,
    version: BUILD.version,
    release: IS_RELEASE,
    local: local !== undefined,
    zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
    system: { platform: process.platform, arch: process.arch, release: release() },
    now: Date.now,
    uuid: randomUUID,
    uuidOf,
    sender: createSender({
      fetch: (url, init) => fetch(url, init),
      now: Date.now,
      ...(local === undefined
        ? {
            kept: {
              read: async () => (await readTelemetryState(options.base)).receiver,
              write: async (receiver) => {
                // Only beside an answer that is still a yes.
                await changeTelemetryState(options.base, ({ receiver: _old, ...rest }) =>
                  rest.consent !== "on"
                    ? undefined
                    : { ...rest, ...(receiver === undefined ? {} : { receiver }) },
                );
              },
            },
          }
        : { local }),
    }),
    ...(options.collect === undefined ? {} : { collect: options.collect }),
  });
}
