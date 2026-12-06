import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import config from './config.js';
import { HttpError } from './errors.js';
import { loadUser, ensureAdmin, purgeExpiredSessions, requireUser } from './auth.js';
import authRoutes from './routes/auth.js';
import adminRoutes from './routes/admin.js';
import storageRoutes, { listCollection, MAX_IMPORT_BYTES } from './routes/storage.js';
import catalogRoutes from './routes/catalog.js';
import deckRoutes from './routes/decks.js';
import transferRoutes, { MAX_TRANSFER_BYTES } from './routes/transfer.js';
import { listCompanies } from './grading.js';
import { imageHosts } from './games/index.js';
import { backfillGroups, refreshPrices } from './collection.js';

const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');

ensureAdmin();
purgeExpiredSessions();
setInterval(purgeExpiredSessions, 6 * 3600_000).unref();

const app = express();
app.disable('x-powered-by');
if (config.trustProxy) {
  const v = config.trustProxy;
  app.set('trust proxy', v === 'true' ? true : /^\d+$/.test(v) ? Number(v) : v);
}

// Security headers. Card images are loaded straight from the data providers' CDNs.
app.use((_req, res, next) => {
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'",
      `img-src 'self' data: ${imageHosts().join(' ')}`,
      "style-src 'self'",
      "script-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'",
      "form-action 'self'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'same-origin',
    'X-Frame-Options': 'DENY',
  });
  next();
});

// Imported collection lists can be large; everything else stays small.
app.use('/api/storage/:id/import', express.json({ limit: MAX_IMPORT_BYTES + 64 * 1024 }));
app.use('/api/transfer/import', express.json({ limit: MAX_TRANSFER_BYTES + 64 * 1024 }));
app.use(express.json({ limit: '50kb' }));
app.use(loadUser);

// CSRF protection: state-changing API calls must be JSON and, when the browser says
// where they came from, come from this site. Cross-site forms cannot send JSON.
app.use('/api', (req, _res, next) => {
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!req.is('application/json')) return next(new HttpError(415, 'Expected a JSON request.'));
  const origin = req.get('origin');
  if (origin) {
    let host;
    try { host = new URL(origin).host; } catch { host = null; }
    if (host !== req.get('host')) return next(new HttpError(403, 'Cross-site request refused.'));
  }
  next();
});

app.get('/api/health', (_req, res) => res.json({ ok: true }));
app.use('/api/auth', authRoutes);
app.use('/api/admin', adminRoutes);
app.use('/api/storage', storageRoutes);
app.get('/api/collection', requireUser, listCollection);
app.use('/api/decks', deckRoutes);
app.use('/api/transfer', transferRoutes);
app.use('/api/games', catalogRoutes);
app.get('/api/grading-companies', requireUser, (_req, res) => res.json({ companies: listCompanies() }));
app.use('/api', (_req, _res, next) => next(new HttpError(404, 'Not found.')));

// --- Pages ------------------------------------------------------------------

const page = (file, { auth = true, admin = false } = {}) => (req, res) => {
  if (auth && !req.user) return res.redirect(`/login?next=${encodeURIComponent(req.originalUrl)}`);
  if (admin && !req.user.isAdmin) return res.redirect('/');
  res.set('Cache-Control', 'no-store');
  res.sendFile(path.join(publicDir, 'pages', file));
};

app.get('/login', (req, res, next) => {
  if (req.user) return res.redirect('/');
  page('login.html', { auth: false })(req, res, next);
});
app.get('/', page('storage-list.html'));
app.get('/storage/:id', page('storage.html'));
app.get('/storage/:id/add', page('add-cards.html'));
app.get('/collection', page('storage.html'));
app.get('/decks/:id', page('deck.html'));
app.get('/decks/:id/add', page('add-cards.html'));
app.get('/account', page('account.html'));
app.get('/admin', page('admin.html', { admin: true }));
app.get('/favicon.ico', (_req, res) => res.status(204).end());

app.use('/static', express.static(path.join(publicDir, 'static'), { maxAge: 0 }));

app.use((_req, res) => res.status(404).type('text').send('Not found'));

// --- Errors -----------------------------------------------------------------

// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  let status = err.status || err.statusCode || 500;
  if (err.type === 'entity.parse.failed') status = 400;
  const message = status >= 500 && !(err instanceof HttpError) && !err.expose
    ? (status === 502 ? 'The card database is unavailable right now. Please try again shortly.' : 'Something went wrong.')
    : err.message;
  if (status >= 500) console.error(`[error] ${req.method} ${req.originalUrl}`, err);
  res.status(status).json({ error: message, problems: err instanceof HttpError ? err.problems : undefined });
});

app.listen(config.port, () => {
  console.log(`TCG Collection listening on http://localhost:${config.port}`);
  // Background upkeep of stored cards: groups once, prices at start-up and then every 6 hours (each card at most
  // once a day). One after the other, so they do not compete for the providers' rate limits.
  const upkeepPrices = () => refreshPrices().catch((err) => console.warn(`Card prices: ${err.message}`));
  backfillGroups().catch((err) => console.warn(`Card groups: ${err.message}`)).finally(upkeepPrices);
  setInterval(upkeepPrices, 6 * 3600_000).unref();
});
