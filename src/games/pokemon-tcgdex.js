import config from '../config.js';
import { TtlCache, fetchJson } from './cache.js';
import { normalizeName } from './names.js';

/**
 * Pokémon TCG provider backed by TCGdex (https://tcgdex.dev).
 * Translates TCGdex responses into the generic shapes described in ./index.js.
 */

const HOUR = 3600_000;
// Both providers ask clients to cache what they download; Scryfall asks for at least 24 hours.
const DAY = 24 * HOUR;
const cache = new TtlCache();
const base = () => `${config.tcgdexBaseUrl}/${encodeURIComponent(config.tcgdexLanguage)}`;

const imageUrl = (assetBase, quality) => (assetBase ? `${assetBase}/${quality}.webp` : null);
const logoUrl = (assetBase) => (assetBase ? `${assetBase}.webp` : null);

// --- Sets -------------------------------------------------------------------

function mapSet(set, group) {
  return {
    id: set.id,
    name: set.name,
    group: group ?? null,
    logo: logoUrl(set.logo),
    symbol: logoUrl(set.symbol),
    cardCount: set.cardCount?.total ?? set.cardCount?.official ?? null,
  };
}

async function loadSets() {
  // Group sets by series (newest series first, newest set first) for a friendlier picker.
  const seriesList = await fetchJson(`${base()}/series`) ?? [];
  const details = await Promise.all(
    seriesList.map((s) => fetchJson(`${base()}/series/${encodeURIComponent(s.id)}`).catch(() => null)),
  );
  const series = details
    .filter(Boolean)
    .sort((a, b) => String(b.releaseDate ?? '').localeCompare(String(a.releaseDate ?? '')));

  const result = [];
  const seen = new Set();
  for (const s of series) {
    for (const set of [...(s.sets ?? [])].reverse()) {
      if (seen.has(set.id)) continue;
      seen.add(set.id);
      result.push(mapSet(set, s.name));
    }
  }

  // Anything not reachable through a series still gets listed.
  const allSets = await fetchJson(`${base()}/sets`) ?? [];
  for (const set of allSets) {
    if (!seen.has(set.id)) result.push(mapSet(set, 'Other'));
  }
  return result;
}

function listSets() {
  return cache.get('sets', DAY, loadSets);
}

/** Full set record (includes the official abbreviation such as "SCR", and the card list). */
function getSetDetail(setId, language = config.tcgdexLanguage) {
  const url = `${config.tcgdexBaseUrl}/${encodeURIComponent(language)}/sets/${encodeURIComponent(setId)}`;
  return cache.get(`set:${url}`, DAY, () => fetchJson(url));
}

/** Look a set up by its official abbreviation, as used in deck lists ("SCR", "MEG", ...). */
async function findSetByCode(code) {
  const params = new URLSearchParams({ 'abbreviation.official': `eq:${code}` });
  const url = `${base()}/sets?${params}`;
  const sets = await cache.get(`setcode:${url}`, DAY, () => fetchJson(url)) ?? [];
  return sets[0] ?? null;
}

/** Card ids are "<setId>-<number>"; set ids may contain dashes, so use the longest match. */
function findSetForCardId(sets, cardId) {
  let best = null;
  for (const set of sets) {
    if (cardId.startsWith(`${set.id}-`) && (!best || set.id.length > best.id.length)) best = set;
  }
  return best;
}

// --- Search -----------------------------------------------------------------

async function searchCards({ query = '', setId = '', page = 1, pageSize = 40 }) {
  const params = new URLSearchParams();
  if (query) params.set('name', `like:${query}`);
  if (setId) params.set('set.id', `eq:${setId}`);
  params.set('pagination:page', String(page));
  // Ask for one extra card so we know whether another page exists.
  params.set('pagination:itemsPerPage', String(pageSize + 1));
  if (!setId) params.set('sort:field', 'name');

  const url = `${base()}/cards?${params}`;
  const rows = await cache.get(`search:${url}`, DAY, () => fetchJson(url)) ?? [];

  const sets = await listSets().catch(() => []);
  const setById = new Map(sets.map((s) => [s.id, s]));

  const cards = rows.slice(0, pageSize).map((card) => {
    const set = (setId && setById.get(setId)) || findSetForCardId(sets, card.id);
    return {
      id: card.id,
      name: card.name,
      number: card.localId ?? '',
      setId: set?.id ?? '',
      setName: set?.name ?? '',
      image: imageUrl(card.image, 'low'),
    };
  });

  return { cards, hasMore: rows.length > pageSize };
}

// --- Card detail & printings ------------------------------------------------

const VARIANT_LABELS = {
  normal: 'Normal',
  reverse: 'Reverse Holo',
  holo: 'Holo',
  firstEdition: '1st Edition',
  wPromo: 'W Promo',
};

function titleCase(value) {
  return String(value)
    .split(/[-_\s]+/)
    .filter(Boolean)
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

function describeDetailedVariant(v) {
  const parts = [VARIANT_LABELS[v.type] ?? titleCase(v.type ?? 'Unknown')];
  if (v.subtype) parts.push(titleCase(v.subtype));
  if (v.foil) parts.push(`${titleCase(v.foil)} Foil`);
  const stamps = Array.isArray(v.stamp) ? v.stamp : v.stamp ? [v.stamp] : [];
  for (const stamp of stamps) parts.push(`${titleCase(stamp)} Stamp`);
  if (v.size && v.size !== 'standard') parts.push(titleCase(v.size));
  return parts.join(' · ');
}

/**
 * The printings a card exists in. Uses TCGdex's detailed variants when available
 * (they distinguish stamps, foils, shadowless, ...), otherwise the simple variant flags.
 */
function printingsFor(card) {
  const printings = [];
  const seen = new Set();
  const push = (id, label) => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    printings.push({ id, label });
  };

  if (Array.isArray(card.variants_detailed) && card.variants_detailed.length) {
    for (const v of card.variants_detailed) {
      push(v.variantId ? `v:${v.variantId}` : `t:${v.type}`, describeDetailedVariant(v));
    }
  } else if (card.variants) {
    for (const [key, enabled] of Object.entries(card.variants)) {
      if (enabled) push(`t:${key}`, VARIANT_LABELS[key] ?? titleCase(key));
    }
  }
  if (!printings.length) push('t:normal', 'Normal');
  return printings;
}

// --- Prices ---------------------------------------------------------------------

// TCGdex passes on daily prices from TCGplayer (USD, per variant) and Cardmarket (EUR; its "-holo" fields are the
// reverse holo price). Variants with their own prices (variants_detailed[].pricing) use those.
const PRICE_SOURCES = [
  { id: 'tcgplayer', label: 'TCGplayer', currency: 'USD', detail: 'market price' },
  { id: 'cardmarket', label: 'Cardmarket', currency: 'EUR', detail: 'trend price' },
];
const TCGPLAYER_KEYS = {
  firstEdition: ['1st-edition-holofoil', '1st-edition-normal', '1st-edition'],
  reverse: ['reverse-holofoil'],
  holo: ['holofoil', 'unlimited-holofoil'],
  normal: ['normal', 'unlimited-normal', 'unlimited'],
};
const money = (value) => (Number.isFinite(value) && value > 0 ? Math.round(value * 100) / 100 : null);

function tcgplayerAmount(tp, type, firstEdition) {
  if (!tp) return null;
  const keys = firstEdition ? TCGPLAYER_KEYS.firstEdition : TCGPLAYER_KEYS[type] ?? TCGPLAYER_KEYS.normal;
  for (const key of keys) {
    const value = money(tp[key]?.marketPrice ?? tp[key]?.midPrice);
    if (value) return value;
  }
  // A card sold in only one form (e.g. an old holo rare listed under another name): use that, except for
  // reverse holos, which are always listed separately.
  const forms = Object.entries(tp).filter(([, v]) => v && typeof v === 'object');
  return type !== 'reverse' && forms.length === 1 ? money(forms[0][1].marketPrice ?? forms[0][1].midPrice) : null;
}

function cardmarketAmount(cm, type) {
  if (!cm) return null;
  return type === 'reverse' ? money(cm['trend-holo'] ?? cm['avg30-holo']) : money(cm.trend ?? cm.avg30 ?? cm.avg);
}

/** { [sourceId]: { currency, updated, amounts: { [printingId]: number } } } for one raw TCGdex card. */
function pricesFor(card) {
  const variants = new Map((card.variants_detailed ?? []).map((v) => [v.variantId ? `v:${v.variantId}` : `t:${v.type}`, v]));
  const out = Object.fromEntries(PRICE_SOURCES.map((s) => [s.id, {
    currency: s.currency, updated: card.pricing?.[s.id]?.updated ?? null, amounts: {},
  }]));
  for (const printing of printingsFor(card)) {
    const variant = variants.get(printing.id);
    const type = variant?.type ?? printing.id.slice(2);
    const firstEdition = variant ? (variant.stamp ?? []).includes('1st-edition') : type === 'firstEdition';
    const pricing = variant?.pricing ?? card.pricing; // a variant with its own pricing never borrows the card's
    const tp = tcgplayerAmount(pricing?.tcgplayer, type, firstEdition);
    const cm = cardmarketAmount(pricing?.cardmarket, type);
    if (tp) out.tcgplayer.amounts[printing.id] = tp;
    if (cm) out.cardmarket.amounts[printing.id] = cm;
    for (const s of PRICE_SOURCES) out[s.id].updated ??= pricing?.[s.id]?.updated ?? null;
  }
  return out;
}

/** Current prices of several stored cards. Returns Map(cardId -> prices). */
async function describePrices(cardIds) {
  const found = new Map();
  await Promise.all(cardIds.map(async (id) => {
    const url = `${base()}/cards/${encodeURIComponent(id)}`;
    const card = await cache.get(`card:${url}`, DAY, () => fetchJson(url)).catch(() => null);
    if (card) found.set(id, pricesFor(card));
  }));
  return found;
}

// --- Languages -----------------------------------------------------------------

// Every language TCGdex has data for, in the order they are offered.
const LANGUAGES = [
  ['en', 'English'], ['fr', 'French'], ['de', 'German'], ['it', 'Italian'], ['es', 'Spanish'],
  ['es-mx', 'Spanish (Latin America)'], ['pt', 'Portuguese'], ['pt-br', 'Portuguese (Brazil)'], ['nl', 'Dutch'],
  ['pl', 'Polish'], ['ru', 'Russian'], ['ja', 'Japanese'], ['ko', 'Korean'], ['zh-tw', 'Chinese (Traditional)'],
  ['zh-cn', 'Chinese (Simplified)'], ['id', 'Indonesian'], ['th', 'Thai'],
];
const LANGUAGE_LABELS = new Map(LANGUAGES);

function languageLabel(code) {
  return LANGUAGE_LABELS.get(code) ?? String(code ?? '').toUpperCase();
}

/**
 * The languages a card was printed in, according to TCGdex: a language counts when that
 * language's copy of the set lists the card. Each comes with its local name and image.
 */
async function languagesFor(setId, cardId) {
  const found = await Promise.all(LANGUAGES.map(async ([code, label]) => {
    const set = await getSetDetail(setId, code).catch(() => null);
    const local = set?.cards?.find((c) => c.id === cardId);
    if (!local) return null;
    return {
      id: code,
      label,
      name: local.name ?? null,
      image: imageUrl(local.image, 'low'),
      imageLarge: imageUrl(local.image, 'high'),
    };
  }));
  return found.filter(Boolean);
}

async function getCard(cardId) {
  const url = `${base()}/cards/${encodeURIComponent(cardId)}`;
  const card = await cache.get(`card:${url}`, DAY, () => fetchJson(url));
  if (!card) return null;

  const set = card.set
    ? mapSet(card.set)
    : findSetForCardId(await listSets().catch(() => []), card.id);
  const setDetail = set?.id ? await getSetDetail(set.id).catch(() => null) : null;
  let languages = set?.id ? await languagesFor(set.id, card.id) : [];
  // If TCGdex's set lists could not be read, at least offer the language the card was loaded in.
  if (!languages.some((l) => l.id === config.tcgdexLanguage)) {
    languages = [{ id: config.tcgdexLanguage, label: languageLabel(config.tcgdexLanguage), name: card.name,
      image: imageUrl(card.image, 'low'), imageLarge: imageUrl(card.image, 'high') }, ...languages];
    languages.sort((a, b) => LANGUAGES.findIndex(([c]) => c === a.id) - LANGUAGES.findIndex(([c]) => c === b.id));
  }
  return {
    id: card.id,
    name: card.name,
    number: card.localId ?? '',
    setId: set?.id ?? '',
    setName: set?.name ?? '',
    image: imageUrl(card.image, 'low'),
    imageLarge: imageUrl(card.image, 'high'),
    rarity: card.rarity ?? null,
    category: card.category ?? null,
    energyType: card.energyType ?? null,
    hasEffect: Boolean(card.effect),
    setCode: setDetail?.abbreviation?.official ?? '',
    printings: printingsFor(card),
    ...groupsFor(card),
    prices: pricesFor(card),
    languages,
    defaultLanguage: languages.some((l) => l.id === 'en') ? 'en' : languages[0]?.id ?? config.tcgdexLanguage,
  };
}

// --- Deck lists ---------------------------------------------------------------

const SECTIONS = [
  { id: 'pokemon', label: 'Pokémon' },
  { id: 'trainer', label: 'Trainer' },
  { id: 'energy', label: 'Energy' },
];

function sectionFor(card) {
  const category = String(card.category ?? '').toLowerCase();
  if (category === 'trainer') return 'trainer';
  if (category === 'energy') return 'energy';
  return 'pokemon';
}

/**
 * How a card behaves in a deck:
 * - at most 4 copies of any one card name, except Basic Energy (unlimited);
 * - a Pokémon line is satisfied by a card with the same name from the same set (any number);
 *   a Trainer or Energy line by any card with the same name, from any set.
 */
const BASIC_ENERGY_NAME = /^(basic )?(grass|fire|water|lightning|psychic|fighting|darkness|metal|fairy|dragon|colorless) energy$/;

/** Name used for deck comparisons: "Basic Psychic Energy" and "Psychic Energy" are the same card. */
function deckName(name) {
  return normalizeName(name).replace(/^basic (.+ energy)$/, '$1');
}

function isBasicEnergy(card) {
  if (sectionFor(card) !== 'energy') return false;
  if (BASIC_ENERGY_NAME.test(normalizeName(card.name))) return true;
  // TCGdex marks a few special energies as "Normal"; real basic energy has no card text.
  return String(card.energyType ?? '').toLowerCase() === 'normal' && !card.hasEffect;
}

function describeDeckCard(card) {
  const section = sectionFor(card);
  const name = deckName(card.name);
  const unlimited = isBasicEnergy(card);
  return {
    section,
    setCode: card.setCode ?? '',
    unlimited,
    limitKey: unlimited ? null : `n:${name}`,
    matchKey: section === 'pokemon' ? `n:${name}|s:${card.setId}` : `n:${name}`,
  };
}

/** Keys a physical card can satisfy (see describeDeckCard). */
function physicalKeys(card) {
  const name = deckName(card.name);
  return [`n:${name}|s:${card.setId}`, `n:${name}`];
}

// Groups offered on the storage page.
const TYPE_GROUPS = ['Pokémon', 'Supporter', 'Item', 'Pokémon Tool', 'Stadium', 'Trainer', 'Energy'];
const COLOUR_GROUPS = ['Grass', 'Fire', 'Water', 'Lightning', 'Psychic', 'Fighting', 'Darkness', 'Metal', 'Fairy',
  'Dragon', 'Colourless', 'Multi-Type', 'Not typed'];
const TRAINER_TYPES = { supporter: 'Supporter', item: 'Item', tool: 'Pokémon Tool', 'pokémon tool': 'Pokémon Tool',
  stadium: 'Stadium' };
const TYPE_NAME = (type) => {
  const name = String(type).toLowerCase() === 'colorless' ? 'Colourless' : String(type);
  return COLOUR_GROUPS.find((g) => g.toLowerCase() === name.toLowerCase()) ?? 'Not typed';
};

/** Card type and colour (energy type) group of a raw TCGdex card. Trainers and special energy are "Not typed". */
function groupsFor(card) {
  const section = sectionFor(card);
  let typeGroup = 'Pokémon';
  let colourGroup = 'Not typed';
  if (section === 'trainer') {
    typeGroup = TRAINER_TYPES[String(card.trainerType ?? '').toLowerCase()] ?? 'Trainer';
  } else if (section === 'energy') {
    typeGroup = 'Energy';
    const basic = normalizeName(card.name).match(BASIC_ENERGY_NAME);
    if (basic) colourGroup = TYPE_NAME(basic[2]);
  } else {
    const types = card.types ?? [];
    colourGroup = types.length > 1 ? 'Multi-Type' : types.length ? TYPE_NAME(types[0]) : 'Not typed';
  }
  return { typeGroup, colourGroup };
}

/** Groups of several stored cards (for cards saved before groups existed). Returns Map(cardId -> groups). */
async function describeGroups(cardIds) {
  const found = new Map();
  await Promise.all(cardIds.map(async (id) => {
    const url = `${base()}/cards/${encodeURIComponent(id)}`;
    const card = await cache.get(`card:${url}`, DAY, () => fetchJson(url)).catch(() => null);
    if (card) found.set(id, groupsFor(card));
  }));
  return found;
}

// --- Formats ----------------------------------------------------------------------

const FORMATS = [
  { id: 'standard', label: 'Standard', deckSize: 60, deckSizeRule: 'exact', maxCopies: 4 },
  { id: 'expanded', label: 'Expanded', deckSize: 60, deckSizeRule: 'exact', maxCopies: 4 },
];

/** Is there a printing named exactly `name` that TCGdex marks legal in `format`? (For older Trainer/Energy prints.) */
async function hasLegalReprint(name, format) {
  const url = `${base()}/cards?name=${encodeURIComponent(`eq:${name}`)}&legal.${format}=true`;
  const list = await cache.get(`legal:${url}`, DAY, () => fetchJson(url));
  return Array.isArray(list) && list.length > 0;
}

/**
 * Legality of several cards (Map(cardId -> { legal: { standard, expanded } })), using TCGdex's per-printing
 * flags. Basic Energy is always legal. An older Trainer or Energy print counts as legal when a print with the
 * same name is (reprints with the same name and text may be played). Pokémon use their own printing's flags.
 */
async function deckFacts(cardIds) {
  const found = new Map();
  await Promise.all(cardIds.map(async (id) => {
    const url = `${base()}/cards/${encodeURIComponent(id)}`;
    const card = await cache.get(`card:${url}`, DAY, () => fetchJson(url));
    if (!card) return;
    const legal = {};
    for (const { id: format } of FORMATS) {
      const flag = card.legal?.[format];
      if (flag === true || isBasicEnergy({ ...card, hasEffect: Boolean(card.effect) })) legal[format] = 'legal';
      else if (flag === false && sectionFor(card) !== 'pokemon') {
        legal[format] = await hasLegalReprint(card.name, format) ? 'legal' : 'not_legal';
      } else if (flag === false) legal[format] = 'not_legal';
    }
    found.set(id, { legal });
  }));
  return found;
}

/** Pokémon-only checks: at most one ACE SPEC card and one Radiant Pokémon in a deck. */
function formatChecks(_format, lines) {
  const problems = [];
  const limitOne = (rows, what) => {
    const n = rows.reduce((sum, l) => sum + l.quantity, 0);
    if (n > 1) problems.push({ message: `A deck can have only 1 ${what}; this one has ${n}.`, lineIds: rows.map((l) => l.id), lineMessage: `Only 1 ${what} allowed` });
  };
  limitOne(lines.filter((l) => /ace spec/i.test(l.rarity ?? '')), 'ACE SPEC card');
  limitOne(lines.filter((l) => /^radiant /i.test(l.name)), 'Radiant Pokémon');
  return problems;
}

const SECTION_HEADINGS = {
  'pokémon': 'pokemon', pokemon: 'pokemon', trainer: 'trainer', trainers: 'trainer', energy: 'energy',
};

/**
 * Parse the standard deck-list export format:
 *   Pokémon: 20
 *   4 Slowpoke SCR 57
 *   ...
 * Returns { lines: [{ lineNo, text, count, name, setCode, number, section }], problems }.
 */
function parseDeckList(text) {
  const lines = [];
  const problems = [];
  let section = null;
  String(text ?? '').split(/\r?\n/).forEach((raw, index) => {
    const lineNo = index + 1;
    const line = raw.trim();
    if (!line || /^total cards\b/i.test(line)) return;

    const heading = line.match(/^([A-Za-zÀ-ÿ ]+?)\s*:\s*\d*\s*$/);
    if (heading) {
      const key = heading[1].trim().toLowerCase();
      if (SECTION_HEADINGS[key]) { section = SECTION_HEADINGS[key]; return; }
    }

    // "<count> <name> <SET> <number>", where the number may have a letter prefix (e.g. TG05).
    const m = line.match(/^(\d+)x?\s+(.+?)\s+([A-Za-z0-9-]{2,8})\s+([A-Za-z]{0,4}\d+[a-z]?)$/u);
    if (!m) {
      problems.push({ lineNo, text: line, message: 'Not recognised. Expected "<count> <name> <set code> <number>".' });
      return;
    }
    const count = Number(m[1]);
    if (!count) {
      problems.push({ lineNo, text: line, message: 'Count must be at least 1.' });
      return;
    }
    lines.push({ lineNo, text: line, count, name: m[2].trim(), setCode: m[3].toUpperCase(), number: m[4], section });
  });
  return { lines, problems };
}

const sameNumber = (a, b) => {
  const strip = (v) => String(v).replace(/^0+(?=\w)/, '').toLowerCase();
  return strip(a) === strip(b);
};

/** Find the card a deck-list line refers to. Returns CardDetail or null. */
async function resolveDeckLine(line) {
  const set = await findSetByCode(line.setCode);
  if (set) {
    const detail = await getSetDetail(set.id);
    const brief = (detail?.cards ?? []).find((c) => sameNumber(c.localId, line.number));
    if (brief) return getCard(brief.id);
  }
  // Trainer / Energy lines only need the name to match, so fall back to a name search.
  if (line.section === 'trainer' || line.section === 'energy') {
    const params = new URLSearchParams({ name: `eq:${line.name}`, 'pagination:itemsPerPage': '1' });
    const url = `${base()}/cards?${params}`;
    const rows = await cache.get(`search:${url}`, DAY, () => fetchJson(url)) ?? [];
    if (rows[0]) return getCard(rows[0].id);
  }
  return null;
}

/** Format deck lines (grouped by section) back into the standard text format. */
function formatDeckList(cards) {
  const out = [];
  for (const section of SECTIONS) {
    const rows = cards.filter((c) => c.section === section.id);
    if (!rows.length) continue;
    const total = rows.reduce((sum, c) => sum + c.quantity, 0);
    if (out.length) out.push('');
    out.push(`${section.label}: ${total}`);
    for (const c of rows) {
      const number = /^\d+$/.test(c.number) ? String(Number(c.number)) : c.number;
      out.push(`${c.quantity} ${c.name} ${c.setCode || c.setId} ${number}`);
    }
  }
  return out.join('\n');
}

// --- Collection lists (importing a storage area) --------------------------------

/**
 * Collection lists use the deck-list line format ("4 Slowpoke SCR 57"); headings are ignored.
 * Each line must name an exact card by set code and number. The first printing (usually Normal)
 * is used, as the format has no way to say which variant a copy is.
 */
function parseCollectionList(text) {
  const { lines, problems } = parseDeckList(text);
  for (const p of problems) {
    if (p.message.startsWith('Not recognised')) p.message = 'Not recognised. Expected "<count> <name> <set code> <number>".';
  }
  return { lines, problems };
}

async function resolveCollectionLines(lines) {
  const byKey = new Map();
  const resolveOne = async (line) => {
    const set = await findSetByCode(line.setCode);
    if (!set) return { error: `No set with the code “${line.setCode}”.` };
    const setDetail = await getSetDetail(set.id);
    const brief = (setDetail?.cards ?? []).find((c) => sameNumber(c.localId, line.number));
    if (!brief) return { error: `No card number ${line.number} in ${set.name} (${line.setCode}).` };
    const card = await getCard(brief.id);
    if (!card) return { error: `No card found for set “${line.setCode}” number ${line.number}.` };
    if (normalizeName(card.name) !== normalizeName(line.name)) {
      return { error: `${line.setCode} ${line.number} is “${card.name}”, not “${line.name}”.` };
    }
    return { card, printingId: card.printings[0].id };
  };
  const results = [];
  for (const line of lines) {
    const key = `${line.setCode}|${String(line.number).toLowerCase()}|${normalizeName(line.name)}`;
    if (!byKey.has(key)) byKey.set(key, resolveOne(line).catch(() => ({ error: 'Could not look this card up. Try again shortly.' })));
    results.push(byKey.get(key));
  }
  return Promise.all(results);
}

export default {
  id: 'pokemon',
  name: 'Pokémon TCG',
  source: { name: 'TCGdex', url: 'https://tcgdex.dev' },
  imageHosts: ['https://assets.tcgdex.net'],
  searchPlaceholder: 'e.g. Pikachu',
  listSets,
  searchCards,
  getCard,
  languageLabel,
  groupings: { type: TYPE_GROUPS, colour: COLOUR_GROUPS },
  describeGroups,
  priceSources: PRICE_SOURCES,
  describePrices,
  refreshBatchSize: 20, // one TCGdex request per card, so smaller background batches than Magic's 75
  collection: {
    help: 'One card per line: <count> <name> <set code> <number>, e.g. 4 Slowpoke SCR 57. Cards are added as their first printing (usually Normal).',
    example: '4 Slowpoke SCR 57\n2 Ultra Ball MEG 131',
    parseList: parseCollectionList,
    resolveLines: resolveCollectionLines,
  },
  deck: {
    maxCopies: 4,
    limitNote: 'Basic Energy is unlimited.',
    deckSize: 60,
    deckSizeRule: 'exact',
    sections: SECTIONS,
    matchHelp: 'Pokémon must be the same card from the same set; Trainers and Energy only need the same name.',
    pasteHelp: 'Standard export format: section headings such as Pokémon: 20, then one card per line, e.g. 4 Slowpoke SCR 57.',
    pasteExample: 'Pokémon: 4\n4 Slowpoke SCR 57\n\nTrainer: 4\n4 Ultra Ball MEG 131',
    describeCard: describeDeckCard,
    physicalKeys,
    parseList: parseDeckList,
    resolveLine: resolveDeckLine,
    formatList: formatDeckList,
    formats: FORMATS,
    deckFacts,
    formatChecks,
  },
};
