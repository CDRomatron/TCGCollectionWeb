import db from './db.js';
import { HttpError } from './errors.js';
import { listGames, getGame } from './games/index.js';

/** Shared helpers for recording physical cards. Callers own the transaction. */

export const MAX_QUANTITY = 100000;

/** Bump to recompute every stored card's type / colour group. */
export const GROUPS_VERSION = 1;
const BACKFILL_BATCH = 75;
const BACKFILL_PAUSE_MS = 2000;       // between batches, leaving room for the user's own lookups
const BACKFILL_RETRY_MS = 2 * 60_000; // after the provider says to slow down
const BACKFILL_MAX_FAILURES = 5;
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms).unref?.(); });

/**
 * Look up stored cards in the background, in batches through the provider's own rate limiting, pausing between
 * batches and waiting a while when the provider is busy. `describe(ids)` returns Map(cardId -> value) and
 * `apply(cardId, value)` stores one. Returns how many cards were updated; the rest are retried next time.
 */
async function refreshInBatches(label, game, ids, describe, apply) {
  const size = game.refreshBatchSize ?? BACKFILL_BATCH;
  let done = 0;
  let failures = 0;
  for (let i = 0; i < ids.length;) {
    let found;
    try {
      found = await describe(ids.slice(i, i + size));
    } catch (err) {
      failures += 1;
      if (failures >= BACKFILL_MAX_FAILURES) {
        console.warn(`${label} (${game.id}): stopped for now: ${err.message}`);
        break;
      }
      await sleep(BACKFILL_RETRY_MS);
      continue; // the same batch again
    }
    for (const [cardId, value] of found) {
      apply(cardId, value);
      done += 1;
    }
    i += size;
    if (i < ids.length) await sleep(BACKFILL_PAUSE_MS);
  }
  return done;
}

/**
 * Fill in the type / colour groups of cards saved before groups existed (or under an older GROUPS_VERSION).
 * Runs in the background at start-up. Only the group fields are changed.
 */
export async function backfillGroups() {
  const update = db.prepare(`
    UPDATE cards SET data_json = json_set(COALESCE(data_json, '{}'),
      '$.typeGroup', ?, '$.colourGroup', ?, '$.groupsVersion', ?)
    WHERE game = ? AND card_id = ?`);
  let done = 0;
  for (const { id } of listGames()) {
    const game = getGame(id);
    if (!game.describeGroups) continue;
    const ids = db.prepare(`
      SELECT card_id FROM cards
      WHERE game = ? AND COALESCE(json_extract(data_json, '$.groupsVersion'), 0) < ?`)
      .all(id, GROUPS_VERSION).map((r) => r.card_id);
    done += await refreshInBatches('Card groups', game, ids, (batch) => game.describeGroups(batch),
      (cardId, g) => update.run(g.typeGroup, g.colourGroup, GROUPS_VERSION, id, cardId));
  }
  if (done) console.log(`Card groups filled in for ${done} stored card(s).`);
}

// Marketplaces update prices once a day, so stored prices older than this are fetched again.
const PRICES_MAX_AGE_HOURS = 22;
const pricesCutoff = () => new Date(Date.now() - PRICES_MAX_AGE_HOURS * 3600_000).toISOString();

/** Deck cards whose cheapest-printing prices (data_json.namePrices) are missing or out of date. */
export function staleNamePriceCards(gameId, cardIds = null) {
  const rows = db.prepare(`
    SELECT DISTINCT c.card_id, c.name FROM cards c
    JOIN deck_cards l ON l.game = c.game AND l.card_id = c.card_id
    WHERE c.game = ? AND COALESCE(json_extract(c.data_json, '$.namePrices.at'), '') < ?`).all(gameId, pricesCutoff());
  return cardIds ? rows.filter((r) => cardIds.has(r.card_id)) : rows;
}

/**
 * For games whose deck lines accept any printing (game.deck.cheapestByName, Magic): store the cheapest printing's
 * prices of each card's name with the card (data_json.namePrices = { prices | null, at }).
 * `cards`: [{ card_id, name }]. Batched and paced like the other background lookups.
 */
export async function refreshNamePrices(game, cards) {
  if (!game.deck?.cheapestByName || !cards.length) return 0;
  const byName = new Map();
  for (const c of cards) byName.set(c.name, [...(byName.get(c.name) ?? []), c.card_id]);
  const update = db.prepare(`UPDATE cards SET data_json = json_set(COALESCE(data_json, '{}'), '$.namePrices', json(?))
    WHERE game = ? AND card_id = ?`);
  return refreshInBatches('Deck prices', { ...game, refreshBatchSize: 20 }, [...byName.keys()],
    (names) => game.deck.cheapestByName(names),
    (name, prices) => {
      const json = JSON.stringify({ prices, at: new Date().toISOString() });
      for (const cardId of byName.get(name) ?? []) update.run(json, game.id, cardId);
    });
}
let refreshingPrices = false;

/**
 * Refresh the stored prices of every card someone owns or has in a deck list, when they are older than
 * PRICES_MAX_AGE_HOURS. Runs in the background at start-up and then every few hours (see server.js).
 */
export async function refreshPrices() {
  if (refreshingPrices) return;
  refreshingPrices = true;
  try {
    const update = db.prepare(`
      UPDATE cards SET data_json = json_set(COALESCE(data_json, '{}'), '$.prices', json(?), '$.pricesAt', ?)
      WHERE game = ? AND card_id = ?`);
    let done = 0;
    for (const { id } of listGames()) {
      const game = getGame(id);
      if (!game.describePrices) continue;
      const ids = db.prepare(`
        SELECT c.card_id FROM cards c
        WHERE c.game = ?
          AND (EXISTS (SELECT 1 FROM collection_entries e WHERE e.game = c.game AND e.card_id = c.card_id)
            OR EXISTS (SELECT 1 FROM deck_cards l WHERE l.game = c.game AND l.card_id = c.card_id))
          AND COALESCE(json_extract(c.data_json, '$.pricesAt'), '') < ?
        ORDER BY c.card_id`)
        .all(id, pricesCutoff()).map((r) => r.card_id);
      done += await refreshInBatches('Card prices', game, ids, (batch) => game.describePrices(batch),
        (cardId, prices) => update.run(JSON.stringify(prices), new Date().toISOString(), id, cardId));
      // Deck lines that accept any printing: the cheapest printing of each name.
      await refreshNamePrices(game, staleNamePriceCards(id));
    }
    if (done) console.log(`Card prices refreshed for ${done} stored card(s).`);
  } finally {
    refreshingPrices = false;
  }
}

/**
 * Add ungraded copies of one card + printing + language to a storage area, merging with copies already there.
 * The card must already be saved (saveCard). Callers own the transaction.
 */
export function addCopies(storageId, gameId, cardId, printing, language, quantity) {
  const existing = db.prepare(`SELECT id, quantity FROM collection_entries
    WHERE storage_id = ? AND game = ? AND card_id = ? AND printing_id = ? AND language = ? AND grading_company_id IS NULL`)
    .get(storageId, gameId, cardId, printing.id, language);
  const total = (existing?.quantity ?? 0) + quantity;
  if (total > MAX_QUANTITY) throw new HttpError(400, `Quantity cannot exceed ${MAX_QUANTITY}.`);
  if (existing) {
    db.prepare(`UPDATE collection_entries SET quantity = ?, updated_at = datetime('now') WHERE id = ?`).run(total, existing.id);
  } else {
    db.prepare(`INSERT INTO collection_entries
      (storage_id, game, card_id, printing_id, printing_label, language, quantity) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(storageId, gameId, cardId, printing.id, printing.label, language, quantity);
  }
  db.prepare(`UPDATE storage_areas SET updated_at = datetime('now') WHERE id = ?`).run(storageId);
}

/** Store (or refresh) the local snapshot of a card from its game's data provider. */
export function saveCard(gameId, card) {
  db.prepare(`
    INSERT INTO cards (game, card_id, name, set_id, set_name, number, image, data_json, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT (game, card_id) DO UPDATE SET
      name = excluded.name, set_id = excluded.set_id, set_name = excluded.set_name,
      number = excluded.number, image = excluded.image, data_json = excluded.data_json,
      updated_at = excluded.updated_at`)
    .run(gameId, card.id, card.name, card.setId, card.setName, card.number, card.image,
      JSON.stringify({
        imageLarge: card.imageLarge,
        rarity: card.rarity,
        category: card.category,
        energyType: card.energyType,
        hasEffect: card.hasEffect,
        setCode: card.setCode,
        releasedAt: card.releasedAt ?? undefined,
        promo: card.promo || undefined,
        // Card type and colour groups for the storage page; groupsVersion marks them as computed.
        typeGroup: card.typeGroup ?? null,
        colourGroup: card.colourGroup ?? null,
        // Marketplace prices per source and printing, refreshed daily by refreshPrices().
        prices: card.prices ?? undefined,
        pricesAt: card.prices ? new Date().toISOString() : undefined,
        groupsVersion: card.typeGroup ? GROUPS_VERSION : undefined,
        // Local name and image per language, so a French copy can be shown as the French card.
        languages: Object.fromEntries((card.languages ?? []).map((l) => [l.id, {
          name: l.name ?? null, image: l.image ?? null, imageLarge: l.imageLarge ?? null,
        }])),
      }));
}

/**
 * Move `quantity` copies of a collection entry into another storage area.
 * Ungraded copies merge into the destination's matching card + printing + language; a graded slab moves as-is.
 * Returns { sourceId, targetId }: sourceId is null when nothing is left behind.
 */
export function moveCopies(entry, target, quantity) {
  if (entry.grading_company_id) {
    db.prepare(`UPDATE collection_entries SET storage_id = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(target.id, entry.id);
    return { sourceId: null, targetId: entry.id };
  }

  const existing = db.prepare(`SELECT id, quantity FROM collection_entries
    WHERE storage_id = ? AND game = ? AND card_id = ? AND printing_id = ? AND language = ? AND grading_company_id IS NULL`)
    .get(target.id, entry.game, entry.card_id, entry.printing_id, entry.language);
  let targetId;
  if (existing) {
    if (existing.quantity + quantity > MAX_QUANTITY) {
      throw new HttpError(400, `“${target.name}” cannot hold more than ${MAX_QUANTITY} of this card.`);
    }
    db.prepare(`UPDATE collection_entries SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?`)
      .run(quantity, existing.id);
    targetId = existing.id;
  } else {
    targetId = db.prepare(`INSERT INTO collection_entries
      (storage_id, game, card_id, printing_id, printing_label, language, quantity) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(target.id, entry.game, entry.card_id, entry.printing_id, entry.printing_label, entry.language, quantity)
      .lastInsertRowid;
  }

  if (quantity >= entry.quantity) {
    db.prepare('DELETE FROM collection_entries WHERE id = ?').run(entry.id);
    return { sourceId: null, targetId };
  }
  db.prepare(`UPDATE collection_entries SET quantity = quantity - ?, updated_at = datetime('now') WHERE id = ?`)
    .run(quantity, entry.id);
  return { sourceId: entry.id, targetId };
}
