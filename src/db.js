import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import config from './config.js';

fs.mkdirSync(config.dataDir, { recursive: true });

const db = new DatabaseSync(path.join(config.dataDir, 'collection.db'));
db.exec('PRAGMA journal_mode = WAL;');
db.exec('PRAGMA foreign_keys = ON;');
db.exec('PRAGMA busy_timeout = 5000;');

/**
 * Ordered schema migrations. Each entry runs once; the applied count is kept in
 * PRAGMA user_version. Never edit an existing migration - append a new one.
 */
const migrations = [
  `
  CREATE TABLE users (
    id            INTEGER PRIMARY KEY,
    username      TEXT NOT NULL UNIQUE COLLATE NOCASE,
    password_hash TEXT NOT NULL,
    is_admin      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT NOT NULL DEFAULT (datetime('now'))
  );

  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX sessions_user ON sessions(user_id);

  -- A physical place where cards live (bulk box, binder, deck, ...). Owned by one user.
  CREATE TABLE storage_areas (
    id          INTEGER PRIMARY KEY,
    user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name        TEXT NOT NULL,
    kind        TEXT NOT NULL DEFAULT 'other',
    description TEXT NOT NULL DEFAULT '',
    created_at  TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at  TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX storage_areas_user ON storage_areas(user_id);

  -- Local snapshot of card identity from the game's data provider.
  -- (game, card_id) identifies a card; cards from different sets are always distinct.
  CREATE TABLE cards (
    game       TEXT NOT NULL,
    card_id    TEXT NOT NULL,
    name       TEXT NOT NULL,
    set_id     TEXT NOT NULL,
    set_name   TEXT NOT NULL DEFAULT '',
    number     TEXT NOT NULL DEFAULT '',
    image      TEXT,
    data_json  TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (game, card_id)
  );
  CREATE INDEX cards_set ON cards(game, set_id);

  -- How many copies of a card (in a given printing) sit in a storage area.
  CREATE TABLE collection_entries (
    id             INTEGER PRIMARY KEY,
    storage_id     INTEGER NOT NULL REFERENCES storage_areas(id) ON DELETE CASCADE,
    game           TEXT NOT NULL,
    card_id        TEXT NOT NULL,
    printing_id    TEXT NOT NULL,
    printing_label TEXT NOT NULL,
    quantity       INTEGER NOT NULL CHECK (quantity > 0),
    created_at     TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at     TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (storage_id, game, card_id, printing_id),
    FOREIGN KEY (game, card_id) REFERENCES cards(game, card_id)
  );
  CREATE INDEX collection_entries_card ON collection_entries(game, card_id);
  `,
];

function migrate() {
  const current = db.prepare('PRAGMA user_version').get().user_version;
  for (let i = current; i < migrations.length; i++) {
    db.exec('BEGIN');
    try {
      db.exec(migrations[i]);
      db.exec(`PRAGMA user_version = ${i + 1}`);
      db.exec('COMMIT');
    } catch (err) {
      db.exec('ROLLBACK');
      throw err;
    }
  }
}

migrate();

/** Run fn inside a transaction. */
export function transaction(fn) {
  db.exec('BEGIN');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export default db;
