import config from '../config.js';
import { TtlCache, fetchJson } from './cache.js';
import { normalizeName } from './names.js';

/**
 * Pokémon TCG provider backed by TCGdex (https://tcgdex.dev).
 * Translates TCGdex responses into the generic shapes described in ./index.js.
 */

const HOUR = 3600_000;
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
  return cache.get('sets', 12 * HOUR, loadSets);
}

/** Full set record (includes the official abbreviation such as "SCR", and the card list). */
function getSetDetail(setId) {
  const url = `${base()}/sets/${encodeURIComponent(setId)}`;
  return cache.get(`set:${url}`, 12 * HOUR, () => fetchJson(url));
}

/** Look a set up by its official abbreviation, as used in deck lists ("SCR", "MEG", ...). */
async function findSetByCode(code) {
  const params = new URLSearchParams({ 'abbreviation.official': `eq:${code}` });
  const url = `${base()}/sets?${params}`;
  const sets = await cache.get(`setcode:${url}`, 12 * HOUR, () => fetchJson(url)) ?? [];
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
  const rows = await cache.get(`search:${url}`, HOUR, () => fetchJson(url)) ?? [];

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

async function getCard(cardId) {
  const url = `${base()}/cards/${encodeURIComponent(cardId)}`;
  const card = await cache.get(`card:${url}`, 6 * HOUR, () => fetchJson(url));
  if (!card) return null;

  const set = card.set
    ? mapSet(card.set)
    : findSetForCardId(await listSets().catch(() => []), card.id);
  const setDetail = set?.id ? await getSetDetail(set.id).catch(() => null) : null;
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
    const rows = await cache.get(`search:${url}`, HOUR, () => fetchJson(url)) ?? [];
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

export default {
  id: 'pokemon',
  name: 'Pokémon TCG',
  source: { name: 'TCGdex', url: 'https://tcgdex.dev' },
  listSets,
  searchCards,
  getCard,
  deck: {
    maxCopies: 4,
    deckSize: 60,
    sections: SECTIONS,
    describeCard: describeDeckCard,
    physicalKeys,
    parseList: parseDeckList,
    resolveLine: resolveDeckLine,
    formatList: formatDeckList,
  },
};
