/**
 * Runs the reports of `queries/` over a local database and prints each as a table.
 *
 *   bun services/telemetry/scripts/report.ts <events.sqlite> [name of a query]
 */
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";

const [path, only] = process.argv.slice(2);
if (path === undefined) {
  console.error("usage: bun services/telemetry/scripts/report.ts <events.sqlite> [query]");
  process.exit(2);
}
const db = new Database(path, { readonly: true });
const folder = join(import.meta.dir, "..", "queries");
for (const file of readdirSync(folder).sort()) {
  const name = basename(file, ".sql");
  if (only !== undefined && !name.includes(only)) continue;
  console.log(`\n${name}`);
  const rows = db.query(readFileSync(join(folder, file), "utf8")).all();
  if (rows.length === 0) console.log("(nothing)");
  else console.table(rows);
}
