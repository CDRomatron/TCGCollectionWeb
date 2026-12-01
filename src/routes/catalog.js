import { Router } from 'express';
import { asyncHandler, HttpError } from '../errors.js';
import { requireUser } from '../auth.js';
import { listGames, getGame } from '../games/index.js';

/** Read-only card data, proxied (and cached) from each game's data provider. */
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
  res.json({ card });
}));

export default router;
