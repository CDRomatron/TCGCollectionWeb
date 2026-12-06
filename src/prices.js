import db from './db.js';
import { HttpError } from './errors.js';
import { getGame, listGames } from './games/index.js';

/**
 * Card prices in each user's own currency and from each user's chosen price source.
 *
 * Card data providers pass on marketplace prices (TCGplayer in USD, Cardmarket in EUR); they are stored with each
 * card (cards.data_json.prices) and refreshed daily. Exchange rates come from Frankfurter (European Central Bank
 * reference rates, published once per working day): https://frankfurter.dev
 */

const RATES_URL = 'https://api.frankfurter.dev/v1/latest?base=EUR';
const RATES_TTL_MS = 12 * 60 * 60 * 1000;   // ECB rates change once a working day
const RATES_RETRY_MS = 10 * 60 * 1000;      // after a failed fetch, try again at most this often

// The ECB's reference currencies, so the setting works even before rates have been fetched.
const KNOWN_CURRENCIES = ['AUD', 'BRL', 'CAD', 'CHF', 'CNY', 'CZK', 'DKK', 'EUR', 'GBP', 'HKD', 'HUF', 'IDR',
  'ILS', 'INR', 'ISK', 'JPY', 'KRW', 'MXN', 'MYR', 'NOK', 'NZD', 'PHP', 'PLN', 'RON', 'SEK', 'SGD', 'THB', 'TRY',
  'USD', 'ZAR'];
export const DEFAULT_CURRENCY = 'USD';

let rates = null;        // { date, rates: { EUR: 1, USD: 1.08, ... } } (per 1 EUR)
let ratesAt = 0;
let ratesFailedAt = 0;
let ratesLoading = null;

async function fetchRates() {
  const res = await fetch(RATES_URL, {
    headers: { Accept: 'application/json', 'User-Agent': 'tcg-collection-web/1.0' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`exchange rates request failed (${res.status})`);
  const body = await res.json();
  if (!body?.rates || typeof body.rates !== 'object') throw new Error('unexpected exchange rates response');
  return { date: body.date ?? null, rates: { ...body.rates, EUR: 1 } };
}

/** Current exchange rates (cached), or the last ones we had, or null if they were never available. */
export async function getRates() {
  const now = Date.now();
  const fresh = rates && now - ratesAt < RATES_TTL_MS;
  if (fresh || now - ratesFailedAt < RATES_RETRY_MS) return rates;
  ratesLoading ??= fetchRates()
    .then((r) => { rates = r; ratesAt = Date.now(); })
    .catch((err) => { ratesFailedAt = Date.now(); console.warn(`Exchange rates: ${err.message}`); })
    .finally(() => { ratesLoading = null; });
  await ratesLoading;
  return rates;
}

export function currencies() {
  return [...new Set([...KNOWN_CURRENCIES, ...Object.keys(rates?.rates ?? {})])].sort();
}

/** Convert between currencies with the given rates; null when it cannot be done. */
function convert(amount, from, to, r) {
  if (from === to) return amount;
  const a = r?.rates?.[from];
  const b = r?.rates?.[to];
  if (!a || !b) return null;
  return (amount / a) * b;
}

// --- Per-user settings ---------------------------------------------------------------

function parsePreferences(json) {
  try {
    const p = JSON.parse(json || '{}');
    return p && typeof p === 'object' ? p : {};
  } catch {
    return {};
  }
}

/** The user's price settings, with defaults filled in: { currency, sources: { [gameId]: sourceId } }. */
export function priceSettings(preferencesJson) {
  const p = parsePreferences(preferencesJson);
  const currency = currencies().includes(p.currency) ? p.currency : DEFAULT_CURRENCY;
  const sources = {};
  for (const g of listGames()) {
    const ids = g.priceSources.map((s) => s.id);
    if (!ids.length) continue;
    sources[g.id] = ids.includes(p.priceSources?.[g.id]) ? p.priceSources[g.id] : ids[0];
  }
  return { currency, sources };
}

/** Validate and save new price settings (`currency`, `priceSources: { [gameId]: sourceId }`, both optional). */
export function savePriceSettings(userId, body) {
  const row = db.prepare('SELECT preferences FROM users WHERE id = ?').get(userId);
  const prefs = parsePreferences(row?.preferences);
  if (body?.currency !== undefined) {
    const currency = String(body.currency).toUpperCase();
    if (!currencies().includes(currency)) throw new HttpError(400, 'Unknown currency.');
    prefs.currency = currency;
  }
  if (body?.priceSources !== undefined) {
    if (!body.priceSources || typeof body.priceSources !== 'object') throw new HttpError(400, 'priceSources must be an object.');
    prefs.priceSources = { ...(prefs.priceSources ?? {}) };
    for (const [gameId, sourceId] of Object.entries(body.priceSources)) {
      const game = getGame(gameId);
      if (!(game.priceSources ?? []).some((s) => s.id === sourceId)) {
        throw new HttpError(400, `Unknown price source for ${game.name}.`);
      }
      prefs.priceSources[game.id] = sourceId;
    }
  }
  db.prepare('UPDATE users SET preferences = ? WHERE id = ?').run(JSON.stringify(prefs), userId);
  return priceSettings(JSON.stringify(prefs));
}

// --- Pricing a card -----------------------------------------------------------------------

/**
 * Everything needed to price cards for one user in one request: `priceOf(gameId, extras, printingId)` gives
 * { amount, currency, source, sourceLabel, fallback, updated, original: { amount, currency } } for one copy
 * (null when no price is known), and `allPrices(...)` every source's price, for details views.
 */
export async function pricingFor(user) {
  const settings = user?.prices ?? priceSettings('{}');
  const r = await getRates();

  const view = (game, source, entry, printingId) => {
    const amount = entry?.amounts?.[printingId];
    if (!amount) return null;
    const converted = convert(amount, entry.currency, settings.currency, r);
    return {
      amount: converted === null ? amount : Math.round(converted * 100) / 100,
      currency: converted === null ? entry.currency : settings.currency,
      source: source.id,
      sourceLabel: source.label,
      detail: source.detail ?? '',
      updated: entry.updated ?? null,
      original: { amount, currency: entry.currency },
    };
  };

  const sourcesOf = (gameId) => {
    try {
      return getGame(gameId).priceSources ?? [];
    } catch {
      return [];
    }
  };

  return {
    currency: settings.currency,
    ratesDate: r?.date ?? null,
    /** The user's chosen source; if it has no price for this printing, the next source that has one. */
    priceOf(gameId, extras, printingId) {
      const sources = sourcesOf(gameId);
      const preferred = settings.sources[gameId];
      const ordered = [...sources.filter((s) => s.id === preferred), ...sources.filter((s) => s.id !== preferred)];
      for (const source of ordered) {
        const price = view(gameId, source, extras?.prices?.[source.id], printingId);
        if (price) return { ...price, fallback: source.id !== preferred };
      }
      return null;
    },
    /**
     * The cheapest printing of a card, for deck lists (which name a card, not a printing): from the user's chosen
     * source, or the next source that has any price. Adds `printingId`.
     */
    cheapestOf(gameId, extras) {
      const sources = sourcesOf(gameId);
      const preferred = settings.sources[gameId];
      const ordered = [...sources.filter((s) => s.id === preferred), ...sources.filter((s) => s.id !== preferred)];
      for (const source of ordered) {
        const entry = extras?.prices?.[source.id];
        const cheapest = Object.entries(entry?.amounts ?? {}).sort((a, b) => a[1] - b[1])[0];
        if (!cheapest) continue;
        const price = view(gameId, source, entry, cheapest[0]);
        if (price) return { ...price, printingId: cheapest[0], fallback: source.id !== preferred };
      }
      return null;
    },
    allPrices(gameId, extras, printingId) {
      return sourcesOf(gameId)
        .map((source) => view(gameId, source, extras?.prices?.[source.id], printingId))
        .filter(Boolean);
    },
  };
}
