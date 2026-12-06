import { Router } from 'express';
import db from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';
import { requireUser } from '../auth.js';
import { listGames, getGame } from '../games/index.js';
import { pricingFor } from '../prices.js';

/** Card data, proxied (and cached) from each game's data provider, and reports of printings it is missing. */
const router = Router();
router.use(requireUser);

router.get('/', (_req, res) => {
  res.json({ games: listGames() });
});

router.get('/:game/sets', asyncHandler(async (req, res) => {
  const game = getGame(req.params.game);
  res.json({ sets: await game.listSets() });
}));

router.get('/:game/cards', asyncHandler(async (req, res) => {
  const game = getGame(req.params.game);
  const query = String(req.query.q ?? '').trim().slice(0, 100);
  const setId = String(req.query.set ?? '').trim().slice(0, 50);
  const page = Math.max(1, Math.min(500, Number.parseInt(req.query.page, 10) || 1));
  if (!query && !setId) throw new HttpError(400, 'Enter a card name or choose a set.');
  res.json(await game.searchCards({ query, setId, page, pageSize: 40 }));
}));

router.get('/:game/cards/:cardId', asyncHandler(async (req, res) => {
  const game = getGame(req.params.game);
  const card = await game.getCard(req.params.cardId);
  if (!card) throw new HttpError(404, 'Card not found.');
  // Each printing's price in the user's currency, from their chosen source (or another one that has it).
  const pricing = await pricingFor(req.user);
  const priceByPrinting = Object.fromEntries(card.printings.map((p) => [p.id, pricing.priceOf(game.id, card, p.id)]));
  res.json({ card, priceByPrinting });
}));

const MAX_REPORT_LENGTH = 1000;
const MAX_REPORTS_PER_HOUR = 30;

/**
 * Report a printing (variant, language, ...) the data provider does not list for this card. The providers have
 * no way to report these, so reports are collected for the administrator (Admin page) to pass on.
 */
router.post('/:game/cards/:cardId/printing-reports', asyncHandler(async (req, res) => {
  const game = getGame(req.params.game);
  const details = String(req.body?.details ?? '').trim();
  if (!details) throw new HttpError(400, 'Describe what is missing.');
  if (details.length > MAX_REPORT_LENGTH) throw new HttpError(400, `Keep it to ${MAX_REPORT_LENGTH.toLocaleString()} characters or fewer.`);
  const { n } = db.prepare(`SELECT COUNT(*) AS n FROM printing_reports
    WHERE user_id = ? AND created_at > datetime('now', '-1 hour')`).get(req.user.id);
  if (n >= MAX_REPORTS_PER_HOUR) throw new HttpError(429, 'That is a lot of reports in one hour. Please try again later.');

  const card = await game.getCard(req.params.cardId);
  if (!card) throw new HttpError(404, 'Card not found.');
  const printings = [...new Set([
    ...(card.printings ?? []).map((p) => p.label),
    ...(card.languages ?? []).flatMap((l) => (l.printings ?? []).map((p) => p.label)),
  ])];
  const languages = (card.languages ?? []).map((l) => l.label);
  db.prepare(`INSERT INTO printing_reports
    (user_id, username, game, card_id, card_name, set_name, number, known_printings, details)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(req.user.id, req.user.username, game.id, card.id, card.name, card.setName ?? '', card.number ?? '',
      JSON.stringify({ printings, languages }), details);
  res.status(201).json({ ok: true });
}));

export default router;
