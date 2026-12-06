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

  // 2: Graded cards. Grading companies are managed by administrators; a graded entry is a
  // single slab identified by company + certificate number.
  `
  CREATE TABLE grading_companies (
    id                INTEGER PRIMARY KEY,
    name              TEXT NOT NULL UNIQUE COLLATE NOCASE,
    -- Link to the company's certificate lookup; "{cert}" is replaced by the cert number.
    cert_url_template TEXT NOT NULL DEFAULT '',
    created_at        TEXT NOT NULL DEFAULT (datetime('now'))
  );
  INSERT INTO grading_companies (name, cert_url_template) VALUES
    ('PSA', 'https://www.psacard.com/cert/{cert}/psa'),
    ('BGS', 'https://beckett.com/grading/card-lookup?item_id={cert}&item_type=BGS'),
    ('CGC', 'https://www.cgccards.com/certlookup/{cert}/'),
    ('Ace', 'https://acegrading.com/cert/{cert}');

  -- Rebuild collection_entries: the old table-level UNIQUE would stop a graded and an
  -- ungraded copy of the same card/printing sharing a storage area.
  CREATE TABLE collection_entries_v2 (
    id                 INTEGER PRIMARY KEY,
    storage_id         INTEGER NOT NULL REFERENCES storage_areas(id) ON DELETE CASCADE,
    game               TEXT NOT NULL,
    card_id            TEXT NOT NULL,
    printing_id        TEXT NOT NULL,
    printing_label     TEXT NOT NULL,
    quantity           INTEGER NOT NULL CHECK (quantity > 0),
    grading_company_id INTEGER REFERENCES grading_companies(id) ON DELETE RESTRICT,
    cert_number        TEXT,
    created_at         TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at         TEXT NOT NULL DEFAULT (datetime('now')),
    FOREIGN KEY (game, card_id) REFERENCES cards(game, card_id),
    CHECK ((grading_company_id IS NULL) = (cert_number IS NULL)),
    CHECK (grading_company_id IS NULL OR quantity = 1)
  );
  INSERT INTO collection_entries_v2
    (id, storage_id, game, card_id, printing_id, printing_label, quantity, created_at, updated_at)
    SELECT id, storage_id, game, card_id, printing_id, printing_label, quantity, created_at, updated_at
    FROM collection_entries;
  DROP TABLE collection_entries;
  ALTER TABLE collection_entries_v2 RENAME TO collection_entries;

  CREATE INDEX collection_entries_card ON collection_entries(game, card_id);
  CREATE INDEX collection_entries_storage ON collection_entries(storage_id);
  -- Ungraded copies of the same card + printing are merged into one row per storage area.
  CREATE UNIQUE INDEX collection_entries_ungraded
    ON collection_entries(storage_id, game, card_id, printing_id) WHERE grading_company_id IS NULL;
  CREATE INDEX collection_entries_cert ON collection_entries(grading_company_id, cert_number);
  `,

  // 3: Decks. A deck is a list of cards to build (not physical cards). Each deck has its own
  // storage area (kind 'deck') holding the physical copies currently in it.
  `
  CREATE TABLE decks (
    id         INTEGER PRIMARY KEY,
    user_id    INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    storage_id INTEGER NOT NULL UNIQUE REFERENCES storage_areas(id) ON DELETE CASCADE,
    game       TEXT NOT NULL,
    name       TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX decks_user ON decks(user_id);

  CREATE TABLE deck_cards (
    id         INTEGER PRIMARY KEY,
    deck_id    INTEGER NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
    game       TEXT NOT NULL,
    card_id    TEXT NOT NULL,
    quantity   INTEGER NOT NULL CHECK (quantity > 0),
    -- Rules from the game provider, stored so they can be checked without calling it again:
    section    TEXT NOT NULL,            -- e.g. pokemon / trainer / energy
    set_code   TEXT NOT NULL DEFAULT '', -- code used in deck-list text, e.g. "SCR"
    match_key  TEXT NOT NULL,            -- physical cards with this key fulfil the line
    limit_key  TEXT,                     -- lines sharing this key share the copy limit; NULL = unlimited
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (deck_id, game, card_id),
    FOREIGN KEY (game, card_id) REFERENCES cards(game, card_id)
  );
  `,

  // 4: Several games. Storage areas belong to one game (everything before this was Pokémon),
  // users remember which game they are looking at, and a deck list can hold the same card in
  // more than one section (e.g. Magic's main deck and sideboard).
  `
  ALTER TABLE storage_areas ADD COLUMN game TEXT NOT NULL DEFAULT 'pokemon';
  UPDATE storage_areas SET game = (SELECT d.game FROM decks d WHERE d.storage_id = storage_areas.id)
    WHERE id IN (SELECT storage_id FROM decks);
  CREATE INDEX storage_areas_user_game ON storage_areas(user_id, game);

  ALTER TABLE users ADD COLUMN current_game TEXT;

  CREATE TABLE deck_cards_v2 (
    id         INTEGER PRIMARY KEY,
    deck_id    INTEGER NOT NULL REFERENCES decks(id) ON DELETE CASCADE,
    game       TEXT NOT NULL,
    card_id    TEXT NOT NULL,
    quantity   INTEGER NOT NULL CHECK (quantity > 0),
    section    TEXT NOT NULL,
    set_code   TEXT NOT NULL DEFAULT '',
    match_key  TEXT NOT NULL,
    limit_key  TEXT,
    position   INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE (deck_id, game, card_id, section),
    FOREIGN KEY (game, card_id) REFERENCES cards(game, card_id)
  );
  INSERT INTO deck_cards_v2 SELECT id, deck_id, game, card_id, quantity, section, set_code, match_key, limit_key,
    position, created_at, updated_at FROM deck_cards;
  DROP TABLE deck_cards;
  ALTER TABLE deck_cards_v2 RENAME TO deck_cards;
  CREATE INDEX deck_cards_deck ON deck_cards(deck_id);
  `,

  // 5: The language a physical card is printed in (provider language code, e.g. "en", "fr", "ja").
  // Copies in different languages are kept apart, like different printings.
  `
  ALTER TABLE collection_entries ADD COLUMN language TEXT NOT NULL DEFAULT 'en';
  DROP INDEX collection_entries_ungraded;
  CREATE UNIQUE INDEX collection_entries_ungraded
    ON collection_entries(storage_id, game, card_id, printing_id, language) WHERE grading_company_id IS NULL;
  `,

  // 6: The format a deck is built for (provider format id, e.g. "standard", "commander"); NULL = none chosen.
  `
  ALTER TABLE decks ADD COLUMN format TEXT;
  `,

  // 7: Per-user preferences as JSON, e.g. price settings: { currency: "GBP", priceSources: { pokemon: "cardmarket" } }.
  `
  ALTER TABLE users ADD COLUMN preferences TEXT NOT NULL DEFAULT '{}';
  `,

  // 8: Reports of printings the card data provider is missing, for the administrator to pass on upstream.
  // The card is a snapshot (name, set, number, the printings listed at the time), so a report stays readable
  // even if the provider changes the card later; the reporter's name is kept if their account is deleted.
  `
  CREATE TABLE printing_reports (
    id             INTEGER PRIMARY KEY,
    user_id        INTEGER REFERENCES users(id) ON DELETE SET NULL,
    username       TEXT NOT NULL,
    game           TEXT NOT NULL,
    card_id        TEXT NOT NULL,
    card_name      TEXT NOT NULL,
    set_name       TEXT NOT NULL DEFAULT '',
    number         TEXT NOT NULL DEFAULT '',
    known_printings TEXT NOT NULL DEFAULT '[]',
    details        TEXT NOT NULL,
    resolved_at    TEXT,
    created_at     TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX printing_reports_open ON printing_reports(resolved_at, created_at);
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
