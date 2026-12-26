/**
 * The calls to kodel's receiver (`docs/telemetry.md`, "Where it goes"): the address first, then the events, or a
 * deletion. Nothing here decides whether to send: `service.ts` does, and calls this only after the person agreed (a
 * deletion after they took it back).
 */
import {
  CONFIG_URL,
  DELETE_URL,
  isReceiver,
  type ReceiverConfig,
  receiverConfig,
  type SendResult,
  type UsageBatch,
} from "@kodel-ai/node-client/telemetry";

const TIMEOUT_MS = 10_000;

export type SenderFetch = (url: string, init: RequestInit) => Promise<Response>;

export interface Sender {
  /** `region`: the receiver says nothing is collected here. */
  send(batch: UsageBatch): Promise<SendResult | "region">;
  /** Whether the receiver confirmed that everything under the id is gone. */
  forget(installId: string): Promise<boolean>;
}

/**
 * The receiver of a stand or a test, from `KODEL_TELEMETRY_URL`: an address of this machine and no other, so a variable
 * put in someone's environment cannot send their data elsewhere.
 */
export function localReceiver(env: Record<string, string | undefined>): string | undefined {
  const given = env.KODEL_TELEMETRY_URL;
  if (given === undefined || given === "") return undefined;
  let url: URL;
  try {
    url = new URL(given);
  } catch {
    return undefined;
  }
  const own = ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname);
  return url.protocol === "http:" && own ? url.origin : undefined;
}

export function createSender(deps: {
  fetch: SenderFetch;
  now(): number;
  /** The receiver of this machine; absent: kodel's own. */
  local?: string;
  /** Where the address is kept between processes: the desktop's relay is a new one for each call. */
  kept?: {
    read(): Promise<{ endpoint: string; until: number } | undefined>;
    write(receiver: { endpoint: string; until: number } | undefined): Promise<void>;
  };
}): Sender {
  const { local } = deps;
  const configUrl = local === undefined ? CONFIG_URL : `${local}/v1/config`;
  const deleteUrl = local === undefined ? DELETE_URL : `${local}/v1/delete`;
  const allowed = (address: string) =>
    local === undefined ? isReceiver(address) : address === `${local}/v1`;
  let known: { config: ReceiverConfig; until: number } | undefined;

  const call = (url: string, init: RequestInit) =>
    deps.fetch(url, {
      ...init,
      redirect: "error",
      credentials: "omit",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
  const post = (url: string, body: unknown) =>
    call(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });

  const config = async (): Promise<ReceiverConfig | undefined> => {
    if (known !== undefined && deps.now() < known.until) return known.config;
    const kept = await deps.kept?.read();
    if (kept !== undefined && deps.now() < kept.until && allowed(kept.endpoint)) {
      const config = { enabled: true, endpoint: kept.endpoint, ttl_s: 0 };
      known = { config, until: kept.until };
      return config;
    }
    const response = await call(configUrl, { method: "GET" });
    if (!response.ok) return undefined;
    const read = receiverConfig(await response.json(), allowed);
    if (read !== undefined) {
      const until = deps.now() + read.ttl_s * 1000;
      known = { config: read, until };
      if (read.enabled) await deps.kept?.write({ endpoint: read.endpoint, until });
    }
    return read;
  };

  return {
    async send(batch) {
      try {
        const to = await config();
        if (to === undefined) return "retry";
        if (!to.enabled) {
          known = undefined;
          return "region";
        }
        const response = await post(`${to.endpoint}/events`, batch);
        if (response.ok) return "ok";
        if (response.status === 403) {
          known = undefined;
          await deps.kept?.write(undefined);
          return "region";
        }
        return response.status === 429 || response.status >= 500 ? "retry" : "drop";
      } catch {
        return "retry";
      }
    },
    async forget(installId) {
      try {
        return (await post(deleteUrl, { install_id: installId })).ok;
      } catch {
        return false;
      }
    },
  };
}
