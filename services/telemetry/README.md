# The receiver of usage data

A Cloudflare Worker over a D1 database that takes what `docs/telemetry.md` describes, and nothing else. It checks a
batch with the same code the clients use (`@kodel-ai/node-client/telemetry`).

## On your machine

```bash
bun services/telemetry/scripts/local.ts --port 4390 --db /tmp/events.sqlite
bun services/telemetry/scripts/report.ts /tmp/events.sqlite
```

A node started with `KODEL_TELEMETRY_URL=http://127.0.0.1:4390` sends there. Only an address of this machine is taken.

## Deploying it

The person with the Cloudflare account does this, once, from this folder:

1. `npx wrangler d1 create kodel-telemetry-eu --jurisdiction eu`: the jurisdiction cannot be changed later. Put the id
   it prints in `wrangler.jsonc`.
2. `npx wrangler d1 migrations apply kodel-telemetry-eu --remote`
3. `npx wrangler deploy`: it also makes the DNS record of `telemetry.kodel.ai`.
4. Optional: `npx wrangler secret put ALERT_URL`, a chat's webhook that takes `{"text"}`; it is told when the database
   is 70% full. On the paid plan set the variable `DB_LIMIT` to the size of its database.

Check it: `curl https://telemetry.kodel.ai/v1/config` answers `"enabled":true`.

Deploy the receiver before a release whose clients send something new: it drops what it does not know.

One address is held to 300 events and 5 deletions a minute, a day to 20 000 events and 5 000 deletions. Somebody with
many addresses can still use up a day: then events of that day are lost and deletions are asked again the next day. A
rule in the dashboard (Security › WAF) stops such a sender.

## Reports

`queries/` holds one report per file; alphas are left out of each. Run one with
`npx wrangler d1 execute kodel-telemetry-eu --remote --file queries/01_first_run_funnel.sql`.

## Changing the storage

`EventStore` in `src/store.ts` is all the receiver knows of it. The free plan of D1 holds about a million events
(500 MB) and takes about 25 000 a day; the receiver stops at 20 000, so a deletion always has room.
