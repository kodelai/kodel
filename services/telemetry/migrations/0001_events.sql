CREATE TABLE events (
  id          TEXT PRIMARY KEY,
  install_id  TEXT NOT NULL,
  session_id  TEXT,
  seq         INTEGER,
  time        TEXT NOT NULL,
  client_time TEXT NOT NULL,
  received_at TEXT NOT NULL,
  source      TEXT NOT NULL,
  name        TEXT NOT NULL,
  screen      TEXT,
  channel     TEXT NOT NULL,
  app_version TEXT NOT NULL,
  consent_v   INTEGER NOT NULL,
  context     TEXT NOT NULL,
  props       TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX events_install ON events (install_id, time, seq);
CREATE INDEX events_name ON events (name, time);
CREATE INDEX events_received ON events (received_at);

-- An id that was deleted, as a hash, so a batch that comes late does not bring it back; kept 30 days.
CREATE TABLE deleted (
  install_hash TEXT PRIMARY KEY,
  deleted_at   TEXT NOT NULL
) WITHOUT ROWID;

-- How many events were taken and ids deleted each day (UTC): the budget of a day is read from one row.
CREATE TABLE days (
  day    TEXT PRIMARY KEY,
  events  INTEGER NOT NULL DEFAULT 0,
  deletes INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID;
