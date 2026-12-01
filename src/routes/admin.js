import { Router } from 'express';
import db from '../db.js';
import { HttpError } from '../errors.js';
import { requireAdmin, hashPassword, validateUsername, validatePassword } from '../auth.js';

/**
 * User management. Administrators can create and remove accounts, but - like
 * everyone else - they cannot see other users' storage areas or cards.
 */
const router = Router();
router.use(requireAdmin);

const publicUser = (u) => ({
  id: u.id, username: u.username, isAdmin: !!u.is_admin, createdAt: u.created_at,
});

router.get('/users', (_req, res) => {
  const users = db.prepare('SELECT id, username, is_admin, created_at FROM users ORDER BY username').all();
  res.json({ users: users.map(publicUser) });
});

router.post('/users', (req, res) => {
  const username = validateUsername(req.body?.username);
  const password = validatePassword(req.body?.password);
  const exists = db.prepare('SELECT 1 FROM users WHERE username = ?').get(username);
  if (exists) throw new HttpError(409, 'That username is already taken.');
  const info = db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, 0)')
    .run(username, hashPassword(password));
  const user = db.prepare('SELECT id, username, is_admin, created_at FROM users WHERE id = ?')
    .get(info.lastInsertRowid);
  res.status(201).json({ user: publicUser(user) });
});

router.delete('/users/:id', (req, res) => {
  const id = Number(req.params.id);
  if (id === req.user.id) throw new HttpError(400, 'You cannot delete your own account.');
  const user = db.prepare('SELECT id, is_admin FROM users WHERE id = ?').get(id);
  if (!user) throw new HttpError(404, 'User not found.');
  if (user.is_admin) throw new HttpError(400, 'Administrator accounts cannot be deleted here.');
  db.prepare('DELETE FROM users WHERE id = ?').run(id);
  res.json({ ok: true });
});

export default router;
