import { HttpError } from '../errors.js';
import { TtlCache } from './cache.js';
import { normalizeName } from './names.js';
import { splitCsv } from '../csv.js';

/**
 * Magic: The Gathering provider backed by Scryfall (https://scryfall.com/docs/api).
 * Translates Scryfall responses into the generic shapes described in ./index.js.
 *
 * Every printing has its own Scryfall id, so a card here is one printing in one set
 * (e.g. Lightning Bolt from M10 #146). Only paper printings are offered: this app tracks
 * physical cards.
 */

const API = 'https://api.scryfall.com';
const HOUR = 3600_000;
// Both providers ask clients to cache what they download; Scryfall asks for at least 24 hours.
const DAY = 24 * HOUR;
const SCRYFALL_PAGE = 175; // Scryfall's fixed search page size
const cache = new TtlCache();

// --- HTTP ---------------------------------------------------------------------

/*
 * Rate limits. Scryfall wants a User-Agent and Accept header, at most ~10 requests a second in
 * general, and fewer (2 a second) for its heavier endpoints: search, named, random and collection.
 * Going over gets HTTP 429 with a Retry-After header, and ignoring that can get the server's IP
 * blocked, so after a 429 *every* request waits until Scryfall says it may try again.
 */
const GAP_MS = 100;
const HEAVY_GAP_MS = 500;
const HEAVY = /^\/cards\/(search|named|random|collection)\b/;
const MAX_RETRY_WAIT_MS = 20_000; // wait this long at most within one request; beyond that, tell the user
let nextSlot = 0; // all requests
let nextHeavySlot = 0; // heavy endpoints
let blockedUntil = 0; // set by a 429

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

/** Reserve the next time slot for a request (requests queue up in order). */
function throttle(path) {
  const now = Date.now();
  let start = Math.max(now, nextSlot, blockedUntil);
  if (HEAVY.test(path)) {
    start = Math.max(start, nextHeavySlot);
    nextHeavySlot = start + HEAVY_GAP_MS;
  }
  nextSlot = start + GAP_MS;
  return sleep(start - now);
}

function rateLimitedError(waitMs) {
  return new HttpError(503, `Scryfall is limiting how fast cards can be looked up. Please wait about ${Math.ceil(waitMs / 1000)} seconds and try again.`);
}

/** Call a Scryfall endpoint (GET, or POST with a JSON body). Returns null for 404 ("no cards matched" too). */
async function scryfall(path, params, body, { retried = false } = {}) {
  const waiting = blockedUntil - Date.now();
  if (waiting > MAX_RETRY_WAIT_MS) throw rateLimitedError(waiting);
  await throttle(path);
  const url = `${API}${path}${params ? `?${new URLSearchParams(params)}` : ''}`;
  const res = await fetch(url, {
    method: body ? 'POST' : 'GET',
    headers: {
      Accept: 'application/json',
      'User-Agent': 'tcg-collection-web/1.0',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  if (res.status === 429) {
    // Back off for as long as Scryfall asks (default a minute), for every request, then retry once.
    const seconds = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    const waitMs = (Number.isFinite(seconds) && seconds > 0 ? seconds : 60) * 1000;
    blockedUntil = Math.max(blockedUntil, Date.now() + waitMs);
    console.warn(`[scryfall] rate limited on ${path}; pausing Scryfall requests for ${Math.round(waitMs / 1000)}s`);
    if (retried || waitMs > MAX_RETRY_WAIT_MS) throw rateLimitedError(waitMs);
    return scryfall(path, params, body, { retried: true });
  }
  if (res.status === 404) return null;
  if (res.status === 400) {
    // e.g. a search the user typed that Scryfall's syntax cannot read; pass its explanation on.
    const body = await res.json().catch(() => null);
    throw new HttpError(400, body?.details ? `Scryfall: ${body.details}` : 'Scryfall could not read that search.');
  }
  if (!res.ok) {
    const err = new Error(`Scryfall request failed (${res.status})`);
    err.status = 502;
    throw err;
  }
  return res.json();
}

const cached = (key, ttl, path, params) => cache.get(`${key}:${path}?${new URLSearchParams(params ?? {})}`, ttl, () => scryfall(path, params));

// --- Sets -------------------------------------------------------------------

// Set types in picker order. Digital-only sets (Alchemy, MTGO/Arena-only) are left out.
const SET_GROUPS = [
  ['expansion', 'Expansions'],
  ['core', 'Core sets'],
  ['masters', 'Masters & reprint sets'],
  ['eternal', 'Eternal sets'],
  ['draft_innovation', 'Draft innovation'],
  ['commander', 'Commander'],
  ['starter', 'Starter & intro'],
  ['duel_deck', 'Duel Decks'],
  ['from_the_vault', 'From the Vault'],
  ['spellbook', 'Signature Spellbook'],
  ['premium_deck', 'Premium decks'],
  ['arsenal', 'Arsenal'],
  ['box', 'Box sets & Secret Lair'],
  ['masterpiece', 'Masterpiece series'],
  ['planechase', 'Planechase'],
  ['archenemy', 'Archenemy'],
  ['vanguard', 'Vanguard'],
  ['funny', 'Un-sets & playtest'],
  ['promo', 'Promos'],
  ['token', 'Tokens'],
  ['memorabilia', 'Memorabilia'],
  ['minigame', 'Minigames'],
];
const GROUP_ORDER = new Map(SET_GROUPS.map(([type], i) => [type, i]));
const GROUP_LABEL = new Map(SET_GROUPS);

function titleCase(value) {
  return String(value).split(/[-_\s]+/).filter(Boolean).map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(' ');
}

function mapSet(set) {
  return {
    id: set.code,
    name: set.name,
    group: GROUP_LABEL.get(set.set_type) ?? titleCase(set.set_type ?? 'Other'),
    logo: null,
    symbol: set.icon_svg_uri ?? null,
    cardCount: set.card_count ?? null,
    releaseDate: set.released_at ?? null,
    code: String(set.code).toUpperCase(),
    type: set.set_type,
  };
}

async function loadSets() {
  const list = await scryfall('/sets');
  return (list?.data ?? [])
    .filter((s) => !s.digital && s.card_count > 0)
    .sort((a, b) => {
      const ga = GROUP_ORDER.get(a.set_type) ?? 999;
      const gb = GROUP_ORDER.get(b.set_type) ?? 999;
      return ga - gb || String(b.released_at ?? '').localeCompare(String(a.released_at ?? ''));
    })
    .map(mapSet);
}

function listSets() {
  return cache.get('sets', DAY, loadSets);
}

// --- Cards --------------------------------------------------------------------

/** Images: single-faced cards have image_uris; double-faced cards have them per face (front first). */
function images(card) {
  const uris = card.image_uris ?? card.card_faces?.find((f) => f.image_uris)?.image_uris ?? {};
  return { image: uris.normal ?? uris.small ?? null, imageLarge: uris.large ?? uris.png ?? uris.normal ?? null };
}

function summary(card) {
  return {
    id: card.id,
    name: card.name,
    number: card.collector_number ?? '',
    setId: card.set,
    setName: card.set_name ?? '',
    image: images(card).image,
  };
}

/** Escape a value for use inside a quoted Scryfall search term. */
const quoteTerm = (value) => `"${String(value).replace(/["\\]/g, '')}"`;

/**
 * Search paper printings. The query uses Scryfall's syntax, so plain names work and so do
 * filters such as "t:goblin" or "c:r". Our pages (any size) are mapped onto Scryfall's
 * fixed 175-card pages.
 */
async function searchCards({ query = '', setId = '', page = 1, pageSize = 40 }) {
  const terms = [];
  if (query) terms.push(query);
  if (setId) terms.push(`set:${quoteTerm(setId)}`);
  terms.push('game:paper');
  const params = {
    q: terms.join(' '),
    unique: 'prints',
    order: setId ? 'set' : 'name',
    // Browsing a set should show everything in it, including tokens and alternate arts.
    ...(setId ? { include_extras: 'true', include_variations: 'true' } : {}),
  };

  const start = (page - 1) * pageSize;
  const end = start + pageSize; // exclusive
  const firstPage = Math.floor(start / SCRYFALL_PAGE) + 1;
  const lastPage = Math.floor((end - 1) / SCRYFALL_PAGE) + 1;

  const rows = [];
  let total = 0;
  for (let p = firstPage; p <= lastPage; p++) {
    const result = await cached('search', DAY, '/cards/search', { ...params, page: String(p) });
    if (!result) break;
    total = result.total_cards ?? 0;
    const offset = (p - 1) * SCRYFALL_PAGE;
    result.data.forEach((card, i) => {
      const index = offset + i;
      if (index >= start && index < end) rows.push(card);
    });
    if (!result.has_more) break;
  }
  return { cards: rows.map(summary), hasMore: end < total };
}

// Scryfall ids are RFC 4122 UUIDs; Scryfall rejects a whole /cards/collection batch over one malformed id.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const FINISH_LABELS = { nonfoil: 'Non-foil', foil: 'Foil', etched: 'Etched foil', glossy: 'Glossy' };

/** Printings are Scryfall's finishes (non-foil, foil, etched). Each printing already has its own id. */
function printingsFor(card) {
  const finishes = Array.isArray(card.finishes) && card.finishes.length ? card.finishes : ['nonfoil'];
  return finishes.map((f) => ({ id: `f:${f}`, label: FINISH_LABELS[f] ?? titleCase(f) }));
}

function detail(card) {
  const typeLine = card.type_line ?? card.card_faces?.map((f) => f.type_line).join(' // ') ?? '';
  const oracle = card.oracle_text ?? card.card_faces?.map((f) => f.oracle_text ?? '').join('\n') ?? '';
  return {
    ...summary(card),
    imageLarge: images(card).imageLarge,
    rarity: card.rarity ? titleCase(card.rarity) : null,
    category: typeLine,
    oracleText: oracle,
    setCode: String(card.set ?? '').toUpperCase(),
    // When this printing came out, and whether it is a promo: the deck list shows a card's newest regular printing.
    releasedAt: card.released_at ?? null,
    promo: card.set_type === 'promo' || Boolean(card.promo),
    printings: printingsFor(card),
    ...groupsFor(card),
    prices: pricesFor(card),
  };
}

// --- Prices -------------------------------------------------------------------------

// Scryfall passes on daily prices from TCGplayer (USD) and Cardmarket (EUR) for each printing's finishes.
// (Cardhoarder's MTGO ticket prices are for online cards, so they are left out.)
const PRICE_SOURCES = [
  { id: 'tcgplayer', label: 'TCGplayer', currency: 'USD', detail: 'market price' },
  { id: 'cardmarket', label: 'Cardmarket', currency: 'EUR', detail: 'trend price' },
];
const PRICE_FIELDS = {
  tcgplayer: { 'f:nonfoil': 'usd', 'f:foil': 'usd_foil', 'f:etched': 'usd_etched' },
  cardmarket: { 'f:nonfoil': 'eur', 'f:foil': 'eur_foil', 'f:etched': 'eur_etched' },
};

/** { [sourceId]: { currency, updated, amounts: { [printingId]: number } } } for one card. */
function pricesFor(card) {
  const updated = new Date().toISOString(); // Scryfall updates prices once a day and does not date them
  const out = {};
  for (const source of PRICE_SOURCES) {
    const amounts = {};
    for (const [printingId, field] of Object.entries(PRICE_FIELDS[source.id])) {
      const value = Number.parseFloat(card.prices?.[field]);
      if (Number.isFinite(value) && value > 0) amounts[printingId] = value;
    }
    out[source.id] = { currency: source.currency, updated, amounts };
  }
  return out;
}

/**
 * Prices of the cheapest paper printing of each name (deck lines count any printing), per source and finish.
 * One search per name, sorted by price. Returns Map(name -> prices, or null when no printing has a price).
 */
async function cheapestByName(names) {
  const found = new Map();
  for (const name of names) {
    const result = await scryfall('/cards/search', {
      q: `!"${name.replace(/"/g, '')}" game:paper unique:prints`, order: 'usd', dir: 'asc',
    }).catch((err) => {
      if (err?.status === 404) return null; // no printing matches
      throw err;
    });
    const out = {};
    for (const source of PRICE_SOURCES) out[source.id] = { currency: source.currency, updated: new Date().toISOString(), amounts: {} };
    for (const card of result?.data ?? []) {
      for (const [sourceId, entry] of Object.entries(pricesFor(card))) {
        for (const [printingId, amount] of Object.entries(entry.amounts)) {
          const current = out[sourceId].amounts[printingId];
          if (current === undefined || amount < current) out[sourceId].amounts[printingId] = amount;
        }
      }
    }
    found.set(name, Object.values(out).some((e) => Object.keys(e.amounts).length) ? out : null);
  }
  return found;
}

/** Current prices of several stored cards (batched through /cards/collection). Returns Map(cardId -> prices). */
async function describePrices(cardIds) {
  const found = await lookupCollection(cardIds.filter((id) => UUID.test(id)).map((id) => ({ id })));
  return new Map([...found.values()].map((card) => [card.id, pricesFor(card)]));
}

// Groups offered on the storage page. A card is filed under the first type on its front face that is in this list.
const TYPE_GROUPS = ['Creature', 'Planeswalker', 'Battle', 'Land', 'Instant', 'Sorcery', 'Artifact', 'Enchantment', 'Other'];
const COLOUR_GROUPS = ['White', 'Blue', 'Black', 'Red', 'Green', 'Multicolour', 'Colourless'];
const COLOUR_NAMES = { W: 'White', U: 'Blue', B: 'Black', R: 'Red', G: 'Green' };

/** Card type and colour group of a card, from its front face (a land on the back of an MDFC does not count). */
function groupsFor(card) {
  const front = card.card_faces?.[0];
  const typeLine = String(front?.type_line ?? card.type_line ?? '').split('//')[0].split(/[—-]/)[0];
  const types = typeLine.split(/\s+/).filter(Boolean);
  const typeGroup = TYPE_GROUPS.find((t) => types.includes(t)) ?? 'Other';
  const colors = card.colors ?? front?.colors ?? [];
  const colourGroup = colors.length === 0 ? 'Colourless'
    : colors.length > 1 ? 'Multicolour' : COLOUR_NAMES[colors[0]] ?? 'Colourless';
  return { typeGroup, colourGroup };
}

/** Groups of several stored cards at once (for cards saved before groups existed). Returns Map(cardId -> groups). */
async function describeGroups(cardIds) {
  const ids = cardIds.filter((id) => UUID.test(id));
  const found = await lookupCollection(ids.map((id) => ({ id })));
  return new Map([...found.values()].map((card) => [card.id, groupsFor(card)]));
}

// Scryfall's language codes, in the order they are offered.
const LANGUAGES = [
  ['en', 'English'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['es', 'Spanish'], ['pt', 'Portuguese'],
  ['ja', 'Japanese'], ['ko', 'Korean'], ['ru', 'Russian'], ['zhs', 'Chinese (Simplified)'],
  ['zht', 'Chinese (Traditional)'], ['he', 'Hebrew'], ['la', 'Latin'], ['grc', 'Ancient Greek'], ['ar', 'Arabic'],
  ['sa', 'Sanskrit'], ['ph', 'Phyrexian'], ['qya', 'Quenya'],
];
const LANGUAGE_LABELS = new Map(LANGUAGES);

// Other apps' language codes (ManaBox writes locales such as zh_CN / zh_TW) -> Scryfall's.
const LANGUAGE_ALIASES = {
  zh_cn: 'zhs', zh_sg: 'zhs', zh_hans: 'zhs', chs: 'zhs', 'chinese simplified': 'zhs',
  zh_tw: 'zht', zh_hk: 'zht', zh_mo: 'zht', zh_hant: 'zht', cht: 'zht', 'chinese traditional': 'zht',
  jp: 'ja', kr: 'ko', cn: 'zhs', tw: 'zht',
};

/**
 * A Scryfall language code for an imported language value: a Scryfall code ("zhs"), a locale ("zh_CN",
 * "pt-BR" -> "pt"), or an English language name ("Japanese"). Empty -> null; not recognised -> undefined.
 */
function scryfallLanguage(value) {
  const raw = String(value ?? '').trim().toLowerCase().replace(/-/g, '_');
  if (!raw) return null;
  if (LANGUAGE_LABELS.has(raw)) return raw;
  if (raw in LANGUAGE_ALIASES) return LANGUAGE_ALIASES[raw];
  const named = LANGUAGES.find(([, label]) => label.toLowerCase() === raw.replace(/_/g, ' '));
  if (named) return named[0];
  const base = raw.split('_')[0]; // a language with a region, e.g. pt_BR, es_MX
  if (base !== 'zh' && LANGUAGE_LABELS.has(base)) return base;
  return undefined;
}
const LANGUAGE_ORDER = new Map(LANGUAGES.map(([code], i) => [code, i]));

function languageLabel(code) {
  return LANGUAGE_LABELS.get(code) ?? String(code ?? '').toUpperCase();
}

/**
 * The languages this printing exists in. Scryfall keeps each language as its own card object
 * (same set and collector number), with its own printed name, image and finishes.
 */
async function languagesFor(card) {
  const q = `set:${quoteTerm(card.set)} cn:${quoteTerm(card.collector_number)} lang:any game:paper`;
  const result = await cached('langs', DAY, '/cards/search', {
    q, unique: 'prints', include_extras: 'true', include_variations: 'true',
  }).catch(() => null);
  const prints = result?.data?.length ? result.data : [card];
  if (!prints.some((p) => p.lang === card.lang)) prints.push(card);
  const seen = new Set();
  return prints
    .filter((p) => !seen.has(p.lang) && seen.add(p.lang))
    .sort((a, b) => (LANGUAGE_ORDER.get(a.lang) ?? 99) - (LANGUAGE_ORDER.get(b.lang) ?? 99))
    .map((p) => ({
      id: p.lang,
      label: languageLabel(p.lang),
      name: p.printed_name ?? p.card_faces?.[0]?.printed_name ?? p.name,
      image: images(p).image,
      imageLarge: images(p).imageLarge,
      printings: printingsFor(p), // finishes can differ between languages
    }));
}

async function getCard(cardId) {
  if (!UUID.test(String(cardId))) return null;
  const card = await cached('card', DAY, `/cards/${cardId}`);
  if (!card) return null;
  const languages = await languagesFor(card);
  return {
    ...detail(card),
    languages,
    defaultLanguage: languages.some((l) => l.id === 'en') ? 'en' : card.lang,
  };
}

/**
 * Several cards by id at once (75 per Scryfall request), for importing a whole collection. Faster than getCard,
 * but without the per-language lookups: `languages` holds only the card's own language and `languagesComplete`
 * is false, so other languages cannot be checked. Returns Map(cardId -> CardDetail); unknown ids are left out.
 */
async function getCards(cardIds) {
  const ids = [...new Set(cardIds.map(String))].filter((id) => UUID.test(id));
  const found = await lookupCollection(ids.map((id) => ({ id })));
  const cards = new Map();
  for (const id of ids) {
    const card = found.get(identKey({ id }));
    if (!card) continue;
    cards.set(id, {
      ...detail(card),
      languages: [languageEntry(card, card.lang, card)],
      languagesComplete: false,
      defaultLanguage: card.lang,
    });
  }
  return cards;
}

// --- Deck lists ---------------------------------------------------------------

/*
 * Constructed rules: a main deck of at least 60 cards and a sideboard, with at most 4 copies of
 * any one card name across both. Basic lands are unlimited, as are cards that say "A deck can
 * have any number of cards named ..."; a few cards set their own limit ("up to seven").
 * Any printing of a card counts, so a list line is satisfied by a physical card with the same name.
 */

const SECTIONS = [
  { id: 'commander', label: 'Commander' },
  { id: 'main', label: 'Main deck' },
  { id: 'sideboard', label: 'Sideboard' },
];
const SECTION_IDS = new Set(SECTIONS.map((s) => s.id));

// On the deck page the main deck is shown split by card type (the card's typeGroup), in this order.
const TYPE_SECTIONS = {
  section: 'main',
  groups: [
    { id: 'Planeswalker', label: 'Planeswalkers' }, { id: 'Creature', label: 'Creatures' },
    { id: 'Instant', label: 'Instants' }, { id: 'Sorcery', label: 'Sorceries' },
    { id: 'Artifact', label: 'Artifacts' }, { id: 'Enchantment', label: 'Enchantments' },
    { id: 'Battle', label: 'Battles' }, { id: 'Land', label: 'Lands' }, { id: 'Other', label: 'Other' },
  ],
};

/** Deck name: the front face of a double-faced card ("Delver of Secrets // Insectile Aberration"). */
// Two-faced and split cards are named by their front face. Scryfall writes "A // B"; some exports write "A / B".
const deckName = (name) => normalizeName(String(name).split(/\s+\/\/?\s+/)[0]);

const NUMBER_WORDS = {
  two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15,
};

/** null = unlimited, a number = that card's own limit, undefined = the normal limit. */
function ownLimit(card) {
  if (/\bBasic\b.*\bLand\b/.test(card.category ?? '')) return null;
  const text = String(card.oracleText ?? '');
  if (/A deck can have any number of cards named/i.test(text)) return null;
  const upTo = text.match(/A deck can have up to (\w+) cards named/i);
  if (upTo) {
    const n = NUMBER_WORDS[upTo[1].toLowerCase()] ?? Number(upTo[1]);
    if (Number.isInteger(n) && n > 0) return n;
  }
  return undefined;
}

function describeDeckCard(card, { section } = {}) {
  const name = deckName(card.name);
  const limit = ownLimit(card);
  return {
    section: SECTION_IDS.has(section) ? section : 'main',
    setCode: card.setCode ?? String(card.setId ?? '').toUpperCase(),
    unlimited: limit === null,
    // A card with its own limit carries it in the key ("#7"); see limitFor().
    limitKey: limit === null ? null : `n:${name}${limit ? `#${limit}` : ''}`,
    matchKey: `n:${name}`,
  };
}

function physicalKeys(card) {
  return [`n:${deckName(card.name)}`];
}

function limitFor(limitKey) {
  const own = String(limitKey).match(/#(\d+)$/);
  return own ? Number(own[1]) : 4;
}

const SECTION_HEADINGS = {
  deck: 'main', main: 'main', maindeck: 'main', mainboard: 'main', 'main deck': 'main',
  sideboard: 'sideboard', side: 'sideboard', sb: 'sideboard', companion: 'sideboard',
  commander: 'commander', commanders: 'commander',
  maybeboard: 'skip', considering: 'skip', about: 'skip', tokens: 'skip',
};

/**
 * Parse common Magic deck-list formats:
 *   Arena:  "Deck" / "Sideboard" headings, lines like "4 Lightning Bolt (M10) 146"
 *   MTGO:   "4 Lightning Bolt", with the sideboard after a blank line (or "SB: 2 Duress")
 * Set code and collector number are optional, since any printing of a card is legal.
 */
const DECK_FINISH_MARKERS = { F: 'foil', E: 'etched' };

function parseDeckList(text) {
  const lines = [];
  const problems = [];
  const rawLines = String(text ?? '').split(/\r?\n/);
  const hasHeadings = rawLines.some((raw) => SECTION_HEADINGS[raw.trim().replace(/:?\s*\d*$/, '').toLowerCase()]);
  let section = 'main';
  let seenCards = false;

  rawLines.forEach((raw, index) => {
    const lineNo = index + 1;
    let line = raw.trim();
    if (!line) {
      // MTGO .txt files separate the sideboard from the main deck with a blank line.
      if (!hasHeadings && seenCards && section === 'main') section = 'sideboard';
      return;
    }
    if (line.startsWith('//') || line.startsWith('#')) return;

    const heading = line.replace(/:?\s*(\(\d+\)|\d+)?$/, '').trim().toLowerCase();
    if (SECTION_HEADINGS[heading] && !/^\d/.test(line)) {
      section = SECTION_HEADINGS[heading];
      return;
    }
    if (section === 'skip') return;

    let lineSection = section;
    const sb = line.match(/^SB:\s*(.+)$/i);
    if (sb) { line = sb[1]; lineSection = 'sideboard'; }

    // "<count> <name> [(<SET>) [<number>]] [*F*]": *F* marks a foil copy, *E* an etched foil (Moxfield, MTGA tools).
    const m = line.match(/^(\d+)x?\s+(.+?)(?:\s+\(([A-Za-z0-9]{2,6})\)(?:\s+([A-Za-z0-9★†-]+))?)?(?:\s+\*([A-Za-z]+)\*)?$/u);
    if (!m) {
      problems.push({ lineNo, text: raw.trim(), message: 'Not recognised. Expected "<count> <name>", optionally followed by "(SET) <number>".' });
      return;
    }
    const count = Number(m[1]);
    if (!count) {
      problems.push({ lineNo, text: raw.trim(), message: 'Count must be at least 1.' });
      return;
    }
    seenCards = true;
    lines.push({
      lineNo, text: raw.trim(), count, name: m[2].trim(),
      setCode: m[3] ? m[3].toUpperCase() : '', number: m[4] ?? '', section: lineSection,
      finish: DECK_FINISH_MARKERS[String(m[5] ?? '').toUpperCase()] ?? null,
    });
  });
  return { lines, problems };
}

/** Find the card a deck-list line refers to: that exact printing if given, else the newest paper printing. */
async function resolveDeckLine(line) {
  // The line must name the card itself (or its front face). Scryfall's exact-name search also
  // matches back faces, e.g. "Lightning Bolt" finds "Emeritus of Conflict // Lightning Bolt".
  const wanted = deckName(line.name);
  const named = (card) => card && (deckName(card.name) === wanted || normalizeName(card.name) === normalizeName(line.name));
  const firstNamed = (result) => result?.data?.find(named) ?? null;

  if (line.setCode && line.number) {
    const card = await cached('card', DAY, `/cards/${encodeURIComponent(line.setCode.toLowerCase())}/${encodeURIComponent(line.number)}`);
    if (named(card) && card.games?.includes('paper')) return detail(card);
  }
  const terms = [`!${quoteTerm(line.name)}`, 'game:paper'];
  const search = (q) => cached('search', DAY, '/cards/search', { q, unique: 'prints', order: 'released' });
  if (line.setCode) {
    const inSet = firstNamed(await search([...terms, `set:${quoteTerm(line.setCode)}`].join(' ')));
    if (inSet) return detail(inSet);
  }
  const any = firstNamed(await search(terms.join(' ')));
  if (any) return detail(any);
  // Last resort: Scryfall's own name matching, then that card's newest paper printing.
  const exact = await cached('named', DAY, '/cards/named', { exact: line.name });
  if (exact?.oracle_id) {
    // Still honour the line's set and collector number when that card has a printing there.
    const prints = (await search(`oracleid:${exact.oracle_id} game:paper`))?.data ?? [];
    const set = line.setCode.toLowerCase();
    const number = String(line.number).toLowerCase();
    const pick = (set && number && prints.find((p) => p.set === set && String(p.collector_number).toLowerCase() === number))
      || (set && prints.find((p) => p.set === set))
      || prints[0];
    if (pick) return detail(pick);
  }
  return null;
}

/** Arena-style export: section headings, then "<count> <name> (<SET>) <number>". */
function formatDeckList(cards) {
  const out = [];
  const headings = { commander: 'Commander', main: 'Deck', sideboard: 'Sideboard' };
  for (const section of SECTIONS) {
    const rows = cards.filter((c) => c.section === section.id);
    if (!rows.length) continue;
    if (out.length) out.push('');
    out.push(headings[section.id]);
    for (const c of rows) out.push(`${c.quantity} ${c.name} (${c.setCode || String(c.setId).toUpperCase()}) ${c.number}`);
  }
  return out.join('\n');
}

// --- Collection lists (importing a storage area) --------------------------------

const FINISH_MARKERS = { f: 'foil', e: 'etched' };

/**
 * Parse a collection export from another app, one card per line:
 *   "2 Elixir (FIN) 256", "1 Clammy Prowler (DSK) 45 *F*" (foil), "... *E*" (etched), or just "1 Elixir".
 * Section headings and comments are ignored.
 */
function parseCollectionList(text) {
  if (looksLikeCsv(text)) return parseManaboxCsv(text);
  const lines = [];
  const problems = [];
  String(text ?? '').split(/\r?\n/).forEach((raw, index) => {
    const lineNo = index + 1;
    const line = raw.trim();
    if (!line || line.startsWith('//') || line.startsWith('#')) return;
    const heading = line.replace(/:?\s*(\(\d+\)|\d+)?$/, '').trim().toLowerCase();
    if (SECTION_HEADINGS[heading] && !/^\d/.test(line)) return;

    const m = line.replace(/^SB:\s*/i, '')
      .match(/^(\d+)x?\s+(.+?)(?:\s+\(([A-Za-z0-9]{2,6})\)(?:\s+([A-Za-z0-9★†-]+))?)?((?:\s+\*[A-Za-z]+\*)*)$/u);
    if (!m) {
      problems.push({ lineNo, text: line, message: 'Not recognised. Expected "<count> <name> (SET) <number>", optionally followed by *F* for foil.' });
      return;
    }
    const count = Number(m[1]);
    if (!count) {
      problems.push({ lineNo, text: line, message: 'Count must be at least 1.' });
      return;
    }
    const markers = [...(m[5] ?? '').matchAll(/\*([A-Za-z]+)\*/g)].map((x) => x[1].toLowerCase());
    const finish = markers.map((x) => FINISH_MARKERS[x]).find(Boolean) ?? null;
    lines.push({
      lineNo, text: line, count, name: m[2].trim(),
      setCode: m[3] ? m[3].toUpperCase() : '', number: m[4] ?? '', finish,
    });
  });
  return { lines, problems };
}

// --- ManaBox CSV ---------------------------------------------------------------------

/** First non-empty line is a CSV header naming the columns we need (ManaBox export). */
function looksLikeCsv(text) {
  const first = (String(text ?? '').split(/\r?\n/).find((l) => l.trim()) ?? '').toLowerCase();
  if (!/[,;\t]/.test(first)) return false;
  const columns = first.split(/[,;\t]/).map((f) => f.trim().replace(/^"|"$/g, ''));
  return columns.includes('scryfall id') || columns.includes('quantity') || columns.includes('set code');
}

const MANABOX_FINISHES = { normal: null, nonfoil: null, '': null, foil: 'foil', etched: 'etched' };

/**
 * Parse a ManaBox collection export. Used columns: Name, Set code, Collector number, Foil, Quantity,
 * Scryfall ID and Language. The rest (condition, prices, misprint, altered, signed, proxy, dates)
 * has no place in this app and is ignored.
 */
function parseManaboxCsv(text) {
  const header = String(text).split(/\r?\n/).find((l) => l.trim()) ?? '';
  const counts = { '\t': header.split('\t').length, ';': header.split(';').length, ',': header.split(',').length };
  const delimiter = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
  const [head, ...rows] = splitCsv(text, delimiter);
  const col = (name) => head.fields.findIndex((f) => f.trim().toLowerCase() === name);
  const c = {
    name: col('name'), set: col('set code'), number: col('collector number'), foil: col('foil'),
    quantity: col('quantity'), id: col('scryfall id'), language: col('language'),
  };
  const problems = [];
  if (c.quantity < 0 || (c.id < 0 && (c.set < 0 || c.number < 0))) {
    problems.push({ lineNo: head.lineNo, message: 'This CSV needs a Quantity column, and either a Scryfall ID column or Set code and Collector number columns.' });
    return { lines: [], problems };
  }

  const lines = [];
  for (const { lineNo, fields } of rows) {
    const get = (i) => (i >= 0 ? String(fields[i] ?? '').trim() : '');
    const name = get(c.name);
    const setCode = get(c.set).toUpperCase();
    const number = get(c.number);
    const text = [name || '?', setCode ? `(${setCode})` : '', number].filter(Boolean).join(' ');
    const count = Number(get(c.quantity));
    if (!Number.isInteger(count) || count < 1) {
      problems.push({ lineNo, text, message: `Quantity “${get(c.quantity)}” is not a whole number of at least 1.` });
      continue;
    }
    const foil = get(c.foil).toLowerCase();
    if (!(foil in MANABOX_FINISHES)) {
      problems.push({ lineNo, text, message: `Unknown foil value “${get(c.foil)}” (expected normal, foil or etched).` });
      continue;
    }
    const language = scryfallLanguage(get(c.language));
    if (language === undefined) {
      problems.push({ lineNo, text, message: `Unknown language “${get(c.language)}”.` });
      continue;
    }
    const scryfallId = get(c.id).toLowerCase();
    if (scryfallId && !UUID.test(scryfallId)) {
      problems.push({ lineNo, text, message: `“${get(c.id)}” is not a Scryfall ID.` });
      continue;
    }
    if (!scryfallId && !(setCode && number)) {
      problems.push({ lineNo, text, message: 'Needs a Scryfall ID, or a set code and collector number.' });
      continue;
    }
    lines.push({ lineNo, text, count, name, setCode, number, finish: MANABOX_FINISHES[foil], language, scryfallId });
  }
  return { lines, problems };
}

// --- Resolving collection lines -----------------------------------------------------

const COLLECTION_BATCH = 75; // Scryfall's limit for /cards/collection

const identKey = (id) => {
  if (id.id) return `i|${id.id}`;
  if (id.collector_number) return `n|${id.set}|${String(id.collector_number).toLowerCase()}`;
  return `${id.set ? `s|${id.set}|` : ''}${deckName(id.name)}`;
};

/** Look identifiers up through /cards/collection, 75 per request. Returns Map(identKey -> card). */
async function lookupCollection(idents) {
  const unique = [...new Map(idents.map((id) => [identKey(id), id])).values()];
  const found = new Map();
  for (let i = 0; i < unique.length; i += COLLECTION_BATCH) {
    const batch = unique.slice(i, i + COLLECTION_BATCH);
    const result = await scryfall('/cards/collection', null, { identifiers: batch });
    for (const card of result?.data ?? []) {
      // Map each returned card back to the identifier(s) it answers.
      for (const id of batch) {
        const key = identKey(id);
        if (found.has(key)) continue;
        const sameSet = !id.set || id.set === card.set;
        const matches = id.id ? card.id === id.id
          : id.collector_number
            ? sameSet && String(card.collector_number).toLowerCase() === String(id.collector_number).toLowerCase()
            : sameSet && (deckName(card.name) === deckName(id.name) || normalizeName(card.name) === normalizeName(id.name));
        if (matches) found.set(key, card);
      }
    }
  }
  return found;
}

const bySetNumber = (line) => (line.setCode && line.number
  ? { set: line.setCode.toLowerCase(), collector_number: line.number } : null);
const byName = (line) => (line.setCode ? { name: line.name, set: line.setCode.toLowerCase() } : { name: line.name });

function languageEntry(print, lang, fallback) {
  const d = detail(print.lang === lang ? print : fallback);
  return {
    id: lang,
    label: languageLabel(lang),
    name: print.lang === lang ? (print.printed_name ?? print.card_faces?.[0]?.printed_name ?? print.name) : null,
    image: d.image,
    imageLarge: d.imageLarge,
    printings: d.printings,
  };
}

/**
 * Find the exact printing of every line, in batches of 75 through Scryfall's collection endpoint:
 * by Scryfall ID when the line has one (ManaBox CSV), else by set + collector number, else by name.
 * Scryfall keeps each language as its own card, so a non-English printing is filed under its English
 * counterpart (when one exists) with the language recorded separately, like cards added by hand.
 * Returns, per line, { card, printingId, language } or { error }.
 */
async function resolveCollectionLines(lines) {
  const first = (line) => (line.scryfallId ? { id: line.scryfallId } : bySetNumber(line) ?? byName(line));
  const found = await lookupCollection(lines.map(first));

  // A Scryfall ID that is unknown (e.g. removed from Scryfall) falls back to set + collector number.
  const retry = lines.filter((l) => l.scryfallId && !found.has(identKey(first(l))) && bySetNumber(l));
  const fallback = retry.length ? await lookupCollection(retry.map(bySetNumber)) : new Map();

  const printOf = (line) => found.get(identKey(first(line)))
    ?? (line.scryfallId && bySetNumber(line) ? fallback.get(identKey(bySetNumber(line))) : undefined);

  // The English counterpart of each non-English printing (set + number without a language gives English).
  const needEnglish = lines.map(printOf).filter((p) => p && p.lang !== 'en')
    .map((p) => ({ set: p.set, collector_number: p.collector_number }));
  const english = needEnglish.length ? await lookupCollection(needEnglish) : new Map();

  return lines.map((line) => {
    const print = printOf(line);
    if (!print) {
      return { error: line.scryfallId
        ? `No card with Scryfall ID ${line.scryfallId}${bySetNumber(line) ? `, or set “${line.setCode}” number ${line.number}` : ''}.`
        : line.setCode && line.number
          ? `No card found for set “${line.setCode}” number ${line.number}.`
          : `No card named “${line.name}”${line.setCode ? ` in set “${line.setCode}”` : ''} found.` };
    }
    // Names are checked for typed lists; a Scryfall ID already names the exact card.
    const matchedById = line.scryfallId && print.id === line.scryfallId;
    const sameName = deckName(print.name) === deckName(line.name) || normalizeName(print.name) === normalizeName(line.name);
    if (!matchedById && line.name && !sameName) {
      return { error: `${line.setCode} ${line.number} is “${print.name}”, not “${line.name}”.` };
    }

    const en = print.lang === 'en' ? print : english.get(identKey({ set: print.set, collector_number: print.collector_number }));
    const canonical = en?.lang === 'en' ? en : print; // e.g. Japanese-only cards stay as they are
    if (!canonical.games?.includes('paper')) {
      return { error: `“${canonical.name}” (${canonical.set.toUpperCase()}) only exists digitally.` };
    }

    const language = line.language ?? print.lang;
    const own = languageEntry(canonical, canonical.lang, canonical);
    const chosen = language === canonical.lang ? own : languageEntry(print, language, canonical);
    const finishes = chosen.printings.map((p) => p.id);
    let printingId;
    if (line.finish) {
      printingId = `f:${line.finish}`;
      if (!finishes.includes(printingId)) {
        return { error: `“${canonical.name}” (${canonical.set.toUpperCase()}) was not printed in ${FINISH_LABELS[line.finish].toLowerCase()}${language !== 'en' ? ` in ${languageLabel(language)}` : ''}.` };
      }
    } else {
      // No marker means non-foil, unless the card only exists in another finish (e.g. foil-only promos).
      printingId = finishes.includes('f:nonfoil') ? 'f:nonfoil' : finishes[0];
    }
    const card = {
      ...detail(canonical),
      languages: chosen === own ? [own] : [own, chosen],
      defaultLanguage: canonical.lang,
    };
    return { card, printingId, language };
  });
}

/**
 * Resolve a whole deck list with batched lookups (75 lines per Scryfall request), falling back to
 * one-by-one searches only for lines the batch could not settle (e.g. a name whose default
 * printing is digital-only). Returns CardDetail or null per line.
 */
async function resolveDeckLines(lines) {
  const batched = await resolveCollectionLines(lines.map((l) => ({ ...l, finish: null })));
  const out = [];
  for (const [i, line] of lines.entries()) {
    if (batched[i]?.card) {
      out.push(batched[i].card);
      continue;
    }
    try {
      out.push(await resolveDeckLine(line));
    } catch (err) {
      if (err?.status >= 500) throw err; // rate limited or unavailable: report that, not "not found"
      out.push(null);
    }
  }
  return out;
}

// --- Formats --------------------------------------------------------------------

// Scryfall's legality formats (https://scryfall.com/docs/syntax). Deck rules per format:
// deckSize + deckSizeRule ('min' / 'exact'; null = not checked), maxCopies (1 = singleton),
// sideboardMax, and commander ('creature' = a legendary creature or a card that says it can be your commander,
// 'brawl' = also a legendary planeswalker, 'oathbreaker' = a planeswalker plus a signature instant/sorcery).
const CONSTRUCTED = { deckSize: 60, deckSizeRule: 'min', maxCopies: 4, sideboardMax: 15 };
const COMMANDER = { deckSize: 100, deckSizeRule: 'exact', maxCopies: 1, commander: 'creature' };
const FORMATS = [
  { id: 'standard', label: 'Standard', ...CONSTRUCTED },
  { id: 'pioneer', label: 'Pioneer', ...CONSTRUCTED },
  { id: 'modern', label: 'Modern', ...CONSTRUCTED },
  { id: 'legacy', label: 'Legacy', ...CONSTRUCTED },
  { id: 'vintage', label: 'Vintage', ...CONSTRUCTED },
  { id: 'pauper', label: 'Pauper', ...CONSTRUCTED },
  { id: 'commander', label: 'Commander', ...COMMANDER },
  { id: 'oathbreaker', label: 'Oathbreaker', ...COMMANDER, deckSize: 60, commander: 'oathbreaker' },
  { id: 'paupercommander', label: 'Pauper Commander', ...COMMANDER },
  { id: 'duel', label: 'Duel Commander', ...COMMANDER },
  { id: 'predh', label: 'PreDH', ...COMMANDER },
  { id: 'tlr', label: 'Tiny Leaders: Reborn', ...COMMANDER, deckSize: null },
  { id: 'premodern', label: 'Premodern', ...CONSTRUCTED },
  { id: 'oldschool', label: 'Old School 93/94', ...CONSTRUCTED },
  { id: 'penny', label: 'Penny Dreadful', ...CONSTRUCTED },
  { id: 'future', label: 'Future Standard', ...CONSTRUCTED },
  { id: 'brawl', label: 'Brawl', ...COMMANDER, commander: 'brawl' },
  { id: 'standardbrawl', label: 'Standard Brawl', ...COMMANDER, deckSize: 60, commander: 'brawl' },
  { id: 'competitivebrawl', label: 'Competitive Brawl', ...COMMANDER, deckSize: null, commander: 'brawl' },
  { id: 'historic', label: 'Historic (Arena)', ...CONSTRUCTED },
  { id: 'timeless', label: 'Timeless (Arena)', ...CONSTRUCTED },
  { id: 'alchemy', label: 'Alchemy (Arena)', ...CONSTRUCTED },
  { id: 'gladiator', label: 'Gladiator (Arena)', deckSize: 100, deckSizeRule: 'exact', maxCopies: 1 },
];

/** What deck checks need to know about a card: legality per format, colour identity, commander eligibility. */
function deckFactsOf(card) {
  const front = card.card_faces?.[0];
  const typeLine = String(front?.type_line ?? card.type_line ?? '');
  const oracle = card.oracle_text ?? card.card_faces?.map((f) => f.oracle_text ?? '').join('\n') ?? '';
  const legendary = /\bLegendary\b/.test(typeLine);
  return {
    legal: { ...(card.legalities ?? {}) },
    colorIdentity: card.color_identity ?? [],
    commander: (legendary && /\bCreature\b/.test(typeLine)) || /can be your commander/i.test(oracle),
    planeswalker: /\bPlaneswalker\b/.test(typeLine),
    legendary,
    signatureSpell: /\b(Instant|Sorcery)\b/.test(typeLine),
  };
}

/** Deck facts of several cards at once (batched through /cards/collection). Returns Map(cardId -> facts). */
async function deckFacts(cardIds) {
  const found = await lookupCollection(cardIds.filter((id) => UUID.test(id)).map((id) => ({ id })));
  return new Map([...found.values()].map((card) => [card.id, deckFactsOf(card)]));
}

const COLOUR_ORDER = ['W', 'U', 'B', 'R', 'G'];
const identityText = (set) => (set.size ? COLOUR_ORDER.filter((c) => set.has(c)).join('') : 'colourless');

/** Could this card lead a deck in `format` (when the format needs a commander)? */
function canLead(format, facts) {
  if (!format?.commander || !facts) return false;
  if (format.commander === 'oathbreaker') return Boolean(facts.planeswalker);
  return Boolean(facts.commander || (format.commander === 'brawl' && facts.legendary && facts.planeswalker));
}

/** Does the deck still need its commander (or Oathbreaker)? `lines` as for formatChecks. */
function needsCommander(format, lines) {
  if (!format?.commander) return false;
  const commanders = lines.filter((l) => l.section === 'commander');
  return format.commander === 'oathbreaker' ? !commanders.some((l) => l.facts?.planeswalker) : !commanders.length;
}

/**
 * Magic-only format checks: sideboard size, and for commander formats the commander(s) and colour identity.
 * `lines`: [{ id, name, section, quantity, facts }]. Returns [{ message, lineIds }].
 */
function formatChecks(format, lines) {
  const problems = [];
  const count = (rows) => rows.reduce((sum, l) => sum + l.quantity, 0);
  if (format.sideboardMax) {
    const side = count(lines.filter((l) => l.section === 'sideboard'));
    if (side > format.sideboardMax) {
      problems.push({ message: `The sideboard has ${side} cards; ${format.label} allows at most ${format.sideboardMax}.` });
    }
  }
  if (!format.commander) return problems;

  const commanders = lines.filter((l) => l.section === 'commander');
  if (format.commander === 'oathbreaker') {
    const walkers = commanders.filter((l) => l.facts?.planeswalker);
    const spells = commanders.filter((l) => l.facts?.signatureSpell);
    if (count(walkers) !== 1) problems.push({ message: 'Oathbreaker needs exactly one planeswalker in the Commander section as your Oathbreaker.', lineIds: walkers.map((l) => l.id) });
    if (count(spells) !== 1) problems.push({ message: 'Oathbreaker needs exactly one instant or sorcery in the Commander section as your signature spell.', lineIds: spells.map((l) => l.id) });
  } else {
    const n = count(commanders);
    if (n === 0) problems.push({ message: `Choose a commander: ${format.label} needs one in the Commander section.` });
    if (n > 2) problems.push({ message: `There are ${n} cards in the Commander section; a deck has one commander, or two with Partner.`, lineIds: commanders.map((l) => l.id) });
    const ok = (f) => f.commander || (format.commander === 'brawl' && f.legendary && f.planeswalker);
    const bad = commanders.filter((l) => l.facts && !ok(l.facts));
    if (bad.length) {
      problems.push({
        message: `${bad.map((l) => l.name).join(', ')} can't be your commander (it must be a legendary creature${format.commander === 'brawl' ? ' or planeswalker' : ''}).`,
        lineIds: bad.map((l) => l.id),
        lineMessage: "Can't be your commander",
      });
    }
  }

  // Every other card must fit in the commander's (or oathbreaker's) colour identity.
  const leaders = format.commander === 'oathbreaker' ? commanders.filter((l) => l.facts?.planeswalker) : commanders;
  if (!leaders.length || leaders.some((l) => !l.facts)) return problems;
  const identity = new Set(leaders.flatMap((l) => l.facts.colorIdentity));
  const outside = lines.filter((l) => !leaders.includes(l) && l.section !== 'sideboard' && l.facts
    && l.facts.colorIdentity.some((c) => !identity.has(c)));
  if (outside.length) {
    problems.push({
      message: `Outside the commander's colour identity (${identityText(identity)}): ${outside.map((l) => l.name).join(', ')}.`,
      lineIds: outside.map((l) => l.id),
      lineMessage: `Outside the commander's colour identity (${identityText(identity)})`,
    });
  }
  return problems;
}

export default {
  id: 'mtg',
  name: 'Magic: The Gathering',
  source: { name: 'Scryfall', url: 'https://scryfall.com' },
  imageHosts: ['https://cards.scryfall.io', 'https://svgs.scryfall.io'],
  searchPlaceholder: 'e.g. Lightning Bolt, or t:goblin c:r',
  listSets,
  searchCards,
  getCard,
  getCards,
  languageLabel,
  groupings: { type: TYPE_GROUPS, colour: COLOUR_GROUPS },
  describeGroups,
  priceSources: PRICE_SOURCES,
  describePrices,
  collection: {
    help: 'A ManaBox CSV export, or a text list with one card per line: <count> <name> (SET) <number>, with *F* after foils and *E* after etched foils. The set and number (or ManaBox\'s Scryfall ID) pick the exact printing.',
    example: '2 Elixir (FIN) 256\n1 Candlegrove Witch (MID) 8\n1 Clammy Prowler (DSK) 45 *F*',
    parseList: parseCollectionList,
    resolveLines: resolveCollectionLines,
  },
  deck: {
    maxCopies: 4,
    limitFor,
    limitNote: 'Basic lands are unlimited.',
    deckSize: 60,
    deckSizeRule: 'min',
    countedSections: ['commander', 'main'],
    sectionsFromList: true,
    // A deck list line is a card name: copies of different printings are one line, shown as the newest printing.
    mergeByName: true,
    sections: SECTIONS,
    matchHelp: 'Any printing of a card counts: cards only need the same name.',
    pasteHelp: 'Arena or MTGO format: optional headings such as Deck and Sideboard, then one card per line, e.g. 4 Lightning Bolt (M10) 146 or just 4 Lightning Bolt.',
    pasteExample: 'Deck\n4 Lightning Bolt (M10) 146\n20 Mountain\n\nSideboard\n2 Pyroblast',
    describeCard: describeDeckCard,
    physicalKeys,
    parseList: parseDeckList,
    resolveLine: resolveDeckLine,
    resolveLines: resolveDeckLines,
    formatList: formatDeckList,
    formats: FORMATS,
    deckFacts,
    formatChecks,
    typeSections: TYPE_SECTIONS,
    cheapestByName, // deck value: lines match any printing, so a printing without a price uses the cheapest one
    commanderSection: 'commander',
    canLead,
    needsCommander,
  },
};
