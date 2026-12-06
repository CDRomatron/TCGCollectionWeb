import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import db, { transaction } from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';
import { requireUser } from '../auth.js';
import { getGame } from '../games/index.js';
import { validateCertNumber } from '../grading.js';
import { MAX_QUANTITY, addCopies, saveCard } from '../collection.js';
import { detectDelimiter, splitCsv, toCsv } from '../csv.js';
import { requestedGame, STORAGE_KINDS } from './storage.js';
import { mergeLinesByName, upsertLine } from './decks.js';

/**
 * Export a user's whole collection of one game as CSV, and import such a file (e.g. on another server).
 *
 * One row per record, `type` saying which:
 *   storage  an empty storage area (or deck), so it is recreated too
 *   card     copies of a card in a storage area (one printing, language and, for a slab, grading)
 *   deck     a line of a deck list (the deck's storage area holds the physical cards, as `card` rows)
 *
 * Importing adds to what the user already has: cards go into the storage area (or deck) with the same name and
 * type, which is created if missing. Cards are looked up with the data provider (which also checks them) before
 * anything is saved, so large files are imported in the background while the page shows progress.
 */
const router = Router();
router.use(requireUser);

export const MAX_TRANSFER_BYTES = 10 * 1024 * 1024;
const MAX_ROWS = 50_000;
const MAX_DECK_LINE_QUANTITY = 999;
const MAX_PROBLEMS = 200;

// `storage_ref` tells apart storage areas with the same name; `deck` is "yes" for a deck's storage area (a few
// older Deck-type storage areas have no deck).
const HEADER = ['game', 'type', 'storage_ref', 'storage_area', 'storage_kind', 'storage_description', 'deck', 'deck_format', 'section',
  'card_id', 'name', 'set_id', 'set_name', 'number', 'printing_id', 'printing', 'language', 'quantity',
  'grading_company', 'cert_number'];

// --- Export -------------------------------------------------------------------------

router.get('/export', (req, res) => {
  const game = getGame(requestedGame(req));
  const areas = db.prepare(`SELECT s.*, d.id AS deck_id, d.format AS deck_format FROM storage_areas s
    LEFT JOIN decks d ON d.storage_id = s.id
    WHERE s.user_id = ? AND s.game = ? ORDER BY s.kind = 'deck', s.name COLLATE NOCASE, s.id`).all(req.user.id, game.id);
  const entries = db.prepare(`SELECT e.*, c.name, c.set_id, c.set_name, c.number, g.name AS company
    FROM collection_entries e
    JOIN storage_areas s ON s.id = e.storage_id
    JOIN cards c ON c.game = e.game AND c.card_id = e.card_id
    LEFT JOIN grading_companies g ON g.id = e.grading_company_id
    WHERE s.user_id = ? AND s.game = ?
    ORDER BY c.set_name COLLATE NOCASE, CAST(c.number AS INTEGER), c.number, e.printing_label, e.language, e.id`)
    .all(req.user.id, game.id);
  const lines = db.prepare(`SELECT l.*, c.name, c.set_id, c.set_name, c.number FROM deck_cards l
    JOIN decks d ON d.id = l.deck_id
    JOIN cards c ON c.game = l.game AND c.card_id = l.card_id
    WHERE d.user_id = ? AND d.game = ? ORDER BY l.section, l.position, l.id`).all(req.user.id, game.id);

  const rows = [];
  for (const area of areas) {
    const base = (type) => [game.id, type, area.id, area.name, area.kind, area.description, area.deck_id ? 'yes' : '',
      area.deck_format ?? ''];
    const cards = entries.filter((e) => e.storage_id === area.id);
    const deckLines = area.deck_id ? lines.filter((l) => l.deck_id === area.deck_id) : [];
    if (!cards.length && !deckLines.length) rows.push([...base('storage'), '', '', '', '', '', '', '', '', '', '', '', '']);
    for (const l of deckLines) {
      rows.push([...base('deck'), l.section, l.card_id, l.name, l.set_id, l.set_name, l.number, '', '', '', l.quantity, '', '']);
    }
    for (const e of cards) {
      rows.push([...base('card'), '', e.card_id, e.name, e.set_id, e.set_name, e.number, e.printing_id,
        e.printing_label, e.language, e.quantity, e.company ?? '', e.cert_number ?? '']);
    }
  }

  const date = new Date().toISOString().slice(0, 10);
  res.set({
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="tcg-collection-${game.id}-${date}.csv"`,
    'Cache-Control': 'no-store',
  });
  // The byte order mark makes spreadsheet apps read the file as UTF-8 (card names in other languages).
  res.send(`﻿${toCsv(HEADER, rows)}`);
});

// --- Import: reading the file ---------------------------------------------------------

/** Parse and check an export file for `game`. Returns { rows, problems }; rows are ready to import. */
function parseTransferCsv(text, game) {
  const problems = [];
  const [head, ...data] = splitCsv(text, detectDelimiter(text));
  const col = Object.fromEntries(HEADER.map((name) => [name, head?.fields.findIndex((f) => f.trim().toLowerCase() === name) ?? -1]));
  const missing = ['type', 'storage_area', 'storage_kind', 'card_id', 'quantity'].filter((c) => col[c] < 0);
  if (!head || missing.length) {
    problems.push({ lineNo: head?.lineNo ?? 1, message: `This is not a collection export from this app (missing columns: ${missing.join(', ') || 'all'}).` });
    return { rows: [], problems };
  }
  if (data.length > MAX_ROWS) {
    problems.push({ lineNo: head.lineNo, message: `The file has ${data.length.toLocaleString()} rows; import at most ${MAX_ROWS.toLocaleString()} at a time.` });
    return { rows: [], problems };
  }

  const companies = new Map(db.prepare('SELECT id, name FROM grading_companies').all().map((c) => [c.name.toLowerCase(), c]));
  const sections = new Set((game.deck?.sections ?? []).map((s) => s.id));
  const formats = new Set((game.deck?.formats ?? []).map((f) => f.id));
  const rows = [];
  for (const { lineNo, fields } of data) {
    const get = (name) => (col[name] >= 0 ? String(fields[col[name]] ?? '').trim() : '');
    const fail = (message) => problems.push({ lineNo, message });
    const rowGame = get('game');
    if (rowGame && rowGame !== game.id) { fail(`This row is for another game (“${rowGame}”). Import it with that game selected.`); continue; }

    const type = get('type').toLowerCase();
    const row = {
      lineNo, type, ref: get('storage_ref'), area: get('storage_area'), kind: get('storage_kind').toLowerCase() || 'other',
      description: get('storage_description'), format: get('deck_format'), section: get('section'),
      isDeck: false,
      cardId: get('card_id'), name: get('name'), printingId: get('printing_id'), language: get('language'),
    };
    if (!['storage', 'card', 'deck'].includes(type)) { fail('The type must be storage, card or deck.'); continue; }
    if (!row.area || row.area.length > 80) { fail('The storage area name is required (up to 80 characters).'); continue; }
    if (row.ref.length > 40) { fail('The storage_ref is too long (40 characters max).'); continue; }
    if (!STORAGE_KINDS.includes(row.kind)) { fail(`Unknown storage type “${row.kind}”.`); continue; }
    if (row.description.length > 500) { fail('The storage description is too long (500 characters max).'); continue; }
    if (row.kind === 'deck' && !game.deck) { fail(`${game.name} has no decks.`); continue; }
    if (row.format && !formats.has(row.format)) { fail(`Unknown deck format “${row.format}”.`); continue; }
    // Files without the deck column: every Deck-type storage area is a deck.
    row.isDeck = row.kind === 'deck' && (col.deck < 0 || get('deck').toLowerCase() === 'yes');
    if (type === 'deck' && !row.isDeck) { fail('Deck list rows need the storage type “deck” and deck “yes”.'); continue; }
    if (type === 'storage') { rows.push(row); continue; }

    if (!row.cardId || row.cardId.length > 100) { fail('The card_id is missing.'); continue; }
    const quantity = Number(get('quantity'));
    const max = type === 'deck' ? MAX_DECK_LINE_QUANTITY : MAX_QUANTITY;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > max) { fail(`The quantity must be a whole number from 1 to ${max.toLocaleString()}.`); continue; }
    row.quantity = quantity;

    if (type === 'deck') {
      if (!sections.has(row.section)) { fail(`Unknown deck section “${row.section}” (expected ${[...sections].join(', ')}).`); continue; }
      rows.push(row);
      continue;
    }

    const companyName = get('grading_company');
    const cert = get('cert_number');
    if (companyName || cert) {
      const company = companies.get(companyName.toLowerCase());
      if (!company) { fail(`Unknown grading company “${companyName}”. The administrator can add it on the Admin page.`); continue; }
      try { row.cert = validateCertNumber(cert); } catch (err) { fail(err.message); continue; }
      if (quantity !== 1) { fail('A graded card is one slab, so its quantity must be 1.'); continue; }
      row.company = company;
    }
    rows.push(row);
  }

  // The same slab twice in the file.
  const certs = new Map();
  for (const r of rows.filter((x) => x.cert)) {
    const key = `${r.company.id}|${r.cert.toLowerCase()}`;
    if (certs.has(key)) problems.push({ lineNo: r.lineNo, message: `${r.company.name} cert ${r.cert} is also on line ${certs.get(key)}.` });
    else certs.set(key, r.lineNo);
  }
  return { rows, problems };
}

// --- Import: looking cards up and saving --------------------------------------------------

/** Run async work over items with limited concurrency (be polite to upstream APIs). */
async function mapLimit(items, limit, fn) {
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
}

const BATCH_SIZE = 75;           // cards per batched lookup (Scryfall's /cards/collection limit)
const BATCH_PAUSE_MS = 1500;     // between batches, so a big import stays well inside the provider's limits
const BUSY_WAIT_MS = 60_000;     // when the provider says it is busy (rate limited), wait this long and retry
const BUSY_RETRIES = 5;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const isBusy = (err) => err?.status === 429 || err?.status === 503;

/** Run `fn`, waiting and retrying while the provider is busy. `onWait(true/false)` reports the waiting. */
async function patiently(fn, onWait) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn();
    } catch (err) {
      if (!isBusy(err) || attempt >= BUSY_RETRIES) throw err;
      onWait(true);
      await sleep(BUSY_WAIT_MS);
      onWait(false);
    }
  }
}

/**
 * Map(cardId -> CardDetail) for every card in the file, reporting progress as cards are looked up. Uses the
 * provider's batched lookup when it has one (Magic), else one card at a time with a few in parallel.
 */
async function lookUpCards(game, ids, job) {
  const cards = new Map();
  const onWait = (waiting) => { job.waiting = waiting; };
  if (game.getCards) {
    for (let i = 0; i < ids.length; i += BATCH_SIZE) {
      if (i) await sleep(BATCH_PAUSE_MS);
      const batch = ids.slice(i, i + BATCH_SIZE);
      for (const [id, card] of await patiently(() => game.getCards(batch), onWait)) cards.set(id, card);
      job.done = Math.min(ids.length, i + batch.length);
    }
    return cards;
  }
  await mapLimit(ids, 6, async (id) => {
    const card = await patiently(() => game.getCard(id), onWait).catch((err) => {
      if (err?.status >= 500 || err?.status === 429) throw err; // unavailable: stop, don't blame the file
      return null;
    });
    if (card) cards.set(id, card);
    job.done++;
  });
  return cards;
}

/** The printing and language a `card` row stands for, checked against the card; or { error }. */
function checkCopy(game, card, row) {
  const languageId = row.language || card.defaultLanguage;
  let language = (card.languages ?? []).find((l) => l.id === languageId);
  if (!language && card.languagesComplete === false) {
    // Only the card's own language was looked up (Magic, batched): accept any language the game knows.
    const label = game.languageLabel?.(languageId);
    if (label && label !== String(languageId).toUpperCase()) language = { id: languageId, label };
  }
  if (!language) return { error: `${card.name} was not printed in “${languageId}”, according to ${game.source.name}.` };
  const printings = language.printings ?? card.printings;
  const printing = row.printingId ? printings.find((p) => p.id === row.printingId) : printings[0];
  if (!printing) return { error: `${card.name} has no printing “${row.printingId}” in ${language.label}.` };
  return { printing, language: language.id };
}

/** Keep the local names and images other languages already have, when the lookup only had one language. */
function withKnownLanguages(gameId, card) {
  if (card.languagesComplete !== false) return card;
  const row = db.prepare('SELECT data_json FROM cards WHERE game = ? AND card_id = ?').get(gameId, card.id);
  let known = {};
  try { known = JSON.parse(row?.data_json || '{}').languages ?? {}; } catch { /* nothing known */ }
  const have = new Set(card.languages.map((l) => l.id));
  const extra = Object.entries(known).filter(([id]) => !have.has(id)).map(([id, l]) => ({ id, ...l }));
  return { ...card, languages: [...card.languages, ...extra] };
}

function saveImport(userId, game, rows, cards) {
  const findArea = db.prepare(`SELECT s.id, d.id AS deck_id FROM storage_areas s LEFT JOIN decks d ON d.storage_id = s.id
    WHERE s.user_id = ? AND s.game = ? AND s.kind = ? AND s.name = ? COLLATE NOCASE ORDER BY s.id`);
  const certTaken = db.prepare(`SELECT 1 FROM collection_entries e JOIN storage_areas s ON s.id = e.storage_id
    WHERE s.user_id = ? AND e.grading_company_id = ? AND e.cert_number = ? COLLATE NOCASE`);
  const result = { storageAreasCreated: 0, decksCreated: 0, copiesAdded: 0, gradedAdded: 0, gradedSkipped: 0, deckLinesAdded: 0 };

  return transaction(() => {
    const areas = new Map(); // storage_ref (or "kind|name" without one) -> { id, deckId }
    const usedExisting = new Set(); // existing storage areas already matched to an area in the file
    const areaFor = (row) => {
      const key = row.ref ? `ref:${row.ref}` : `${row.kind}|${row.area.toLowerCase()}`;
      if (areas.has(key)) return areas.get(key);
      // An existing storage area with this name and type takes the cards, unless another area of the file
      // (with the same name) already went into it: same-named areas stay apart, as they were.
      let area = findArea.all(userId, game.id, row.kind, row.area).find((a) => !usedExisting.has(a.id));
      if (area) {
        usedExisting.add(area.id);
        area = { id: area.id, deckId: area.deck_id };
        if (row.isDeck && !area.deckId) {
          // A deck-type storage area without its deck (from older versions): give it one.
          area.deckId = db.prepare('INSERT INTO decks (user_id, storage_id, game, name, format) VALUES (?, ?, ?, ?, ?)')
            .run(userId, area.id, game.id, row.area, row.format || null).lastInsertRowid;
          result.decksCreated++;
        }
      } else {
        const id = db.prepare('INSERT INTO storage_areas (user_id, game, name, kind, description) VALUES (?, ?, ?, ?, ?)')
          .run(userId, game.id, row.area, row.kind, row.description).lastInsertRowid;
        area = { id, deckId: null };
        usedExisting.add(id);
        result.storageAreasCreated++;
        if (row.isDeck) {
          area.deckId = db.prepare('INSERT INTO decks (user_id, storage_id, game, name, format) VALUES (?, ?, ?, ?, ?)')
            .run(userId, id, game.id, row.area, row.format || null).lastInsertRowid;
          result.decksCreated++;
        }
      }
      areas.set(key, area);
      return area;
    };

    for (const card of cards.values()) saveCard(game.id, withKnownLanguages(game.id, card));
    for (const row of rows) {
      const area = areaFor(row);
      if (row.type === 'storage') continue;
      const card = cards.get(row.cardId);
      if (row.type === 'deck') {
        const rules = game.deck.describeCard(card, { section: row.section });
        upsertLine({ id: area.deckId, game: game.id }, card, rules, row.quantity, { add: true });
        result.deckLinesAdded++;
        continue;
      }
      if (row.company) {
        if (certTaken.get(userId, row.company.id, row.cert)) { result.gradedSkipped++; continue; }
        db.prepare(`INSERT INTO collection_entries
          (storage_id, game, card_id, printing_id, printing_label, language, quantity, grading_company_id, cert_number)
          VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`)
          .run(area.id, game.id, card.id, row.printing.id, row.printing.label, row.languageId, row.company.id, row.cert);
        result.gradedAdded++;
        continue;
      }
      addCopies(area.id, game.id, card.id, row.printing, row.languageId, row.quantity);
      result.copiesAdded += row.quantity;
    }
    const touched = [...areas.values()];
    for (const a of touched) db.prepare(`UPDATE storage_areas SET updated_at = datetime('now') WHERE id = ?`).run(a.id);
    for (const a of touched.filter((x) => x.deckId)) {
      mergeLinesByName(game, a.deckId);
      db.prepare(`UPDATE decks SET updated_at = datetime('now') WHERE id = ?`).run(a.deckId);
    }
    return result;
  });
}

// --- Import jobs ----------------------------------------------------------------------

const JOB_TTL_MS = 60 * 60 * 1000;
const jobs = new Map(); // id -> { id, userId, game, status, done, total, result, error, problems, finishedAt }

function purgeJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) if (job.finishedAt && now - job.finishedAt > JOB_TTL_MS) jobs.delete(id);
}

const jobView = (job) => ({
  id: job.id, game: job.game, status: job.status, done: job.done, total: job.total, waiting: Boolean(job.waiting),
  result: job.result ?? null, error: job.error ?? null, problems: job.problems ?? [],
});

async function runImport(job, game, rows) {
  try {
    const ids = [...new Set(rows.filter((r) => r.type !== 'storage').map((r) => r.cardId))];
    job.total = ids.length;
    const cards = await lookUpCards(game, ids, job);

    const problems = [];
    for (const row of rows) {
      if (row.type === 'storage') continue;
      const card = cards.get(row.cardId);
      if (!card) {
        problems.push({ lineNo: row.lineNo, message: `No card with the id “${row.cardId}”${row.name ? ` (${row.name})` : ''} in ${game.source.name}.` });
        continue;
      }
      if (row.type === 'card') {
        const copy = checkCopy(game, card, row);
        if (copy.error) problems.push({ lineNo: row.lineNo, message: copy.error });
        else Object.assign(row, { printing: copy.printing, languageId: copy.language });
      }
    }
    if (problems.length) {
      Object.assign(job, { status: 'failed', error: `${problems.length.toLocaleString()} row${problems.length === 1 ? ' has a problem' : 's have problems'}. Nothing was imported; fix ${problems.length === 1 ? 'it' : 'them'} and try again.`, problems: problems.slice(0, MAX_PROBLEMS) });
      return;
    }
    job.status = 'saving';
    job.result = saveImport(job.userId, game, rows, cards);
    job.status = 'done';
  } catch (err) {
    console.warn(`Collection import (${game.id}): ${err.message}`);
    Object.assign(job, { status: 'failed', error: err.expose || err.status < 500 ? err.message : 'The import failed. Nothing was imported; please try again.' });
  } finally {
    job.finishedAt = Date.now();
  }
}

router.post('/import', asyncHandler(async (req, res) => {
  purgeJobs();
  const game = getGame(requestedGame(req));
  const text = String(req.body?.text ?? '');
  if (!text.trim()) throw new HttpError(400, 'Choose an exported CSV file first.');
  if (text.length > MAX_TRANSFER_BYTES) throw new HttpError(400, 'That file is too large (10 MB max).');
  if ([...jobs.values()].some((j) => j.userId === req.user.id && !j.finishedAt)) {
    throw new HttpError(409, 'An import is already running. Wait for it to finish.');
  }

  const { rows, problems } = parseTransferCsv(text, game);
  if (!rows.length && !problems.length) throw new HttpError(400, 'The file has no rows to import.');
  if (problems.length) {
    throw new HttpError(400, `${problems.length.toLocaleString()} row${problems.length === 1 ? ' has a problem' : 's have problems'}. Nothing was imported; fix ${problems.length === 1 ? 'it' : 'them'} and try again.`, problems.slice(0, MAX_PROBLEMS));
  }

  const job = { id: randomUUID(), userId: req.user.id, game: game.id, status: 'running', done: 0, total: 0 };
  jobs.set(job.id, job);
  runImport(job, game, rows); // in the background; the page polls GET /import/:id
  res.status(202).json({ job: jobView(job) });
}));

router.get('/import/:id', (req, res) => {
  const job = jobs.get(String(req.params.id));
  if (!job || job.userId !== req.user.id) throw new HttpError(404, 'That import is no longer known.');
  res.json({ job: jobView(job) });
});

export default router;
