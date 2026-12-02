import { Router } from 'express';
import db, { transaction } from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';
import { requireUser } from '../auth.js';
import { getGame } from '../games/index.js';
import { saveCard, moveCopies } from '../collection.js';

/**
 * Decks. A deck is a *list* of cards to build - not physical cards. Each deck owns a storage
 * area of kind "deck" (same name) holding the physical copies currently in the deck.
 *
 * Which physical cards count for a list line, and how many copies are allowed, is decided by
 * the game provider's `deck` rules (see games/pokemon-tcgdex.js).
 */
const router = Router();
router.use(requireUser);

const MAX_LINE_QUANTITY = 999;

function parseId(value) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id <= 0) throw new HttpError(404, 'Not found.');
  return id;
}

function parseQuantity(value, { allowZero = false } = {}) {
  const qty = Number(value);
  const min = allowZero ? 0 : 1;
  if (!Number.isInteger(qty) || qty < min || qty > MAX_LINE_QUANTITY) {
    throw new HttpError(400, `Quantity must be a whole number from ${min} to ${MAX_LINE_QUANTITY}.`);
  }
  return qty;
}

function validateName(value) {
  const name = String(value ?? '').trim();
  if (!name || name.length > 80) throw new HttpError(400, 'Deck name is required (up to 80 characters).');
  return name;
}

function deckGame(gameId) {
  const game = getGame(gameId);
  if (!game.deck) throw new HttpError(400, `Decks are not supported for ${game.name} yet.`);
  return game;
}

function ownedDeck(userId, deckId) {
  const row = db.prepare(`SELECT d.*, s.name AS storage_name FROM decks d
    JOIN storage_areas s ON s.id = d.storage_id
    WHERE d.id = ? AND d.user_id = ?`).get(parseId(deckId), userId);
  if (!row) throw new HttpError(404, 'Deck not found.');
  return row;
}

const extras = (row) => { try { return JSON.parse(row.data_json || '{}'); } catch { return {}; } };

// --- Reading a deck -----------------------------------------------------------

function loadLines(deckId) {
  return db.prepare(`SELECT l.*, c.name, c.set_id, c.set_name, c.number, c.image, c.data_json
    FROM deck_cards l JOIN cards c ON c.game = l.game AND c.card_id = l.card_id
    WHERE l.deck_id = ? ORDER BY l.position, l.id`).all(deckId);
}

/** Physical collection entries (with card identity and storage) matching a WHERE clause. */
function physicalEntries(where, params) {
  return db.prepare(`SELECT e.*, c.name, c.set_id, c.set_name, c.number,
      s.name AS storage_name, s.kind AS storage_kind
    FROM collection_entries e
    JOIN storage_areas s ON s.id = e.storage_id
    JOIN cards c ON c.game = e.game AND c.card_id = e.card_id
    WHERE ${where}
    ORDER BY s.name COLLATE NOCASE, e.id`).all(...params);
}

const keysOf = (game, entry) => game.deck.physicalKeys({ name: entry.name, setId: entry.set_id });

/** How many copies matching each key are in the deck's own storage area. */
function deckBoxPool(game, deck) {
  const pool = new Map();
  for (const e of physicalEntries('e.storage_id = ? AND e.game = ?', [deck.storage_id, deck.game])) {
    for (const key of keysOf(game, e)) pool.set(key, (pool.get(key) ?? 0) + e.quantity);
  }
  return pool;
}

/** Work out, line by line, how many of the listed copies are physically in the deck box. */
function withDeckBoxCounts(game, deck, lines) {
  const pool = deckBoxPool(game, deck);
  return lines.map((line) => {
    const available = pool.get(line.match_key) ?? 0;
    const have = Math.min(line.quantity, available);
    pool.set(line.match_key, available - have);
    return { ...line, in_deck_box: have };
  });
}

const lineView = (row) => {
  const x = extras(row);
  return {
    id: row.id,
    cardId: row.card_id,
    name: row.name,
    setId: row.set_id,
    setName: row.set_name,
    setCode: row.set_code,
    number: row.number,
    image: row.image,
    imageLarge: x.imageLarge ?? row.image,
    rarity: x.rarity ?? null,
    section: row.section,
    quantity: row.quantity,
    unlimited: row.limit_key === null,
    inDeckBox: row.in_deck_box ?? 0,
  };
};

function deckSummary(deck, lines) {
  return {
    id: deck.id,
    name: deck.name,
    game: deck.game,
    storageId: deck.storage_id,
    totalCards: lines.reduce((sum, l) => sum + l.quantity, 0),
    inDeckBox: lines.reduce((sum, l) => sum + (l.in_deck_box ?? 0), 0),
    createdAt: deck.created_at,
    updatedAt: deck.updated_at,
  };
}

function deckDetail(deck) {
  const game = deckGame(deck.game);
  const lines = withDeckBoxCounts(game, deck, loadLines(deck.id));
  return {
    deck: deckSummary(deck, lines),
    rules: { maxCopies: game.deck.maxCopies, deckSize: game.deck.deckSize ?? null, sections: game.deck.sections },
    lines: lines.map(lineView),
  };
}

// --- Rules ----------------------------------------------------------------------

/**
 * Check the copy limit over a whole (proposed) list.
 * `lines` items: { name, quantity, limitKey }. Throws with one problem per offending name.
 */
function assertWithinLimits(game, lines, message = 'The deck would break the copy limit.') {
  const problems = limitProblems(game, lines);
  if (problems.length) throw new HttpError(400, problems.length === 1 ? problems[0].message : message, problems);
}

function limitProblems(game, lines) {
  const totals = new Map();
  for (const l of lines) {
    if (!l.limitKey) continue;
    const t = totals.get(l.limitKey) ?? { name: l.name, count: 0 };
    t.count += l.quantity;
    totals.set(l.limitKey, t);
  }
  const max = game.deck.maxCopies;
  return [...totals.values()]
    .filter((t) => t.count > max)
    .map((t) => ({ message: `${t.name}: ${t.count} copies. A deck can only have ${max} cards with the same name (Basic Energy is unlimited).` }));
}

const currentForLimits = (rows) => rows.map((r) => ({ name: r.name, quantity: r.quantity, limitKey: r.limit_key, cardId: r.card_id }));

function upsertLine(deck, card, rules, quantity, { add }) {
  const position = (db.prepare('SELECT MAX(position) AS p FROM deck_cards WHERE deck_id = ?').get(deck.id).p ?? 0) + 1;
  db.prepare(`INSERT INTO deck_cards (deck_id, game, card_id, quantity, section, set_code, match_key, limit_key, position)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (deck_id, game, card_id) DO UPDATE SET
      quantity = ${add ? 'deck_cards.quantity + excluded.quantity' : 'excluded.quantity'},
      section = excluded.section, set_code = excluded.set_code, match_key = excluded.match_key,
      limit_key = excluded.limit_key, updated_at = datetime('now')`)
    .run(deck.id, deck.game, card.id, quantity, rules.section, rules.setCode, rules.matchKey, rules.limitKey, position);
}

const touch = (deckId) => db.prepare(`UPDATE decks SET updated_at = datetime('now') WHERE id = ?`).run(deckId);

/** Run async work over items with limited concurrency (be polite to upstream APIs). */
async function mapLimit(items, limit, fn) {
  const results = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
}

// --- Decks --------------------------------------------------------------------

router.get('/', (req, res) => {
  const decks = db.prepare('SELECT * FROM decks WHERE user_id = ? ORDER BY name COLLATE NOCASE').all(req.user.id);
  res.json({
    decks: decks.map((deck) => {
      const game = deckGame(deck.game);
      return deckSummary(deck, withDeckBoxCounts(game, deck, loadLines(deck.id)));
    }),
  });
});

router.post('/', (req, res) => {
  const name = validateName(req.body?.name);
  const game = deckGame(req.body?.game ?? 'pokemon');
  const deckId = transaction(() => {
    const storageId = db.prepare(`INSERT INTO storage_areas (user_id, name, kind, description) VALUES (?, ?, 'deck', '')`)
      .run(req.user.id, name).lastInsertRowid;
    return db.prepare('INSERT INTO decks (user_id, storage_id, game, name) VALUES (?, ?, ?, ?)')
      .run(req.user.id, storageId, game.id, name).lastInsertRowid;
  });
  res.status(201).json(deckDetail(ownedDeck(req.user.id, deckId)));
});

router.get('/:id', (req, res) => {
  res.json(deckDetail(ownedDeck(req.user.id, req.params.id)));
});

router.patch('/:id', (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const name = validateName(req.body?.name);
  transaction(() => {
    db.prepare(`UPDATE decks SET name = ?, updated_at = datetime('now') WHERE id = ?`).run(name, deck.id);
    db.prepare(`UPDATE storage_areas SET name = ?, updated_at = datetime('now') WHERE id = ?`).run(name, deck.storage_id);
  });
  res.json(deckDetail(ownedDeck(req.user.id, deck.id)));
});

router.delete('/:id', (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const { n } = db.prepare('SELECT COALESCE(SUM(quantity), 0) AS n FROM collection_entries WHERE storage_id = ?')
    .get(deck.storage_id);
  if (n > 0) {
    throw new HttpError(409, `The “${deck.name}” deck box still holds ${n} card${n === 1 ? '' : 's'}. Move them to another storage area first, so they are not lost from your collection.`);
  }
  // Deleting the storage area removes the deck and its list too (ON DELETE CASCADE).
  db.prepare('DELETE FROM storage_areas WHERE id = ? AND user_id = ?').run(deck.storage_id, req.user.id);
  res.json({ ok: true });
});

// --- Deck list ------------------------------------------------------------------

router.post('/:id/cards', asyncHandler(async (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const quantity = parseQuantity(req.body?.quantity ?? 1);
  const cardId = String(req.body?.cardId ?? '').trim();
  if (!cardId) throw new HttpError(400, 'cardId is required.');

  const card = await game.getCard(cardId);
  if (!card) throw new HttpError(404, 'Card not found.');
  const rules = game.deck.describeCard(card);

  const proposed = currentForLimits(loadLines(deck.id));
  const same = proposed.find((l) => l.cardId === card.id);
  if (same) same.quantity += quantity;
  else proposed.push({ name: card.name, quantity, limitKey: rules.limitKey, cardId: card.id });
  assertWithinLimits(game, proposed);

  transaction(() => {
    saveCard(game.id, card);
    upsertLine(deck, card, rules, quantity, { add: true });
    touch(deck.id);
  });
  res.status(201).json(deckDetail(deck));
}));

function ownedLine(deck, lineId) {
  const row = db.prepare('SELECT * FROM deck_cards WHERE id = ? AND deck_id = ?').get(parseId(lineId), deck.id);
  if (!row) throw new HttpError(404, 'That card is not in this deck list.');
  return row;
}

router.patch('/:id/cards/:lineId', (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const line = ownedLine(deck, req.params.lineId);
  const quantity = parseQuantity(req.body?.quantity, { allowZero: true });
  if (quantity === 0) {
    db.prepare('DELETE FROM deck_cards WHERE id = ?').run(line.id);
  } else {
    const proposed = currentForLimits(loadLines(deck.id)).map((l) => (l.cardId === line.card_id ? { ...l, quantity } : l));
    assertWithinLimits(game, proposed);
    db.prepare(`UPDATE deck_cards SET quantity = ?, updated_at = datetime('now') WHERE id = ?`).run(quantity, line.id);
  }
  touch(deck.id);
  res.json(deckDetail(deck));
});

router.delete('/:id/cards/:lineId', (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const line = ownedLine(deck, req.params.lineId);
  db.prepare('DELETE FROM deck_cards WHERE id = ?').run(line.id);
  touch(deck.id);
  res.json(deckDetail(deck));
});

/** Import a pasted deck list. All-or-nothing: if any line has a problem, nothing changes. */
router.post('/:id/import', asyncHandler(async (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const text = String(req.body?.text ?? '');
  const replace = req.body?.replace !== false;
  if (text.length > 20000) throw new HttpError(400, 'That deck list is too long.');

  const { lines, problems } = game.deck.parseList(text);
  if (!lines.length && !problems.length) throw new HttpError(400, 'Paste a deck list first.');

  const resolved = await mapLimit(lines, 6, (line) => game.deck.resolveLine(line).catch(() => null));
  const incoming = new Map(); // cardId -> { card, rules, quantity }
  lines.forEach((line, i) => {
    const card = resolved[i];
    if (!card) {
      problems.push({ lineNo: line.lineNo, text: line.text, message: `No card found for set “${line.setCode}” number ${line.number}.` });
      return;
    }
    const item = incoming.get(card.id) ?? { card, rules: game.deck.describeCard(card), quantity: 0 };
    item.quantity += line.count;
    incoming.set(card.id, item);
  });
  problems.sort((a, b) => (a.lineNo ?? 0) - (b.lineNo ?? 0));

  // Check the copy limit on everything that could be read, so all problems are reported at once.
  const proposed = replace ? [] : currentForLimits(loadLines(deck.id));
  for (const { card, rules, quantity } of incoming.values()) {
    const same = proposed.find((l) => l.cardId === card.id);
    if (same) same.quantity += quantity;
    else proposed.push({ name: card.name, quantity, limitKey: rules.limitKey, cardId: card.id });
  }
  const overLimit = limitProblems(game, proposed);
  if (problems.length || overLimit.length) {
    throw new HttpError(400, problems.length
      ? 'Some lines have problems. Nothing was changed; fix them and try again.'
      : 'The list breaks the copy limit. Nothing was changed.', [...problems, ...overLimit]);
  }

  transaction(() => {
    if (replace) db.prepare('DELETE FROM deck_cards WHERE deck_id = ?').run(deck.id);
    for (const { card, rules, quantity } of incoming.values()) {
      saveCard(game.id, card);
      upsertLine(deck, card, rules, quantity, { add: true });
    }
    touch(deck.id);
  });
  res.json({ ...deckDetail(deck), imported: [...incoming.values()].reduce((sum, i) => sum + i.quantity, 0) });
}));

router.get('/:id/export', (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const text = game.deck.formatList(loadLines(deck.id).map((l) => ({
    section: l.section, quantity: l.quantity, name: l.name, setCode: l.set_code, setId: l.set_id, number: l.number,
  })));
  res.json({ text });
});

// --- Build from collection ----------------------------------------------------

/**
 * Plan which physical copies to move into the deck box: for every list line still short,
 * take matching ungraded copies from the user's non-deck storage areas (exact card first).
 */
function planBuild(userId, game, deck) {
  const lines = withDeckBoxCounts(game, deck, loadLines(deck.id));
  const groups = new Map(); // match_key -> { lines, need }
  for (const l of lines) {
    const g = groups.get(l.match_key) ?? { lines: [], need: 0 };
    g.lines.push(l);
    g.need += l.quantity - l.in_deck_box;
    groups.set(l.match_key, g);
  }

  const candidates = physicalEntries(
    `s.user_id = ? AND s.kind <> 'deck' AND e.game = ? AND e.grading_company_id IS NULL`, [userId, deck.game],
  ).map((e) => ({ ...e, keys: keysOf(game, e), left: e.quantity }));

  const moves = [];
  const missing = [];
  for (const [key, group] of groups) {
    if (group.need <= 0) continue;
    const wanted = new Set(group.lines.map((l) => l.card_id));
    const pool = candidates
      .filter((c) => c.left > 0 && c.keys.includes(key))
      .sort((a, b) => Number(wanted.has(b.card_id)) - Number(wanted.has(a.card_id)));
    let need = group.need;
    for (const c of pool) {
      if (need <= 0) break;
      const take = Math.min(need, c.left);
      c.left -= take;
      need -= take;
      moves.push({
        entryId: c.id,
        fromStorageId: c.storage_id,
        fromStorage: c.storage_name,
        cardId: c.card_id,
        name: c.name,
        setName: c.set_name,
        number: c.number,
        printing: c.printing_label,
        quantity: take,
      });
    }
    if (need > 0) {
      const first = group.lines[0];
      missing.push({
        name: first.name,
        setCode: first.section === 'pokemon' ? first.set_code : null,
        setName: first.section === 'pokemon' ? first.set_name : null,
        quantity: need,
      });
    }
  }
  return { moves, missing };
}

router.post('/:id/build', (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const dryRun = req.body?.dryRun !== false;

  const result = transaction(() => {
    const plan = planBuild(req.user.id, game, deck);
    if (dryRun) return plan;
    const target = { id: deck.storage_id, name: deck.storage_name };
    for (const move of plan.moves) {
      const entry = db.prepare('SELECT * FROM collection_entries WHERE id = ?').get(move.entryId);
      moveCopies(entry, target, move.quantity);
    }
    return plan;
  });

  res.json({
    dryRun,
    moves: result.moves,
    missing: result.missing,
    totalMoved: result.moves.reduce((sum, m) => sum + m.quantity, 0),
    ...(dryRun ? {} : deckDetail(deck)),
  });
});

export default router;
