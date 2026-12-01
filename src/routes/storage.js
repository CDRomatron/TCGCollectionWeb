import { Router } from 'express';
import db, { transaction } from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';
import { requireUser } from '../auth.js';
import { getGame } from '../games/index.js';

/**
 * Storage areas and their contents. Every query is scoped to the signed-in user;
 * another user's storage area is indistinguishable from one that does not exist.
 */
const router = Router();
router.use(requireUser);

export const STORAGE_KINDS = ['bulk', 'binder', 'deck', 'other'];
const MAX_QUANTITY = 100000;

function parseId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'Not found.');
  return id;
}

function ownedStorage(userId, storageId) {
  const row = db.prepare('SELECT * FROM storage_areas WHERE id = ? AND user_id = ?')
    .get(parseId(storageId), userId);
  if (!row) throw new HttpError(404, 'Storage area not found.');
  return row;
}

function validateStorageInput(body, partial = false) {
  const out = {};
  if (!partial || body?.name !== undefined) {
    const name = String(body?.name ?? '').trim();
    if (!name || name.length > 80) throw new HttpError(400, 'Name is required (up to 80 characters).');
    out.name = name;
  }
  if (!partial || body?.kind !== undefined) {
    const kind = String(body?.kind ?? 'other');
    if (!STORAGE_KINDS.includes(kind)) throw new HttpError(400, 'Unknown storage type.');
    out.kind = kind;
  }
  if (!partial || body?.description !== undefined) {
    const description = String(body?.description ?? '').trim();
    if (description.length > 500) throw new HttpError(400, 'Description is too long (500 characters max).');
    out.description = description;
  }
  return out;
}

function parseQuantity(value, { allowZero = false } = {}) {
  const qty = Number(value);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(qty) || qty < min || qty > MAX_QUANTITY) {
    throw new HttpError(400, `Quantity must be a whole number from ${min} to ${MAX_QUANTITY}.`);
  }
  return qty;
}

const storageView = (row) => ({
  id: row.id,
  name: row.name,
  kind: row.kind,
  description: row.description,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  totalCards: row.total_cards ?? 0,
  uniqueCards: row.unique_cards ?? 0,
});

const STORAGE_WITH_COUNTS = `
  SELECT s.*,
         COALESCE(SUM(e.quantity), 0) AS total_cards,
         COUNT(e.id)                  AS unique_cards
  FROM storage_areas s
  LEFT JOIN collection_entries e ON e.storage_id = s.id
`;

// --- Storage areas ----------------------------------------------------------

router.get('/', (req, res) => {
  const rows = db.prepare(`${STORAGE_WITH_COUNTS} WHERE s.user_id = ? GROUP BY s.id ORDER BY s.name COLLATE NOCASE`)
    .all(req.user.id);
  res.json({ kinds: STORAGE_KINDS, storage: rows.map(storageView) });
});

router.post('/', (req, res) => {
  const input = validateStorageInput(req.body);
  const info = db.prepare('INSERT INTO storage_areas (user_id, name, kind, description) VALUES (?, ?, ?, ?)')
    .run(req.user.id, input.name, input.kind, input.description);
  const row = db.prepare(`${STORAGE_WITH_COUNTS} WHERE s.id = ? GROUP BY s.id`).get(info.lastInsertRowid);
  res.status(201).json({ storage: storageView(row) });
});

router.get('/:id', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const row = db.prepare(`${STORAGE_WITH_COUNTS} WHERE s.id = ? GROUP BY s.id`).get(storage.id);
  res.json({ storage: storageView(row) });
});

router.patch('/:id', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const input = validateStorageInput(req.body, true);
  const merged = { ...storage, ...input };
  db.prepare(`UPDATE storage_areas SET name = ?, kind = ?, description = ?, updated_at = datetime('now')
              WHERE id = ? AND user_id = ?`)
    .run(merged.name, merged.kind, merged.description, storage.id, req.user.id);
  const row = db.prepare(`${STORAGE_WITH_COUNTS} WHERE s.id = ? GROUP BY s.id`).get(storage.id);
  res.json({ storage: storageView(row) });
});

router.delete('/:id', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  db.prepare('DELETE FROM storage_areas WHERE id = ? AND user_id = ?').run(storage.id, req.user.id);
  res.json({ ok: true });
});

// --- Contents ---------------------------------------------------------------

const entryView = (row) => ({
  id: row.id,
  game: row.game,
  cardId: row.card_id,
  name: row.name,
  setId: row.set_id,
  setName: row.set_name,
  number: row.number,
  image: row.image,
  printingId: row.printing_id,
  printing: row.printing_label,
  quantity: row.quantity,
  updatedAt: row.updated_at,
});

const ENTRY_SELECT = `
  SELECT e.*, c.name, c.set_id, c.set_name, c.number, c.image
  FROM collection_entries e
  JOIN cards c ON c.game = e.game AND c.card_id = e.card_id
`;

router.get('/:id/cards', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const rows = db.prepare(`${ENTRY_SELECT} WHERE e.storage_id = ?
    ORDER BY c.set_name COLLATE NOCASE, CAST(c.number AS INTEGER), c.number, c.name, e.printing_label`)
    .all(storage.id);
  res.json({ entries: rows.map(entryView) });
});

router.post('/:id/cards', asyncHandler(async (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const game = getGame(req.body?.game ?? 'pokemon');
  const cardId = String(req.body?.cardId ?? '').trim();
  const printingId = String(req.body?.printingId ?? '').trim();
  const quantity = parseQuantity(req.body?.quantity ?? 1);
  if (!cardId) throw new HttpError(400, 'cardId is required.');

  // Always confirm the card and printing against the provider rather than trusting the client.
  const card = await game.getCard(cardId);
  if (!card) throw new HttpError(404, 'Card not found.');
  const printing = card.printings.find((p) => p.id === printingId);
  if (!printing) throw new HttpError(400, 'That printing does not exist for this card.');

  const entryId = transaction(() => {
    db.prepare(`
      INSERT INTO cards (game, card_id, name, set_id, set_name, number, image, data_json, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
      ON CONFLICT (game, card_id) DO UPDATE SET
        name = excluded.name, set_id = excluded.set_id, set_name = excluded.set_name,
        number = excluded.number, image = excluded.image, data_json = excluded.data_json,
        updated_at = excluded.updated_at`)
      .run(game.id, card.id, card.name, card.setId, card.setName, card.number, card.image,
        JSON.stringify({ imageLarge: card.imageLarge, rarity: card.rarity, category: card.category }));

    const existing = db.prepare(`SELECT id, quantity FROM collection_entries
      WHERE storage_id = ? AND game = ? AND card_id = ? AND printing_id = ?`)
      .get(storage.id, game.id, card.id, printing.id);
    if (existing) {
      const total = existing.quantity + quantity;
      if (total > MAX_QUANTITY) throw new HttpError(400, `Quantity cannot exceed ${MAX_QUANTITY}.`);
      db.prepare(`UPDATE collection_entries SET quantity = ?, printing_label = ?, updated_at = datetime('now')
                  WHERE id = ?`).run(total, printing.label, existing.id);
      return existing.id;
    }
    const info = db.prepare(`INSERT INTO collection_entries
      (storage_id, game, card_id, printing_id, printing_label, quantity) VALUES (?, ?, ?, ?, ?, ?)`)
      .run(storage.id, game.id, card.id, printing.id, printing.label, quantity);
    return info.lastInsertRowid;
  });

  const row = db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(entryId);
  res.status(201).json({ entry: entryView(row) });
}));

function ownedEntry(storageId, entryId) {
  const row = db.prepare('SELECT * FROM collection_entries WHERE id = ? AND storage_id = ?')
    .get(parseId(entryId), storageId);
  if (!row) throw new HttpError(404, 'Card not found in this storage area.');
  return row;
}

router.patch('/:id/cards/:entryId', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const entry = ownedEntry(storage.id, req.params.entryId);
  const quantity = parseQuantity(req.body?.quantity, { allowZero: true });
  if (quantity === 0) {
    db.prepare('DELETE FROM collection_entries WHERE id = ?').run(entry.id);
    return res.json({ entry: null });
  }
  db.prepare(`UPDATE collection_entries SET quantity = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(quantity, entry.id);
  res.json({ entry: entryView(db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(entry.id)) });
});

router.delete('/:id/cards/:entryId', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const entry = ownedEntry(storage.id, req.params.entryId);
  db.prepare('DELETE FROM collection_entries WHERE id = ?').run(entry.id);
  res.json({ ok: true });
});

export default router;
