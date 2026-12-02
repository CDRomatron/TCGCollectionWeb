/**
 * Normalise a card name for comparisons: case, accents ("Poké" = "Poke"),
 * curly vs straight apostrophes and repeated spaces are ignored.
 */
export function normalizeName(name) {
  return String(name ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[‘’ʼ`´]/g, "'")
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}
