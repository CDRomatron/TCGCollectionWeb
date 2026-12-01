import config from '../config.js';
import { TtlCache, fetchJson } from './cache.js';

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
    printings: printingsFor(card),
  };
}

export default {
  id: 'pokemon',
  name: 'Pokémon TCG',
  source: { name: 'TCGdex', url: 'https://tcgdex.dev' },
  listSets,
  searchCards,
  getCard,
};
