/**
 * The receiver on this machine, over a SQLite file: for a stand and for trying a change.
 *
 *   bun services/telemetry/scripts/local.ts [--port 4390] [--db events.sqlite]
 *
 * A node sends to it when it is started with KODEL_TELEMETRY_URL=http://127.0.0.1:<port>.
 */
import { parseArgs } from "node:util";
import { d1Store } from "../src/d1";
import { receive } from "../src/receiver";
import { openSqlite } from "./sqlite";

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "4390" },
    db: { type: "string", default: ":memory:" },
  },
});
const store = d1Store(openSqlite(values.db).d1);
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(values.port),
  fetch: (request, self) =>
    receive(request, {
      store,
      endpoint: `http://127.0.0.1:${self.port}/v1`,
      now: Date.now,
      allowed: async () => true,
    }),
});
console.log(`telemetry receiver: http://127.0.0.1:${server.port} (${values.db})`);
