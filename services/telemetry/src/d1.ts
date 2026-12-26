/** The store over D1, Cloudflare's SQLite. The types are the part of D1 used here; the local runner gives the same. */
import type { EventStore } from "./store";

export interface D1Result<T> {
  results: T[];
  meta?: { size_after?: number };
}
export interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  all<T>(): Promise<D1Result<T>>;
}
export interface D1Database {
  prepare(sql: string): D1Statement;
  /** Runs the statements in one transaction. */
  batch<T>(statements: D1Statement[]): Promise<D1Result<T>[]>;
}

// One parameter for the whole batch (D1 takes 100 at most), and the check of the deletion in the same statement.
const INSERT = `
INSERT INTO events (id, install_id, session_id, seq, time, client_time, received_at, source, name, screen, channel,
                    app_version, consent_v, context, props)
SELECT json_extract(value, '$.id'), ?2, json_extract(value, '$.session_id'), json_extract(value, '$.seq'),
       json_extract(value, '$.time'), json_extract(value, '$.client_time'), ?4, json_extract(value, '$.source'),
       json_extract(value, '$.name'), json_extract(value, '$.screen'), json_extract(value, '$.context.channel'),
       json_extract(value, '$.context.app_version'), ?5, json_extract(value, '$.context'),
       json_extract(value, '$.props')
FROM json_each(?1)
WHERE NOT EXISTS (SELECT 1 FROM deleted WHERE install_hash = ?3)
ON CONFLICT (id) DO NOTHING`;

export function d1Store(db: D1Database): EventStore {
  return {
    async insert({ install_id, install_hash, consent_v, received_at, events }) {
      await db.batch([
        db
          .prepare(INSERT)
          .bind(JSON.stringify(events), install_id, install_hash, received_at, consent_v),
        db
          .prepare(
            "INSERT INTO days (day, events) VALUES (?1, ?2) ON CONFLICT (day) DO UPDATE SET events = events + ?2",
          )
          .bind(received_at.slice(0, 10), events.length),
      ]);
    },
    async taken(day) {
      const found = await db
        .prepare("SELECT events FROM days WHERE day = ?1")
        .bind(day)
        .all<{ events: number }>();
      return found.results[0]?.events ?? 0;
    },
    async deleted(day) {
      const found = await db
        .prepare("SELECT deletes FROM days WHERE day = ?1")
        .bind(day)
        .all<{ deletes: number }>();
      return found.results[0]?.deletes ?? 0;
    },
    async deleteInstall({ install_id, install_hash, at, remember }) {
      const kept = [
        db
          .prepare(
            "INSERT INTO deleted (install_hash, deleted_at) VALUES (?1, ?2) ON CONFLICT (install_hash) DO UPDATE SET deleted_at = ?2",
          )
          .bind(install_hash, at),
        db
          .prepare(
            "INSERT INTO days (day, deletes) VALUES (?1, 1) ON CONFLICT (day) DO UPDATE SET deletes = deletes + 1",
          )
          .bind(at.slice(0, 10)),
      ];
      await db.batch([
        ...(remember ? kept : []),
        db.prepare("DELETE FROM events WHERE install_id = ?1").bind(install_id),
      ]);
    },
    async deleteBefore({ events, deleted }) {
      const done = await db.batch([
        db.prepare("DELETE FROM events WHERE received_at < ?1").bind(events),
        db.prepare("DELETE FROM deleted WHERE deleted_at < ?1").bind(deleted),
        db.prepare("DELETE FROM days WHERE day < ?1").bind(events.slice(0, 10)),
      ]);
      const bytes = done.at(-1)?.meta?.size_after;
      return bytes === undefined ? {} : { bytes };
    },
  };
}
