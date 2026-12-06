import crypto from 'node:crypto';
import db from './db.js';
import config from './config.js';
import { HttpError } from './errors.js';
import { defaultGameId, isGameId } from './games/index.js';
import { priceSettings } from './prices.js';

export const SESSION_COOKIE = 'tcg_sid';

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, keylen: 64 };

export function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, SCRYPT_PARAMS.keylen, {
    N: SCRYPT_PARAMS.N, r: SCRYPT_PARAMS.r, p: SCRYPT_PARAMS.p,
  });
  return ['scrypt', SCRYPT_PARAMS.N, SCRYPT_PARAMS.r, SCRYPT_PARAMS.p,
    salt.toString('base64'), hash.toString('base64')].join('$');
}

export function verifyPassword(password, stored) {
  const parts = String(stored).split('$');
  if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
  const [, N, r, p, saltB64, hashB64] = parts;
  const expected = Buffer.from(hashB64, 'base64');
  const actual = crypto.scryptSync(password, Buffer.from(saltB64, 'base64'), expected.length, {
    N: Number(N), r: Number(r), p: Number(p),
  });
  return crypto.timingSafeEqual(expected, actual);
}

// A fixed hash so login takes the same time whether or not the username exists.
const DUMMY_HASH = hashPassword(crypto.randomBytes(16).toString('hex'));

export function validateUsername(username) {
  const value = String(username ?? '').trim();
  if (!/^[A-Za-z0-9_.-]{3,32}$/.test(value)) {
    throw new HttpError(400, 'Username must be 3-32 characters: letters, numbers, dot, dash or underscore.');
  }
  return value;
}

export function validatePassword(password) {
  const value = String(password ?? '');
  if (value.length < 8 || value.length > 200) {
    throw new HttpError(400, 'Password must be between 8 and 200 characters.');
  }
  return value;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function authenticate(username, password) {
  const user = db.prepare('SELECT * FROM users WHERE username = ?').get(String(username ?? '').trim());
  const ok = verifyPassword(String(password ?? ''), user ? user.password_hash : DUMMY_HASH);
  return ok && user ? user : null;
}

export function createSession(userId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const expires = new Date(Date.now() + config.sessionDays * 86400_000);
  db.prepare('INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)')
    .run(sha256(token), userId, expires.toISOString());
  return { token, expires };
}

export function destroySession(token) {
  if (token) db.prepare('DELETE FROM sessions WHERE token_hash = ?').run(sha256(token));
}

export function destroyUserSessions(userId, exceptToken) {
  if (exceptToken) {
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?').run(userId, sha256(exceptToken));
  } else {
    db.prepare('DELETE FROM sessions WHERE user_id = ?').run(userId);
  }
}

export function purgeExpiredSessions() {
  db.prepare('DELETE FROM sessions WHERE expires_at < ?').run(new Date().toISOString());
}

export function setSessionCookie(res, session) {
  res.cookie(SESSION_COOKIE, session.token, {
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    expires: session.expires,
    path: '/',
  });
}

export function clearSessionCookie(res) {
  res.clearCookie(SESSION_COOKIE, { path: '/', httpOnly: true, sameSite: 'lax', secure: config.cookieSecure });
}

function readCookie(req, name) {
  const header = req.headers.cookie;
  if (!header) return null;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    if (part.slice(0, idx).trim() === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return null;
}

/** Attaches req.user (or null) and req.sessionToken for every request. */
export function loadUser(req, _res, next) {
  req.user = null;
  req.sessionToken = readCookie(req, SESSION_COOKIE);
  if (req.sessionToken) {
    const row = db.prepare(`
      SELECT u.id, u.username, u.is_admin, u.current_game, u.preferences, s.expires_at
      FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`).get(sha256(req.sessionToken));
    if (row && new Date(row.expires_at) > new Date()) {
      req.user = {
        id: row.id,
        username: row.username,
        isAdmin: !!row.is_admin,
        // The game the user is looking at; storage areas, decks and the collection are per game.
        game: isGameId(row.current_game) ? row.current_game : defaultGameId,
        // Price currency and source per game.
        prices: priceSettings(row.preferences),
      };
    }
  }
  next();
}

export function requireUser(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'Please sign in.'));
  next();
}

export function requireAdmin(req, _res, next) {
  if (!req.user) return next(new HttpError(401, 'Please sign in.'));
  if (!req.user.isAdmin) return next(new HttpError(403, 'Administrator access required.'));
  next();
}

/**
 * Basic brute-force protection: after too many failures for an IP or username,
 * further attempts are refused for a while. In-memory, which is fine for a single instance.
 */
const failures = new Map();
const MAX_FAILURES = 10;
const WINDOW_MS = 15 * 60_000;

function failureKeys(ip, username) {
  return [`ip:${ip}`, `user:${String(username ?? '').toLowerCase()}`];
}

export function isLoginBlocked(ip, username) {
  const now = Date.now();
  return failureKeys(ip, username).some((key) => {
    const entry = failures.get(key);
    if (!entry) return false;
    if (now - entry.first > WINDOW_MS) { failures.delete(key); return false; }
    return entry.count >= MAX_FAILURES;
  });
}

export function recordLoginFailure(ip, username) {
  const now = Date.now();
  for (const key of failureKeys(ip, username)) {
    const entry = failures.get(key);
    if (!entry || now - entry.first > WINDOW_MS) failures.set(key, { count: 1, first: now });
    else entry.count += 1;
  }
}

export function clearLoginFailures(ip, username) {
  for (const key of failureKeys(ip, username)) failures.delete(key);
}

/**
 * Make sure an administrator exists. Creates one on first start.
 * With ADMIN_RESET_PASSWORD=true, the ADMIN_USERNAME account's password is forced to
 * ADMIN_PASSWORD on every start (testing / recovery). The length rule is skipped there,
 * since the value comes from the server operator, not a user.
 */
export function ensureAdmin() {
  if (config.adminResetPassword) {
    const username = validateUsername(config.adminUsername);
    const password = config.adminPassword;
    if (!password) throw new Error('ADMIN_RESET_PASSWORD is set but ADMIN_PASSWORD is empty.');
    const hash = hashPassword(password);
    const user = db.prepare('SELECT id FROM users WHERE username = ?').get(username);
    if (user) {
      db.prepare('UPDATE users SET password_hash = ?, is_admin = 1 WHERE id = ?').run(hash, user.id);
      destroyUserSessions(user.id);
    } else {
      db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, 1)').run(username, hash);
    }
    console.warn(`[setup] ADMIN_RESET_PASSWORD is on: password for "${username}" was set from ADMIN_PASSWORD.`);
    console.warn('[setup] Turn ADMIN_RESET_PASSWORD off once you are done testing.');
    return;
  }

  const existing = db.prepare('SELECT id FROM users WHERE is_admin = 1 LIMIT 1').get();
  if (existing) return;

  const username = validateUsername(config.adminUsername);
  let password = config.adminPassword;
  let generated = false;
  if (!password) {
    password = crypto.randomBytes(12).toString('base64url');
    generated = true;
  }
  validatePassword(password);
  db.prepare('INSERT INTO users (username, password_hash, is_admin) VALUES (?, ?, 1)')
    .run(username, hashPassword(password));

  console.log(`[setup] Created administrator account "${username}".`);
  if (generated) {
    console.log(`[setup] Generated admin password: ${password}`);
    console.log('[setup] Sign in and change it from the Account page. It will not be shown again.');
  }
}
