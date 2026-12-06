import { Router } from 'express';
import db from '../db.js';
import { asyncHandler, HttpError } from '../errors.js';
import { getGame } from '../games/index.js';
import { currencies, getRates, savePriceSettings } from '../prices.js';
import {
  authenticate, createSession, destroySession, destroyUserSessions, setSessionCookie,
  clearSessionCookie, requireUser, hashPassword, verifyPassword, validatePassword,
  isLoginBlocked, recordLoginFailure, clearLoginFailures,
} from '../auth.js';

const router = Router();

router.post('/login', (req, res) => {
  const { username, password } = req.body ?? {};
  if (isLoginBlocked(req.ip, username)) {
    throw new HttpError(429, 'Too many failed sign-in attempts. Please wait a few minutes and try again.');
  }
  const user = authenticate(username, password);
  if (!user) {
    recordLoginFailure(req.ip, username);
    throw new HttpError(401, 'Incorrect username or password.');
  }
  clearLoginFailures(req.ip, username);
  setSessionCookie(res, createSession(user.id));
  res.json({ user: { id: user.id, username: user.username, isAdmin: !!user.is_admin } });
});

router.post('/logout', (req, res) => {
  destroySession(req.sessionToken);
  clearSessionCookie(res);
  res.json({ ok: true });
});

router.get('/me', requireUser, (req, res) => {
  res.json({ user: req.user });
});

/** Switch the game the site shows (remembered per user, so it follows you between devices). */
router.post('/game', requireUser, (req, res) => {
  const game = getGame(req.body?.game);
  db.prepare('UPDATE users SET current_game = ? WHERE id = ?').run(game.id, req.user.id);
  res.json({ user: { ...req.user, game: game.id } });
});

/** Price settings: currency and, per game, which marketplace's prices to show. */
router.get('/price-settings', requireUser, asyncHandler(async (req, res) => {
  const rates = await getRates();
  res.json({ settings: req.user.prices, currencies: currencies(), ratesDate: rates?.date ?? null });
}));

router.post('/price-settings', requireUser, (req, res) => {
  const settings = savePriceSettings(req.user.id, req.body ?? {});
  res.json({ settings, user: { ...req.user, prices: settings } });
});

router.post('/password', requireUser, (req, res) => {
  const { currentPassword, newPassword } = req.body ?? {};
  const row = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
  if (!row || !verifyPassword(String(currentPassword ?? ''), row.password_hash)) {
    throw new HttpError(400, 'Current password is incorrect.');
  }
  const password = validatePassword(newPassword);
  db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(hashPassword(password), req.user.id);
  // Sign out other devices; keep this session.
  destroyUserSessions(req.user.id, req.sessionToken);
  res.json({ ok: true });
});

export default router;
