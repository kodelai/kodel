/** The receiver as a Cloudflare Worker (`wrangler.jsonc`, README.md). */
import { type D1Database, d1Store } from "./d1";
import { receive, sweep } from "./receiver";

interface RateLimit {
  limit(input: { key: string }): Promise<{ success: boolean }>;
}

interface Env {
  DB: D1Database;
  ENDPOINT: string;
  /** The senders' limits, by address: units of events, and deletions. */
  PER_IP: RateLimit;
  PER_IP_DELETE: RateLimit;
  /** Optional: an address that takes `{"text"}` (a chat's webhook), told when the database fills up. */
  ALERT_URL?: string;
  /** The size of the plan's database in bytes; 500 MB, the free plan, by default. */
  DB_LIMIT?: string;
}

const FREE_DB_BYTES = 500 * 1024 * 1024;

/** One key per sender: an IPv6 address by its network, which is one household's. */
export function senderKey(address: string): string {
  if (!address.includes(":")) return address;
  const [head = ""] = address.split("::");
  return head.split(":").slice(0, 4).join(":");
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const country = (request as Request & { cf?: { country?: string } }).cf?.country;
    try {
      return await receive(request, {
        store: d1Store(env.DB),
        endpoint: env.ENDPOINT,
        now: Date.now,
        allowed: async (kind, units) => {
          const key = senderKey(request.headers.get("cf-connecting-ip") ?? "unknown");
          const limiter = kind === "delete" ? env.PER_IP_DELETE : env.PER_IP;
          for (let n = 0; n < units; n++) if (!(await limiter.limit({ key })).success) return false;
          return true;
        },
        ...(country === undefined ? {} : { country }),
      });
    } catch {
      // The daily limit of the database, or its failure: the client tries again later.
      return new Response('{"ok":false,"code":"unavailable"}', {
        status: 503,
        headers: { "content-type": "application/json" },
      });
    }
  },

  async scheduled(_event: unknown, env: Env): Promise<void> {
    const { bytes } = await sweep(d1Store(env.DB), Date.now());
    const limit = Number(env.DB_LIMIT ?? FREE_DB_BYTES);
    if (env.ALERT_URL === undefined || bytes === undefined || bytes < limit * 0.7) return;
    const full = Math.round((bytes / limit) * 100);
    await fetch(env.ALERT_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ text: `kodel telemetry: the database is ${full}% full` }),
    });
  },
};
