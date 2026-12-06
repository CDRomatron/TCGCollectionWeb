import { Router } from 'express';
import db, { transaction } from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';
import { requireUser } from '../auth.js';
import { getGame, isGameId } from '../games/index.js';
import { buildCertUrl, getCompany, validateCertNumber } from '../grading.js';
import { MAX_QUANTITY, saveCard, moveCopies } from '../collection.js';
import { pricingFor } from '../prices.js';

/**
 * Storage areas and their contents. Every query is scoped to the signed-in user;
 * another user's storage area is indistinguishable from one that does not exist.
 */
const router = Router();
router.use(requireUser);

// "deck" storage areas exist, but are only created alongside a deck (see routes/decks.js).
export const STORAGE_KINDS = ['bulk', 'binder', 'deck', 'other'];
export const SELECTABLE_KINDS = ['bulk', 'binder', 'other'];

/** The game a list is for: ?game=..., else the game the user is currently looking at. */
export function requestedGame(req) {
  const game = req.query?.game ?? req.body?.game;
  if (game === undefined || game === null || game === '') return req.user.game;
  if (!isGameId(game)) throw new HttpError(400, 'Unknown game.');
  return String(game);
}

function parseId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'Not found.');
  return id;
}

export function ownedStorage(userId, storageId) {
  const row = db.prepare(`SELECT s.*, d.id AS deck_id FROM storage_areas s
    LEFT JOIN decks d ON d.storage_id = s.id
    WHERE s.id = ? AND s.user_id = ?`)
    .get(parseId(storageId), userId);
  if (!row) throw new HttpError(404, 'Storage area not found.');
  return row;
}

function validateStorageInput(body, partial = false, current = null) {
  const out = {};
  if (!partial || body?.name !== undefined) {
    const name = String(body?.name ?? '').trim();
    if (!name || name.length > 80) throw new HttpError(400, 'Name is required (up to 80 characters).');
    out.name = name;
  }
  if (!partial || body?.kind !== undefined) {
    const kind = String(body?.kind ?? 'other');
    // Keeping an existing kind is always fine (e.g. older "deck" areas); new choices are limited.
    const unchanged = current && current.kind === kind;
    if (!unchanged && !SELECTABLE_KINDS.includes(kind)) {
      throw new HttpError(400, kind === 'deck'
        ? 'Deck storage areas are created automatically when you create a deck.'
        : 'Unknown storage type.');
    }
    if (current?.deck_id && kind !== current.kind) {
      throw new HttpError(400, 'The storage area of a deck is always of type Deck.');
    }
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
  game: row.game,
  description: row.description,
  createdAt: row.created_at,
  updatedAt: row.updated_at,
  totalCards: row.total_cards ?? 0,
  uniqueCards: row.unique_cards ?? 0,
  deckId: row.deck_id ?? null,
});

const STORAGE_WITH_COUNTS = `
  SELECT s.*,
         COALESCE(SUM(e.quantity), 0) AS total_cards,
         COUNT(e.id)                  AS unique_cards,
         (SELECT d.id FROM decks d WHERE d.storage_id = s.id) AS deck_id
  FROM storage_areas s
  LEFT JOIN collection_entries e ON e.storage_id = s.id
`;

// --- Storage areas ----------------------------------------------------------

router.get('/', (req, res) => {
  const game = requestedGame(req);
  const rows = db.prepare(`${STORAGE_WITH_COUNTS} WHERE s.user_id = ? AND s.game = ? GROUP BY s.id ORDER BY s.name COLLATE NOCASE`)
    .all(req.user.id, game);
  res.json({ game, kinds: SELECTABLE_KINDS, storage: rows.map(storageView) });
});

router.post('/', (req, res) => {
  const input = validateStorageInput(req.body);
  const game = requestedGame(req);
  const info = db.prepare('INSERT INTO storage_areas (user_id, game, name, kind, description) VALUES (?, ?, ?, ?, ?)')
    .run(req.user.id, game, input.name, input.kind, input.description);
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
  const input = validateStorageInput(req.body, true, storage);
  const merged = { ...storage, ...input };
  transaction(() => {
    db.prepare(`UPDATE storage_areas SET name = ?, kind = ?, description = ?, updated_at = datetime('now')
                WHERE id = ? AND user_id = ?`)
      .run(merged.name, merged.kind, merged.description, storage.id, req.user.id);
    // A deck and its storage area share a name.
    if (storage.deck_id) {
      db.prepare(`UPDATE decks SET name = ?, updated_at = datetime('now') WHERE id = ?`).run(merged.name, storage.deck_id);
    }
  });
  const row = db.prepare(`${STORAGE_WITH_COUNTS} WHERE s.id = ? GROUP BY s.id`).get(storage.id);
  res.json({ storage: storageView(row) });
});

router.delete('/:id', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  if (storage.deck_id) {
    throw new HttpError(400, 'This storage area belongs to a deck. Delete the deck instead.');
  }
  db.prepare('DELETE FROM storage_areas WHERE id = ? AND user_id = ?').run(storage.id, req.user.id);
  res.json({ ok: true });
});

// --- Contents ---------------------------------------------------------------

function cardExtras(row) {
  try { return JSON.parse(row.data_json || '{}'); } catch { return {}; }
}

function languageLabel(gameId, code) {
  try { return getGame(gameId).languageLabel?.(code) ?? code; } catch { return code; }
}

const entryView = (row, pricing = null) => {
  const extras = cardExtras(row);
  // Market prices are for raw (ungraded) copies; a slab's value depends on its grade, so it gets none.
  const priced = pricing && !row.grading_company_id;
  // Show the copy as printed: the local image and name for its language, when the provider has them.
  const local = extras.languages?.[row.language] ?? {};
  return {
  id: row.id,
  game: row.game,
  cardId: row.card_id,
  name: row.name,
  localName: local.name && local.name !== row.name ? local.name : null,
  setId: row.set_id,
  setName: row.set_name,
  number: row.number,
  image: local.image ?? row.image,
  imageLarge: local.imageLarge ?? local.image ?? extras.imageLarge ?? row.image,
  rarity: extras.rarity ?? null,
  // Price of one copy in the user's currency from their chosen source (or another source if that has none),
  // and every source's price for the details view.
  price: priced ? pricing.priceOf(row.game, extras, row.printing_id) : null,
  prices: priced ? pricing.allPrices(row.game, extras, row.printing_id) : [],
  typeGroup: extras.typeGroup ?? null,
  colourGroup: extras.colourGroup ?? null,
  printingId: row.printing_id,
  printing: row.printing_label,
  language: row.language,
  languageLabel: languageLabel(row.game, row.language),
  quantity: row.quantity,
  storageId: row.storage_id,
  storageName: row.storage_name,
  storageKind: row.storage_kind,
  grading: row.grading_company_id ? {
    companyId: row.grading_company_id,
    company: row.grading_company_name,
    certNumber: row.cert_number,
    certUrl: buildCertUrl(row.grading_cert_url_template, row.cert_number),
  } : null,
  updatedAt: row.updated_at,
  };
};

const ENTRY_SELECT = `
  SELECT e.*, c.name, c.set_id, c.set_name, c.number, c.image, c.data_json,
         g.name AS grading_company_name, g.cert_url_template AS grading_cert_url_template,
         s.name AS storage_name, s.kind AS storage_kind
  FROM collection_entries e
  JOIN storage_areas s ON s.id = e.storage_id
  JOIN cards c ON c.game = e.game AND c.card_id = e.card_id
  LEFT JOIN grading_companies g ON g.id = e.grading_company_id
`;

const ENTRY_ORDER = `
  ORDER BY c.set_name COLLATE NOCASE, CAST(c.number AS INTEGER), c.number, c.name, e.printing_label, e.language,
           e.grading_company_id IS NOT NULL, g.name, e.cert_number`;

/** Every card in all of the signed-in user's storage areas for one game ("Full collection"). */
export async function listCollection(req, res) {
  const game = requestedGame(req);
  const rows = db.prepare(`${ENTRY_SELECT} WHERE s.user_id = ? AND s.game = ? ${ENTRY_ORDER}, s.name COLLATE NOCASE`)
    .all(req.user.id, game);
  const pricing = await pricingFor(req.user);
  res.json({ game, currency: pricing.currency, entries: rows.map((r) => entryView(r, pricing)) });
}

router.get('/:id/cards', asyncHandler(async (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const rows = db.prepare(`${ENTRY_SELECT} WHERE e.storage_id = ? ${ENTRY_ORDER}`).all(storage.id);
  const pricing = await pricingFor(req.user);
  res.json({ currency: pricing.currency, entries: rows.map((r) => entryView(r, pricing)) });
}));

router.post('/:id/cards', asyncHandler(async (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  // A storage area holds cards of its own game only.
  const game = getGame(storage.game);
  if (req.body?.game && req.body.game !== storage.game) {
    throw new HttpError(400, `“${storage.name}” is a ${game.name} storage area.`);
  }
  const cardId = String(req.body?.cardId ?? '').trim();
  const printingId = String(req.body?.printingId ?? '').trim();
  const graded = req.body?.graded === true;
  // A graded card is one specific slab, so it is always recorded individually.
  const quantity = graded ? 1 : parseQuantity(req.body?.quantity ?? 1);
  if (!cardId) throw new HttpError(400, 'cardId is required.');

  let company = null;
  let certNumber = null;
  if (graded) {
    if (!req.body?.gradingCompanyId) throw new HttpError(400, 'Choose the grading company.');
    company = getCompany(req.body.gradingCompanyId);
    certNumber = validateCertNumber(req.body?.certNumber);
    // The same slab cannot be in two places at once (checked within this user's own storage only).
    const dup = db.prepare(`SELECT s.name FROM collection_entries e
      JOIN storage_areas s ON s.id = e.storage_id
      WHERE s.user_id = ? AND e.grading_company_id = ? AND e.cert_number = ? COLLATE NOCASE`)
      .get(req.user.id, company.id, certNumber);
    if (dup) throw new HttpError(409, `${company.name} cert ${certNumber} is already recorded in “${dup.name}”.`);
  }

  // Always confirm the card and printing against the provider rather than trusting the client.
  const card = await game.getCard(cardId);
  if (!card) throw new HttpError(404, 'Card not found.');
  // Language: one the provider says this card was printed in. English is the default when it exists.
  const languageId = String(req.body?.language ?? '').trim() || card.defaultLanguage;
  const language = (card.languages ?? []).find((l) => l.id === languageId);
  if (!language) throw new HttpError(400, 'This card was not printed in that language.');
  const printing = (language.printings ?? card.printings).find((p) => p.id === printingId);
  if (!printing) throw new HttpError(400, `That printing does not exist for this card in ${language.label}.`);

  const entryId = transaction(() => {
    saveCard(game.id, card);

    if (graded) {
      const info = db.prepare(`INSERT INTO collection_entries
        (storage_id, game, card_id, printing_id, printing_label, language, quantity, grading_company_id, cert_number)
        VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`)
        .run(storage.id, game.id, card.id, printing.id, printing.label, language.id, company.id, certNumber);
      return info.lastInsertRowid;
    }

    const existing = db.prepare(`SELECT id, quantity FROM collection_entries
      WHERE storage_id = ? AND game = ? AND card_id = ? AND printing_id = ? AND language = ? AND grading_company_id IS NULL`)
      .get(storage.id, game.id, card.id, printing.id, language.id);
    if (existing) {
      const total = existing.quantity + quantity;
      if (total > MAX_QUANTITY) throw new HttpError(400, `Quantity cannot exceed ${MAX_QUANTITY}.`);
      db.prepare(`UPDATE collection_entries SET quantity = ?, printing_label = ?, updated_at = datetime('now')
                  WHERE id = ?`).run(total, printing.label, existing.id);
      return existing.id;
    }
    const info = db.prepare(`INSERT INTO collection_entries
      (storage_id, game, card_id, printing_id, printing_label, language, quantity) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(storage.id, game.id, card.id, printing.id, printing.label, language.id, quantity);
    return info.lastInsertRowid;
  });

  const row = db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(entryId);
  res.status(201).json({ entry: entryView(row, await pricingFor(req.user)) });
}));

// --- Import a list ---------------------------------------------------------------

const MAX_IMPORT_LINES = 5000;
export const MAX_IMPORT_BYTES = 1024 * 1024;

/** Import help for a storage area's game (shown in the import dialog). */
router.get('/:id/import', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const game = getGame(storage.game);
  res.json({
    supported: Boolean(game.collection),
    help: game.collection?.help ?? '',
    example: game.collection?.example ?? '',
  });
});

/**
 * Import a text list of cards (e.g. exported from another collection app) into a storage area.
 * All-or-nothing: if any line cannot be read or matched to a card, nothing is added and every
 * problem is reported. With `replace`, the storage area's current contents are removed first.
 */
router.post('/:id/import', asyncHandler(async (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const game = getGame(storage.game);
  if (!game.collection) throw new HttpError(400, `Importing lists is not supported for ${game.name} yet.`);
  const text = String(req.body?.text ?? '');
  const replace = req.body?.replace === true;
  if (text.length > MAX_IMPORT_BYTES) throw new HttpError(400, 'That file is too large (1 MB max).');

  const { lines, problems } = game.collection.parseList(text);
  if (!lines.length && !problems.length) throw new HttpError(400, 'The list is empty.');
  if (lines.length > MAX_IMPORT_LINES) {
    throw new HttpError(400, `That list has ${lines.length.toLocaleString()} lines; import at most ${MAX_IMPORT_LINES.toLocaleString()} at a time.`);
  }

  const resolved = await game.collection.resolveLines(lines);
  const cards = new Map(); // cardId -> CardDetail
  const rows = new Map(); // "cardId|printingId|language" -> { card, printing, language, quantity }
  lines.forEach((line, i) => {
    const r = resolved[i];
    if (!r || r.error) {
      problems.push({ lineNo: line.lineNo, text: line.text, message: r?.error ?? 'No matching card found.' });
      return;
    }
    const { card } = r;
    const languageId = r.language ?? card.defaultLanguage ?? 'en';
    const language = (card.languages ?? []).find((l) => l.id === languageId)
      ?? { id: languageId, printings: card.printings };
    const printing = (language.printings ?? card.printings).find((p) => p.id === r.printingId);
    if (!printing) {
      problems.push({ lineNo: line.lineNo, text: line.text, message: 'That printing does not exist for this card.' });
      return;
    }
    cards.set(card.id, card);
    const key = `${card.id}|${printing.id}|${language.id}`;
    const row = rows.get(key) ?? { card, printing, language: language.id, quantity: 0 };
    row.quantity += line.count;
    rows.set(key, row);
  });
  problems.sort((a, b) => (a.lineNo ?? 0) - (b.lineNo ?? 0));
  if (problems.length) {
    throw new HttpError(400, `${problems.length === 1 ? 'One line has a problem' : `${problems.length} lines have problems`}. Nothing was imported; fix ${problems.length === 1 ? 'it' : 'them'} and try again.`, problems);
  }

  const removed = transaction(() => {
    let removedCount = 0;
    if (replace) {
      removedCount = db.prepare('SELECT COALESCE(SUM(quantity), 0) AS n FROM collection_entries WHERE storage_id = ?')
        .get(storage.id).n;
      db.prepare('DELETE FROM collection_entries WHERE storage_id = ?').run(storage.id);
    }
    for (const card of cards.values()) saveCard(game.id, card);
    for (const row of rows.values()) {
      const existing = db.prepare(`SELECT id, quantity FROM collection_entries
        WHERE storage_id = ? AND game = ? AND card_id = ? AND printing_id = ? AND language = ? AND grading_company_id IS NULL`)
        .get(storage.id, game.id, row.card.id, row.printing.id, row.language);
      if (existing) {
        if (existing.quantity + row.quantity > MAX_QUANTITY) {
          throw new HttpError(400, `${row.card.name} would go over ${MAX_QUANTITY} copies. Nothing was imported.`);
        }
        db.prepare(`UPDATE collection_entries SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?`)
          .run(row.quantity, existing.id);
      } else {
        if (row.quantity > MAX_QUANTITY) throw new HttpError(400, `${row.card.name}: at most ${MAX_QUANTITY} copies. Nothing was imported.`);
        db.prepare(`INSERT INTO collection_entries
          (storage_id, game, card_id, printing_id, printing_label, language, quantity) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(storage.id, game.id, row.card.id, row.printing.id, row.printing.label, row.language, row.quantity);
      }
    }
    db.prepare(`UPDATE storage_areas SET updated_at = datetime('now') WHERE id = ?`).run(storage.id);
    return removedCount;
  });

  res.json({
    imported: [...rows.values()].reduce((sum, r) => sum + r.quantity, 0),
    distinct: rows.size,
    removed,
  });
}));

function ownedEntry(storageId, entryId) {
  const row = db.prepare('SELECT * FROM collection_entries WHERE id = ? AND storage_id = ?')
    .get(parseId(entryId), storageId);
  if (!row) throw new HttpError(404, 'Card not found in this storage area.');
  return row;
}

router.patch('/:id/cards/:entryId', asyncHandler(async (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const entry = ownedEntry(storage.id, req.params.entryId);
  const quantity = parseQuantity(req.body?.quantity, { allowZero: true });
  if (entry.grading_company_id && quantity > 1) {
    throw new HttpError(400, 'Graded cards are recorded one per certificate. Add each slab separately.');
  }
  if (quantity === 0) {
    db.prepare('DELETE FROM collection_entries WHERE id = ?').run(entry.id);
    return res.json({ entry: null });
  }
  db.prepare(`UPDATE collection_entries SET quantity = ?, updated_at = datetime('now') WHERE id = ?`)
    .run(quantity, entry.id);
  res.json({ entry: entryView(db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(entry.id), await pricingFor(req.user)) });
}));

/**
 * Correct the printing (e.g. foil or reverse holo) and/or language of some or all copies of an entry.
 * Body: { printingId, language, quantity? } (quantity defaults to all copies; a graded slab is always one).
 * Ungraded copies merge into an entry here that already has that printing and language.
 */
router.post('/:id/cards/:entryId/correct', asyncHandler(async (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const entry = ownedEntry(storage.id, req.params.entryId);
  const game = getGame(entry.game);
  const quantity = entry.grading_company_id ? 1 : parseQuantity(req.body?.quantity ?? entry.quantity);
  if (quantity > entry.quantity) {
    throw new HttpError(400, `There ${entry.quantity === 1 ? 'is' : 'are'} only ${entry.quantity} here to change.`);
  }

  // Confirm the new details against the provider, as when adding a card.
  const card = await game.getCard(entry.card_id);
  if (!card) throw new HttpError(404, 'Card not found.');
  const languageId = String(req.body?.language ?? '').trim() || entry.language;
  const language = (card.languages ?? []).find((l) => l.id === languageId);
  if (!language) throw new HttpError(400, 'This card was not printed in that language.');
  const printingId = String(req.body?.printingId ?? '').trim() || entry.printing_id;
  const printing = (language.printings ?? card.printings).find((p) => p.id === printingId);
  if (!printing) throw new HttpError(400, `That printing does not exist for this card in ${language.label}.`);
  if (printing.id === entry.printing_id && language.id === entry.language) {
    throw new HttpError(400, 'Choose a different printing or language.');
  }

  const result = transaction(() => {
    saveCard(game.id, card);
    const setDetails = (id) => db.prepare(`UPDATE collection_entries
      SET printing_id = ?, printing_label = ?, language = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(printing.id, printing.label, language.id, id);
    if (entry.grading_company_id) {
      setDetails(entry.id);
      return { sourceId: null, targetId: entry.id };
    }

    const existing = db.prepare(`SELECT id, quantity FROM collection_entries
      WHERE storage_id = ? AND game = ? AND card_id = ? AND printing_id = ? AND language = ? AND grading_company_id IS NULL`)
      .get(storage.id, entry.game, entry.card_id, printing.id, language.id);
    if (!existing && quantity === entry.quantity) {
      setDetails(entry.id); // every copy changes and there is nothing to merge with: keep the entry
      return { sourceId: null, targetId: entry.id };
    }
    let targetId;
    if (existing) {
      if (existing.quantity + quantity > MAX_QUANTITY) throw new HttpError(400, `Quantity cannot exceed ${MAX_QUANTITY}.`);
      db.prepare(`UPDATE collection_entries SET quantity = quantity + ?, updated_at = datetime('now') WHERE id = ?`)
        .run(quantity, existing.id);
      targetId = existing.id;
    } else {
      targetId = db.prepare(`INSERT INTO collection_entries
        (storage_id, game, card_id, printing_id, printing_label, language, quantity) VALUES (?, ?, ?, ?, ?, ?, ?)`)
        .run(storage.id, entry.game, entry.card_id, printing.id, printing.label, language.id, quantity).lastInsertRowid;
    }
    if (quantity >= entry.quantity) {
      db.prepare('DELETE FROM collection_entries WHERE id = ?').run(entry.id);
      return { sourceId: null, targetId };
    }
    db.prepare(`UPDATE collection_entries SET quantity = quantity - ?, updated_at = datetime('now') WHERE id = ?`)
      .run(quantity, entry.id);
    return { sourceId: entry.id, targetId };
  });

  const pricing = await pricingFor(req.user);
  const view = (id) => (id ? entryView(db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(id), pricing) : null);
  res.json({ changed: quantity, entry: view(result.sourceId), targetEntry: view(result.targetId) });
}));

/**
 * Move some or all copies of an entry to another of the user's storage areas.
 * Ungraded copies merge into the destination's matching card + printing; a graded slab moves as-is.
 */
router.post('/:id/cards/:entryId/move', asyncHandler(async (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const entry = ownedEntry(storage.id, req.params.entryId);
  if (!req.body?.toStorageId) throw new HttpError(400, 'Choose a storage area to move to.');
  const target = ownedStorage(req.user.id, req.body.toStorageId);
  if (target.id === storage.id) throw new HttpError(400, 'Choose a different storage area to move to.');
  if (target.game !== storage.game) throw new HttpError(400, 'Cards can only move between storage areas of the same game.');

  const quantity = entry.grading_company_id ? 1 : parseQuantity(req.body?.quantity ?? entry.quantity);
  if (quantity > entry.quantity) {
    throw new HttpError(400, `There ${entry.quantity === 1 ? 'is' : 'are'} only ${entry.quantity} here to move.`);
  }

  const result = transaction(() => moveCopies(entry, target, quantity));

  const pricing = await pricingFor(req.user);
  const view = (id) => (id ? entryView(db.prepare(`${ENTRY_SELECT} WHERE e.id = ?`).get(id), pricing) : null);
  res.json({
    moved: quantity,
    to: { id: target.id, name: target.name },
    entry: view(result.sourceId), // what is left here (null if none)
    targetEntry: view(result.targetId),
  });
}));

router.delete('/:id/cards/:entryId', (req, res) => {
  const storage = ownedStorage(req.user.id, req.params.id);
  const entry = ownedEntry(storage.id, req.params.entryId);
  db.prepare('DELETE FROM collection_entries WHERE id = ?').run(entry.id);
  res.json({ ok: true });
});

export default router;
