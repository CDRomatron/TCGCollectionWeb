import { HttpError } from '../errors.js';
import pokemon from './pokemon-tcgdex.js';

/**
 * Registry of supported card games. Each game is a provider module exposing:
 *
 *   id, name, source: { name, url }
 *   listSets()                         -> [{ id, name, group, logo, symbol, cardCount }]
 *   searchCards({ query, setId, page, pageSize })
 *                                      -> { cards: [CardSummary], hasMore }
 *   getCard(cardId)                    -> CardDetail | null
 *
 *   CardSummary = { id, name, number, setId, setName, image }
 *   CardDetail  = CardSummary & { imageLarge, rarity, category, printings: [{ id, label }] }
 *
 * Every card belongs to exactly one set and its id is unique within the game, so
 * reprints that share a name in different sets are always different cards.
 *
 * To add Magic: The Gathering, Yu-Gi-Oh!, etc., write another provider and register it here.
 */
const games = [pokemon];
const byId = new Map(games.map((g) => [g.id, g]));

export function listGames() {
  return games.map((g) => ({ id: g.id, name: g.name, source: g.source }));
}

export function getGame(id) {
  const game = byId.get(String(id));
  if (!game) throw new HttpError(404, 'Unknown game.');
  return game;
}
