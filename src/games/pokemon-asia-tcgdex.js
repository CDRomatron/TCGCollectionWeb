import { LANGUAGES, PRICE_SOURCES, createTcgdexGame } from './pokemon-tcgdex.js';

/**
 * Pokémon TCG (Asia): the cards printed for Asian markets (Japan, Korea, Taiwan and Hong Kong, mainland China,
 * Indonesia and Thailand), from TCGdex's Asian-language catalogues. These are separate sets with their own ids
 * (SV2a, S12a, ...), so this is a game of its own rather than more languages of the international cards.
 *
 * - Cards are named in the language their set was first listed in (Japanese where TCGdex has it). Searching for
 *   an English Pokémon name also finds its Asian cards, by Pokédex number.
 * - Cardmarket is the only marketplace TCGdex has prices from for these cards.
 * - Deck building works, but without format legality: TCGdex's Standard / Expanded flags are for the
 *   international game, and every Asian card is marked not legal there.
 * - Lists name cards by set id, as Asian sets have no English abbreviation: "4 ピカチュウ SV2a 25".
 */
const ASIAN_LANGUAGES = ['ja', 'ko', 'zh-tw', 'zh-cn', 'id', 'th'];

export default createTcgdexGame({
  id: 'pokemon-asia',
  name: 'Pokémon TCG (Asia)',
  searchPlaceholder: 'e.g. ピカチュウ or Pikachu',
  catalogue: ASIAN_LANGUAGES,
  languages: LANGUAGES.filter(([code]) => ASIAN_LANGUAGES.includes(code)),
  dexSearchLanguages: ['ja', 'ko', 'zh-tw', 'zh-cn', 'th'], // Indonesian cards use English names already
  groupSetsByLanguage: true,
  priceSources: PRICE_SOURCES.filter((s) => s.id === 'cardmarket'),
  formats: [],
  collectionHelp: 'One card per line: <count> <name> <set id> <number>, e.g. 4 ピカチュウ SV2a 25. The name may be in any language the card was printed in; copies are added in that language, as their first printing (usually Normal).',
  collectionExample: '4 ピカチュウ SV2a 25\n2 パラス S12a 1',
  pasteHelp: 'Standard export format: section headings such as Pokémon: 20, then one card per line with the set id, e.g. 4 ピカチュウ SV2a 25.',
  pasteExample: 'Pokémon: 4\n4 ピカチュウ SV2a 25',
});
