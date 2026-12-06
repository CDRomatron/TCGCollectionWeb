import { Router } from 'express';
import db, { transaction } from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';
import { requireUser } from '../auth.js';
import { getGame } from '../games/index.js';
import { saveCard, moveCopies, addCopies, refreshNamePrices, staleNamePriceCards } from '../collection.js';
import { requestedGame } from './storage.js';
import { pricingFor } from '../prices.js';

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

/** The deck's format object, or null when none is chosen (or the game no longer has it). */
const formatOf = (game, id) => (id ? game.deck.formats?.find((f) => f.id === id) ?? null : null);

function validateFormat(game, value) {
  if (value === undefined) return undefined;
  const id = String(value ?? '').trim();
  if (!id) return null;
  if (!formatOf(game, id)) throw new HttpError(400, 'Unknown format for this game.');
  return id;
}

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

const lineView = (row, issues = [], canLead = false, price = null) => {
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
    issues,
    typeGroup: x.typeGroup ?? null,
    canLead, // can be made the commander (the format needs one and none is set yet)
    price, // one copy, cheapest printing, in the user's currency (null if unknown)
  };
};

const loadLinesWithBox = (game, deck) => withDeckBoxCounts(game, deck, loadLines(deck.id));

// Deck lines priced by name (Magic): looking names up takes one search each, so opening a deck waits only
// briefly for them; the rest finish in the background (and the daily price refresh keeps them current).
const NAME_PRICE_WAIT_MS = 4000;
const namePriceRuns = new Map(); // deckId -> promise of a running lookup

async function updateNamePrices(game, deck, lines) {
  if (!game.deck.cheapestByName) return;
  if (!namePriceRuns.has(deck.id)) {
    const stale = staleNamePriceCards(game.id, new Set(lines.map((l) => l.card_id)));
    if (!stale.length) return;
    const run = refreshNamePrices(game, stale)
      .catch((err) => console.warn(`Deck prices (${game.id}): ${err.message}`))
      .finally(() => namePriceRuns.delete(deck.id));
    namePriceRuns.set(deck.id, run);
  }
  await Promise.race([namePriceRuns.get(deck.id), new Promise((resolve) => { setTimeout(resolve, NAME_PRICE_WAIT_MS).unref?.(); })]);
}

/**
 * Price every line (cheapest printing of its card) and add up the deck's value:
 * { prices: Map(lineId -> price), value: { total: { [currency]: n }, missing: { [currency]: n }, unpricedCards } }.
 * `missing` is what the copies not yet in the deck box would cost. Normally a single currency.
 */
function priceDeck(pricing, game, lines) {
  const prices = new Map();
  const total = {};
  const missing = {};
  let unpricedCards = 0;
  for (const l of lines) {
    const x = extras(l);
    // Where any printing counts (Magic), the cheapest printing of the name; otherwise, or until that has been
    // looked up, the cheapest finish of the line's own card.
    const byName = game.deck.cheapestByName ? pricing.cheapestOf(game.id, { prices: x.namePrices?.prices }) : null;
    const price = byName ? { ...byName, anyPrinting: true } : pricing.cheapestOf(game.id, x);
    prices.set(l.id, price);
    if (!price) {
      unpricedCards += l.quantity;
      continue;
    }
    const cents = (n) => Math.round(n * 100) / 100;
    total[price.currency] = cents((total[price.currency] ?? 0) + price.amount * l.quantity);
    const short = l.quantity - (l.in_deck_box ?? 0);
    if (short > 0) missing[price.currency] = cents((missing[price.currency] ?? 0) + price.amount * short);
  }
  return { prices, value: { total, missing, unpricedCards } };
}

function deckSummary(game, deck, lines, check, value = null) {
  const format = formatOf(game, deck.format);
  return {
    id: deck.id,
    name: deck.name,
    game: deck.game,
    format: format?.id ?? null,
    formatLabel: format?.label ?? null,
    // Problems that make the deck not legal in its format (null when no format is chosen).
    problemCount: format && check ? check.problems.filter((pr) => pr.level === 'error').length : null,
    storageId: deck.storage_id,
    totalCards: lines.reduce((sum, l) => sum + l.quantity, 0),
    inDeckBox: lines.reduce((sum, l) => sum + (l.in_deck_box ?? 0), 0),
    value, // see priceDeck
    createdAt: deck.created_at,
    updatedAt: deck.updated_at,
  };
}

/** The game's deck rules (adjusted for the deck's format), as the deck page needs them. */
function rulesView(game, format) {
  const d = game.deck;
  return {
    formats: (d.formats ?? []).map((f) => ({ id: f.id, label: f.label })),
    maxCopies: format?.maxCopies ?? d.maxCopies,
    limitNote: d.limitNote ?? '',
    deckSize: format ? format.deckSize ?? null : d.deckSize ?? null,
    deckSizeRule: (format ? format.deckSizeRule : d.deckSizeRule) ?? 'exact', // 'exact' or 'min'
    countedSections: d.countedSections ?? d.sections.map((s) => s.id),
    sections: d.sections,
    sectionsFromList: Boolean(d.sectionsFromList), // sections are chosen (Magic sideboard), not derived from the card
    typeSections: d.typeSections ?? null, // show this section split by card type: { section, groups: [{ id, label }] }
    commanderSection: d.commanderSection ?? null,
    matchHelp: d.matchHelp ?? '',
    pasteHelp: d.pasteHelp ?? '',
    pasteExample: d.pasteExample ?? '',
  };
}

async function deckDetail(deck, user) {
  const game = deckGame(deck.game);
  const current = db.prepare('SELECT * FROM decks WHERE id = ?').get(deck.id) ?? deck; // e.g. a format just changed
  deck = { ...deck, ...current };
  const format = formatOf(game, deck.format);
  if (format) await refreshFacts(game, loadLines(deck.id));
  const lines = withDeckBoxCounts(game, deck, loadLines(deck.id));
  const check = deckCheck(game, deck, lines);
  // Lines that could become the commander, when the format needs one and the deck has none yet.
  const facts = lines.map((l) => ({ id: l.id, name: l.name, section: l.section, quantity: l.quantity, facts: extras(l).deckFacts ?? null }));
  const leaderIds = new Set(game.deck.needsCommander?.(format, facts)
    ? facts.filter((l) => l.section !== game.deck.commanderSection && game.deck.canLead(format, l.facts)).map((l) => l.id)
    : []);
  const pricing = await pricingFor(user);
  await updateNamePrices(game, deck, lines);
  const { prices, value } = priceDeck(pricing, game, loadLinesWithBox(game, deck));
  return {
    deck: deckSummary(game, deck, lines, check, value),
    rules: rulesView(game, format),
    check: { problems: check.problems },
    lines: lines.map((l) => lineView(l, check.lineIssues.get(l.id) ?? [], leaderIds.has(l.id), prices.get(l.id))),
  };
}

// --- Format legality ----------------------------------------------------------------

const FACTS_TTL_MS = 24 * 60 * 60 * 1000; // bans and rotations change, so legality is re-read daily

/**
 * Make sure every card in the deck has recent legality facts from the data provider (stored in the card's
 * data_json as deckFacts). Batched by the provider; if it is unavailable, older facts are used.
 */
async function refreshFacts(game, rows) {
  if (!game.deck.deckFacts) return;
  const now = Date.now();
  const stale = [...new Set(rows.filter((r) => {
    const at = Date.parse(extras(r).deckFacts?.at ?? '');
    return !(now - at < FACTS_TTL_MS);
  }).map((r) => r.card_id))];
  if (!stale.length) return;
  try {
    const facts = await game.deck.deckFacts(stale);
    const at = new Date().toISOString();
    const update = db.prepare(`UPDATE cards SET data_json = json_set(COALESCE(data_json, '{}'), '$.deckFacts', json(?))
      WHERE game = ? AND card_id = ?`);
    transaction(() => {
      for (const [cardId, f] of facts) update.run(JSON.stringify({ ...f, at }), game.id, cardId);
    });
  } catch (err) {
    console.warn(`Deck legality (${game.id}): ${err.message}`);
  }
}

const names = (rows) => [...new Set(rows.map((l) => l.name))].join(', ');

/**
 * Check a deck against its format (or, without one, the game's basic deck size).
 * Returns { problems: [{ level: 'error' | 'unknown' | 'info', message }], lineIssues: Map(lineId -> [text]) }.
 */
function deckCheck(game, deck, lines) {
  const format = formatOf(game, deck.format);
  const problems = [];
  const lineIssues = new Map();
  const flag = (id, text) => {
    if (!lineIssues.has(id)) lineIssues.set(id, []);
    if (!lineIssues.get(id).includes(text)) lineIssues.get(id).push(text);
  };

  // Deck size.
  const sections = game.deck.sections.map((s) => s.id);
  const counted = new Set(game.deck.countedSections ?? sections);
  const size = format ? format.deckSize : game.deck.deckSize;
  const rule = (format ? format.deckSizeRule : game.deck.deckSizeRule) ?? 'exact';
  const total = lines.reduce((sum, l) => sum + l.quantity, 0);
  const deckCards = lines.filter((l) => counted.has(l.section)).reduce((sum, l) => sum + l.quantity, 0);
  if (size && total) {
    const what = counted.size < sections.length ? 'main deck' : 'deck';
    const needs = `${format ? format.label : 'a deck'} needs ${rule === 'min' ? 'at least ' : 'exactly '}${size}`;
    const level = format ? 'error' : 'info';
    if (deckCards < size || (rule === 'exact' && deckCards > size)) {
      problems.push({ level, message: `The ${what} has ${deckCards} card${deckCards === 1 ? '' : 's'}; ${needs}.` });
    }
  }
  if (!format) return { problems, lineIssues };

  // Card legality.
  const factsOf = (l) => extras(l).deckFacts ?? null;
  const banned = [];
  const notLegal = [];
  const unknown = [];
  for (const l of lines) {
    const status = factsOf(l)?.legal?.[format.id];
    if (status === 'banned') {
      banned.push(l);
      flag(l.id, `Banned in ${format.label}`);
    } else if (status === 'not_legal') {
      notLegal.push(l);
      flag(l.id, `Not legal in ${format.label}`);
    } else if (!status) {
      unknown.push(l);
      flag(l.id, 'Legality not known yet');
    }
  }
  if (banned.length) problems.push({ level: 'error', message: `Banned in ${format.label}: ${names(banned)}.` });
  if (notLegal.length) problems.push({ level: 'error', message: `Not legal in ${format.label}: ${names(notLegal)}.` });

  // Copy limits: the format's limit (1 for singleton formats; 1 for restricted cards); cards with their own
  // limit (basic lands, "any number", Seven Dwarves) keep it.
  const limitFor = game.deck.limitFor ?? (() => game.deck.maxCopies);
  const totals = new Map();
  for (const l of lines) {
    if (!l.limit_key) continue;
    const t = totals.get(l.limit_key) ?? { name: l.name, count: 0, ids: [], restricted: false };
    t.count += l.quantity;
    t.ids.push(l.id);
    t.restricted ||= factsOf(l)?.legal?.[format.id] === 'restricted';
    totals.set(l.limit_key, t);
  }
  for (const [key, t] of totals) {
    const own = limitFor(key);
    let max = own === game.deck.maxCopies ? format.maxCopies ?? own : own;
    if (t.restricted) max = Math.min(max, 1);
    if (t.count > max) {
      problems.push({
        level: 'error',
        message: `${t.name}: ${t.count} copies; ${format.label} allows ${max}${t.restricted ? ' (restricted)' : ''}.`,
      });
      for (const id of t.ids) flag(id, t.restricted ? 'Restricted: 1 copy allowed' : `Over the ${max}-copy limit`);
    }
  }

  // Game-specific rules (commanders, colour identity, ACE SPEC, …).
  const checks = game.deck.formatChecks?.(format, lines.map((l) => ({
    id: l.id, name: l.name, section: l.section, quantity: l.quantity, rarity: extras(l).rarity ?? null, facts: factsOf(l),
  }))) ?? [];
  for (const c of checks) {
    problems.push({ level: 'error', message: c.message });
    for (const id of c.lineIds ?? []) flag(id, c.lineMessage ?? c.message);
  }

  if (unknown.length) {
    problems.push({
      level: 'unknown',
      message: `Legality could not be checked yet for: ${names(unknown)}. The card database may be busy; reload the page later.`,
    });
  }
  return { problems, lineIssues };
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
  const limitFor = game.deck.limitFor ?? (() => game.deck.maxCopies);
  const note = game.deck.limitNote ? ` ${game.deck.limitNote}` : '';
  return [...totals]
    .map(([key, t]) => ({ ...t, max: limitFor(key) }))
    .filter((t) => t.count > t.max)
    .map((t) => ({ message: `${t.name}: ${t.count} copies. A deck can only have ${t.max} cards with this name.${note}` }));
}

const currentForLimits = (rows) => rows.map((r) => ({
  id: r.id, name: r.name, quantity: r.quantity, limitKey: r.limit_key, cardId: r.card_id, section: r.section,
}));

export function upsertLine(deck, card, rules, quantity, { add }) {
  const position = (db.prepare('SELECT MAX(position) AS p FROM deck_cards WHERE deck_id = ?').get(deck.id).p ?? 0) + 1;
  db.prepare(`INSERT INTO deck_cards (deck_id, game, card_id, quantity, section, set_code, match_key, limit_key, position)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (deck_id, game, card_id, section) DO UPDATE SET
      quantity = ${add ? 'deck_cards.quantity + excluded.quantity' : 'excluded.quantity'},
      set_code = excluded.set_code, match_key = excluded.match_key,
      limit_key = excluded.limit_key, updated_at = datetime('now')`)
    .run(deck.id, deck.game, card.id, quantity, rules.section, rules.setCode, rules.matchKey, rules.limitKey, position);
}

const touch = (deckId) => db.prepare(`UPDATE decks SET updated_at = datetime('now') WHERE id = ?`).run(deckId);

/**
 * For games whose deck lines are card names (Magic: `deck.mergeByName`), combine lines for the same card in the
 * same section into one, showing the newest printing (a regular printing before a promo of the same date; then
 * the printing with the most copies). Lines for different printings of a card come from imports and adding cards.
 */
export function mergeLinesByName(game, deckId) {
  if (!game.deck?.mergeByName) return;
  const rows = db.prepare(`SELECT l.*, c.data_json FROM deck_cards l
    JOIN cards c ON c.game = l.game AND c.card_id = l.card_id
    WHERE l.deck_id = ? ORDER BY l.position, l.id`).all(deckId);
  const groups = new Map();
  for (const row of rows) {
    const key = `${row.section}|${row.match_key}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const newestFirst = (a, b) => String(extras(b).releasedAt ?? '').localeCompare(String(extras(a).releasedAt ?? ''))
    || Number(Boolean(extras(a).promo)) - Number(Boolean(extras(b).promo))
    || b.quantity - a.quantity;
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const keep = [...group].sort(newestFirst)[0];
    const quantity = Math.min(MAX_LINE_QUANTITY, group.reduce((sum, r) => sum + r.quantity, 0));
    const position = Math.min(...group.map((r) => r.position));
    for (const r of group) if (r.id !== keep.id) db.prepare('DELETE FROM deck_cards WHERE id = ?').run(r.id);
    db.prepare(`UPDATE deck_cards SET quantity = ?, position = ?, updated_at = datetime('now') WHERE id = ?`)
      .run(quantity, position, keep.id);
  }
}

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

router.get('/', asyncHandler(async (req, res) => {
  const gameId = requestedGame(req);
  const pricing = await pricingFor(req.user);
  const decks = db.prepare('SELECT * FROM decks WHERE user_id = ? AND game = ? ORDER BY name COLLATE NOCASE')
    .all(req.user.id, gameId);
  res.json({
    game: gameId,
    decks: decks.map((deck) => {
      const game = deckGame(deck.game);
      const lines = withDeckBoxCounts(game, deck, loadLines(deck.id));
      // Stored legality (refreshed when the deck is opened) and stored prices.
      return deckSummary(game, deck, lines, deckCheck(game, deck, lines), priceDeck(pricing, game, lines).value);
    }),
  });
}));

router.post('/', asyncHandler(async (req, res) => {
  const name = validateName(req.body?.name);
  const game = deckGame(requestedGame(req));
  const format = validateFormat(game, req.body?.format) ?? null;
  const deckId = transaction(() => {
    const storageId = db.prepare(`INSERT INTO storage_areas (user_id, game, name, kind, description) VALUES (?, ?, ?, 'deck', '')`)
      .run(req.user.id, game.id, name).lastInsertRowid;
    return db.prepare('INSERT INTO decks (user_id, storage_id, game, name, format) VALUES (?, ?, ?, ?, ?)')
      .run(req.user.id, storageId, game.id, name, format).lastInsertRowid;
  });
  res.status(201).json(await deckDetail(ownedDeck(req.user.id, deckId), req.user));
}));

router.get('/:id', asyncHandler(async (req, res) => {
  res.json(await deckDetail(ownedDeck(req.user.id, req.params.id), req.user));
}));

/** Rename (`name`) and/or change the format (`format`; empty for none). */
router.patch('/:id', asyncHandler(async (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const name = req.body?.name === undefined ? undefined : validateName(req.body.name);
  const format = validateFormat(game, req.body?.format);
  if (name === undefined && format === undefined) throw new HttpError(400, 'Nothing to change.');
  transaction(() => {
    if (name !== undefined) {
      db.prepare(`UPDATE decks SET name = ?, updated_at = datetime('now') WHERE id = ?`).run(name, deck.id);
      db.prepare(`UPDATE storage_areas SET name = ?, updated_at = datetime('now') WHERE id = ?`).run(name, deck.storage_id);
    }
    if (format !== undefined) {
      db.prepare(`UPDATE decks SET format = ?, updated_at = datetime('now') WHERE id = ?`).run(format, deck.id);
    }
  });
  res.json(await deckDetail(ownedDeck(req.user.id, deck.id), req.user));
}));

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
  const rules = game.deck.describeCard(card, { section: req.body?.section });

  const proposed = currentForLimits(loadLines(deck.id));
  const same = proposed.find((l) => l.cardId === card.id && l.section === rules.section);
  if (same) same.quantity += quantity;
  else proposed.push({ name: card.name, quantity, limitKey: rules.limitKey, cardId: card.id, section: rules.section });
  assertWithinLimits(game, proposed);

  transaction(() => {
    saveCard(game.id, card);
    upsertLine(deck, card, rules, quantity, { add: true });
    mergeLinesByName(game, deck.id);
    touch(deck.id);
  });
  res.status(201).json(await deckDetail(deck, req.user));
}));

function ownedLine(deck, lineId) {
  const row = db.prepare('SELECT * FROM deck_cards WHERE id = ? AND deck_id = ?').get(parseId(lineId), deck.id);
  if (!row) throw new HttpError(404, 'That card is not in this deck list.');
  return row;
}

router.patch('/:id/cards/:lineId', asyncHandler(async (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const line = ownedLine(deck, req.params.lineId);
  const quantity = parseQuantity(req.body?.quantity, { allowZero: true });
  if (quantity === 0) {
    db.prepare('DELETE FROM deck_cards WHERE id = ?').run(line.id);
  } else {
    const proposed = currentForLimits(loadLines(deck.id)).map((l) => (l.id === line.id ? { ...l, quantity } : l));
    assertWithinLimits(game, proposed);
    db.prepare(`UPDATE deck_cards SET quantity = ?, updated_at = datetime('now') WHERE id = ?`).run(quantity, line.id);
  }
  touch(deck.id);
  res.json(await deckDetail(deck, req.user));
}));

/**
 * Move copies of a line to another section (e.g. make a creature the commander): `section`, `quantity`
 * (default: the whole line). Only for games where sections are chosen in the list (Magic).
 */
router.post('/:id/cards/:lineId/move', asyncHandler(async (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const line = ownedLine(deck, req.params.lineId);
  const section = String(req.body?.section ?? '');
  if (!game.deck.sectionsFromList || !game.deck.sections.some((s) => s.id === section)) {
    throw new HttpError(400, 'Unknown section.');
  }
  if (section === line.section) throw new HttpError(400, 'The card is already in that section.');
  const quantity = req.body?.quantity === undefined ? line.quantity : parseQuantity(req.body.quantity);
  if (quantity > line.quantity) throw new HttpError(400, `The list only has ${line.quantity} of that card.`);
  transaction(() => {
    if (quantity === line.quantity) db.prepare('DELETE FROM deck_cards WHERE id = ?').run(line.id);
    else db.prepare(`UPDATE deck_cards SET quantity = quantity - ?, updated_at = datetime('now') WHERE id = ?`).run(quantity, line.id);
    upsertLine(deck, { id: line.card_id }, {
      section, setCode: line.set_code, matchKey: line.match_key, limitKey: line.limit_key,
    }, quantity, { add: true });
    mergeLinesByName(game, deck.id);
    touch(deck.id);
  });
  res.json(await deckDetail(deck, req.user));
}));

router.delete('/:id/cards/:lineId', asyncHandler(async (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const line = ownedLine(deck, req.params.lineId);
  db.prepare('DELETE FROM deck_cards WHERE id = ?').run(line.id);
  touch(deck.id);
  res.json(await deckDetail(deck, req.user));
}));

/**
 * Import a pasted deck list. All-or-nothing: if any line has a problem, nothing changes.
 * `addToDeckBox: true` also records the imported cards as physical cards in the deck's storage area, as the
 * printings the lines name (set, number and *F* / *E* foil markers) in the card's default language: for each
 * printing, the copies the deck box does not hold yet (so importing again does not double them).
 */
router.post('/:id/import', asyncHandler(async (req, res) => {
  const deck = ownedDeck(req.user.id, req.params.id);
  const game = deckGame(deck.game);
  const text = String(req.body?.text ?? '');
  const replace = req.body?.replace !== false;
  const addToDeckBox = req.body?.addToDeckBox === true;
  if (text.length > 20000) throw new HttpError(400, 'That deck list is too long.');

  const { lines, problems } = game.deck.parseList(text);
  if (!lines.length && !problems.length) throw new HttpError(400, 'Paste a deck list first.');

  // A failed lookup means "no such card", except when the card database itself is refusing or
  // unreachable (e.g. rate limited): then stop and say so instead of blaming every line.
  const notFound = (err) => {
    if (err?.status >= 500) throw err;
    return null;
  };
  const resolved = game.deck.resolveLines
    ? await game.deck.resolveLines(lines) // batched lookups, where the provider supports them
    : await mapLimit(lines, 6, (line) => game.deck.resolveLine(line).catch(notFound));
  const incoming = new Map(); // "cardId|section" -> { card, rules, quantity }
  const physical = new Map(); // "cardId|printingId" -> { card, printing, quantity }: the copies the list stands for
  lines.forEach((line, i) => {
    const card = resolved[i];
    if (!card) {
      problems.push({
        lineNo: line.lineNo,
        text: line.text,
        message: line.setCode && line.number
          ? `No card found for set “${line.setCode}” number ${line.number}.`
          : `No card named “${line.name}” found.`,
      });
      return;
    }
    // The physical copies the line stands for: its printing (e.g. *F* = foil), else the regular one.
    const printings = card.printings?.length ? card.printings : [{ id: 'default', label: 'Default' }];
    const printing = line.finish
      ? printings.find((p) => p.id === `f:${line.finish}`)
      : printings.find((p) => p.id === 'f:nonfoil') ?? printings[0];
    if (!printing) {
      problems.push({ lineNo: line.lineNo, text: line.text, message: `${card.name} (${card.setCode || card.setId}) ${card.number} was not printed in ${line.finish === 'etched' ? 'etched foil' : line.finish}.` });
      return;
    }
    const copiesKey = `${card.id}|${printing.id}`;
    const copies = physical.get(copiesKey) ?? { card, printing, quantity: 0 };
    copies.quantity += line.count;
    physical.set(copiesKey, copies);

    const rules = game.deck.describeCard(card, { section: line.section });
    const key = `${card.id}|${rules.section}`;
    const item = incoming.get(key) ?? { card, rules, quantity: 0 };
    item.quantity += line.count;
    incoming.set(key, item);
  });
  problems.sort((a, b) => (a.lineNo ?? 0) - (b.lineNo ?? 0));

  // Check the copy limit on everything that could be read, so all problems are reported at once.
  const proposed = replace ? [] : currentForLimits(loadLines(deck.id));
  for (const { card, rules, quantity } of incoming.values()) {
    const same = proposed.find((l) => l.cardId === card.id && l.section === rules.section);
    if (same) same.quantity += quantity;
    else proposed.push({ name: card.name, quantity, limitKey: rules.limitKey, cardId: card.id, section: rules.section });
  }
  const overLimit = limitProblems(game, proposed);
  if (problems.length || overLimit.length) {
    throw new HttpError(400, problems.length
      ? 'Some lines have problems. Nothing was changed; fix them and try again.'
      : 'The list breaks the copy limit. Nothing was changed.', [...problems, ...overLimit]);
  }

  const addedToDeckBox = transaction(() => {
    if (replace) db.prepare('DELETE FROM deck_cards WHERE deck_id = ?').run(deck.id);
    for (const { card, rules, quantity } of incoming.values()) {
      saveCard(game.id, card);
      upsertLine(deck, card, rules, quantity, { add: true });
    }
    mergeLinesByName(game, deck.id);
    touch(deck.id);
    if (!addToDeckBox) return 0;

    // Fill the deck box with the exact printings the list names (set, number and foil), adding only the copies
    // of each printing the deck box does not hold yet, so importing again does not double them.
    const held = db.prepare(`SELECT COALESCE(SUM(quantity), 0) AS n FROM collection_entries
      WHERE storage_id = ? AND game = ? AND card_id = ? AND printing_id = ? AND grading_company_id IS NULL`);
    let added = 0;
    for (const { card, printing, quantity } of physical.values()) {
      const short = quantity - held.get(deck.storage_id, game.id, card.id, printing.id).n;
      if (short <= 0) continue;
      addCopies(deck.storage_id, game.id, card.id, printing, card.defaultLanguage ?? 'en', short);
      added += short;
    }
    return added;
  });
  res.json({
    ...(await deckDetail(deck, req.user)),
    imported: [...incoming.values()].reduce((sum, i) => sum + i.quantity, 0),
    addedToDeckBox,
  });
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
        language: game.languageLabel?.(c.language) ?? c.language,
        quantity: take,
      });
    }
    if (need > 0) {
      const first = group.lines[0];
      const setSpecific = first.match_key.includes('|s:'); // e.g. a Pokémon must come from the same set
      missing.push({
        name: first.name,
        setCode: setSpecific ? first.set_code : null,
        setName: setSpecific ? first.set_name : null,
        quantity: need,
      });
    }
  }
  return { moves, missing };
}

router.post('/:id/build', asyncHandler(async (req, res) => {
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
    ...(dryRun ? {} : await deckDetail(deck, req.user)),
  });
}));

export default router;
