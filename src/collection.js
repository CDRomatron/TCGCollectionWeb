import db from './db.js';
import { HttpError } from './errors.js';

/** Shared helpers for recording physical cards. Callers own the transaction. */

export const MAX_QUANTITY = 100000;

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
      }));
}

/**
 * Move `quantity` copies of a collection entry into another storage area.
 * Ungraded copies merge into the destination's matching card + printing; a graded slab moves as-is.
 * Returns { sourceId, targetId }: sourceId is null when nothing is left behind.
 */
export function moveCopies(entry, target, quantity) {
  if (entry.grading_company_id) {
    db.prepare(`UPDATE collection_entries SET storage_id = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(target.id, entry.id);
    return { sourceId: null, targetId: entry.id };
  }

  const existing = db.prepare(`SELECT id, quantity FROM collection_entries
    WHERE storage_id = ? AND game = ? AND card_id = ? AND printing_id = ? AND grading_company_id IS NULL`)
    .get(target.id, entry.game, entry.card_id, entry.printing_id);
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
      (storage_id, game, card_id, printing_id, printing_label, quantity) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(target.id, entry.game, entry.card_id, entry.printing_id, entry.printing_label, quantity).lastInsertRowid;
  }

  if (quantity >= entry.quantity) {
    db.prepare('DELETE FROM collection_entries WHERE id = ?').run(entry.id);
    return { sourceId: null, targetId };
  }
  db.prepare(`UPDATE collection_entries SET quantity = quantity - ?, updated_at = datetime('now') WHERE id = ?`)
    .run(quantity, entry.id);
  return { sourceId: entry.id, targetId };
}
