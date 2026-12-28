/** D1's interface over Bun's SQLite: the receiver runs the same SQL in the tests and on a developer's machine. */
import { Database } from "bun:sqlite";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { D1Database, D1Statement } from "../src/d1";

const migrations = join(import.meta.dir, "..", "migrations");

export function openSqlite(path = ":memory:"): { db: Database; d1: D1Database } {
  const db = new Database(path);
  db.exec("PRAGMA journal_mode = WAL");
  const made = db.query("SELECT 1 FROM sqlite_master WHERE name = 'events'").get();
  if (made === null)
    for (const name of readdirSync(migrations).sort())
      db.exec(readFileSync(join(migrations, name), "utf8"));
  interface Local extends D1Statement {
    run(): { results: unknown[] };
  }
  const statement = (sql: string, values: unknown[]): Local => ({
    bind: (...given) => statement(sql, given),
    run: () => ({ results: db.query(sql).all(...(values as string[])) }),
    all: async <T>() => ({ results: statement(sql, values).run().results as T[] }),
  });
  return {
    db,
    d1: {
      prepare: (sql) => statement(sql, []),
      batch: async <T>(list: D1Statement[]) =>
        db.transaction(() => list.map((s) => (s as Local).run() as { results: T[] }))(),
    },
  };
}
