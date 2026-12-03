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
 * Fill in the type / colour groups of cards saved before groups existed (or under an older GROUPS_VERSION).
 * Runs in the background at start-up, in small batches through the providers' rate limiting, pausing between
 * batches and waiting a while when the provider is busy. Cards that still cannot be described are retried on the
 * next start. Only the group fields are changed.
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
    let failures = 0;
    for (let i = 0; i < ids.length;) {
      let groups;
      try {
        groups = await game.describeGroups(ids.slice(i, i + BACKFILL_BATCH));
      } catch (err) {
        failures += 1;
        if (failures >= BACKFILL_MAX_FAILURES) {
          console.warn(`Card groups (${id}): stopped until the next start: ${err.message}`);
          break;
        }
        await sleep(BACKFILL_RETRY_MS);
        continue; // the same batch again
      }
      for (const [cardId, g] of groups) {
        update.run(g.typeGroup, g.colourGroup, GROUPS_VERSION, id, cardId);
        done += 1;
      }
      i += BACKFILL_BATCH;
      if (i < ids.length) await sleep(BACKFILL_PAUSE_MS);
    }
  }
  if (done) console.log(`Card groups filled in for ${done} stored card(s).`);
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
        // Card type and colour groups for the storage page; groupsVersion marks them as computed.
        typeGroup: card.typeGroup ?? null,
        colourGroup: card.colourGroup ?? null,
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
