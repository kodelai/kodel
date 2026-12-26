/**
 * Where usage data goes (`docs/telemetry.md`, "Where it goes"). kodel's own server names the address of the receiver,
 * so the storage can be split by region later; a client takes only kodel's own names, over HTTPS, and follows no
 * redirect. A deletion always goes to one address that never changes.
 */
export const CONFIG_URL = "https://telemetry.kodel.ai/v1/config";
export const DELETE_URL = "https://telemetry.kodel.ai/v1/delete";

/** The longest a client keeps an address without asking again. */
const MAX_TTL_S = 7 * 86_400;

export interface ReceiverConfig {
  enabled: boolean;
  /** The base of the receiver, without a slash at the end. */
  endpoint: string;
  ttl_s: number;
}

const HOST = /^telemetry(-[a-z0-9]{1,20})?\.kodel\.ai$/;

/** Whether the address is one of kodel's receivers: HTTPS, its names, the usual port, no credentials. */
export function isReceiver(address: string): boolean {
  let url: URL;
  try {
    url = new URL(address);
  } catch {
    return false;
  }
  return (
    url.protocol === "https:" &&
    HOST.test(url.hostname) &&
    url.port === "" &&
    url.username === "" &&
    url.password === "" &&
    url.search === "" &&
    url.hash === ""
  );
}

/** The answer of the config call, checked; `allowed` decides which address is taken (a test's own receiver). */
export function receiverConfig(
  value: unknown,
  allowed: (address: string) => boolean = isReceiver,
): ReceiverConfig | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { v, enabled, endpoint, ttl_s } = value as Record<string, unknown>;
  if (v !== 1 || typeof enabled !== "boolean") return undefined;
  const ttl =
    typeof ttl_s === "number" && Number.isFinite(ttl_s)
      ? Math.min(Math.max(ttl_s, 60), MAX_TTL_S)
      : 86_400;
  if (!enabled) return { enabled, endpoint: "", ttl_s: ttl };
  if (typeof endpoint !== "string" || !allowed(endpoint)) return undefined;
  return { enabled, endpoint: endpoint.replace(/\/$/, ""), ttl_s: ttl };
}
