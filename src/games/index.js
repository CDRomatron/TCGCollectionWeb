import { HttpError } from '../errors.js';
import pokemon from './pokemon-tcgdex.js';
import pokemonAsia from './pokemon-asia-tcgdex.js';
import mtg from './mtg-scryfall.js';

/**
 * Registry of supported card games. Each game is a provider module exposing:
 *
 *   id, name, source: { name, url }
 *   listSets()                         -> [{ id, name, group, logo, symbol, cardCount, releaseDate }]
 *                                         (releaseDate "YYYY-MM-DD" or null; sets with the same date keep the
 *                                         list's order, newest first)
 *   searchCards({ query, setId, page, pageSize })
 *                                      -> { cards: [CardSummary], hasMore }
 *   getCard(cardId)                    -> CardDetail | null
 *
 *   CardSummary = { id, name, number, setId, setName, image }
 *   CardDetail  = CardSummary & { imageLarge, rarity, category, printings: [{ id, label }],
 *                                 languages: [Language], defaultLanguage }
 *   Language    = { id, label, name, image, imageLarge, printings? }  (printings override the card's, if given)
 *   languageLabel(code)                -> display name of a language code
 *
 * Every card belongs to exactly one set and its id is unique within the game, so
 * reprints that share a name in different sets are always different cards.
 *
 * Optional: groupings ({ type: [...], colour: [...] }, the order of the card type / colour groups on the storage
 * page, with `typeGroup` / `colourGroup` on CardDetail) and describeGroups(cardIds) -> Map(cardId -> groups)
 * to fill in groups of cards saved earlier.
 * Optional prices: priceSources ([{ id, label, currency, detail }], the first is the default), `prices` on
 * CardDetail ({ [sourceId]: { currency, updated, amounts: { [printingId]: number } } }) and
 * describePrices(cardIds) -> Map(cardId -> prices) for the daily refresh of stored cards.
 * Optional deck formats: deck.formats ([{ id, label, deckSize, deckSizeRule, maxCopies, ... }]),
 * deck.deckFacts(cardIds) -> Map(cardId -> { legal: { [formatId]: 'legal' | 'not_legal' | 'banned' | 'restricted' }, ... })
 * and deck.formatChecks(format, lines) -> [{ message, lineIds?, lineMessage? }] for game-specific rules.
 * Optional: imageHosts (origins allowed in the CSP), searchPlaceholder, and a `deck` rules object.
 * To add another game (e.g. Yu-Gi-Oh!), write another provider and register it here.
 * The first game is the default for new users.
 */
const games = [pokemon, pokemonAsia, mtg];
const byId = new Map(games.map((g) => [g.id, g]));

export function listGames() {
  return games.map((g) => ({
    id: g.id, name: g.name, source: g.source, searchPlaceholder: g.searchPlaceholder ?? '', decks: Boolean(g.deck),
    groupings: g.groupings ?? null,
    deckFormats: (g.deck?.formats ?? []).map((f) => ({ id: f.id, label: f.label })),
    priceSources: (g.priceSources ?? []).map((s) => ({ id: s.id, label: s.label, currency: s.currency, detail: s.detail })),
  }));
}

export const defaultGameId = games[0].id;

export function isGameId(id) {
  return byId.has(String(id));
}

/** Image origins of every provider, for the Content-Security-Policy. */
export function imageHosts() {
  return [...new Set(games.flatMap((g) => g.imageHosts ?? []))];
}

export function getGame(id) {
  const game = byId.get(String(id));
  if (!game) throw new HttpError(404, 'Unknown game.');
  return game;
}
