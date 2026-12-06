import { Router } from 'express';
import db from '../db.js';
import { HttpError } from '../errors.js';
import { requireAdmin, hashPassword, validateUsername, validatePassword } from '../auth.js';
import { listCompanies, getCompany, validateCompanyInput, companyView } from '../grading.js';
import { getGame } from '../games/index.js';

/**
 * User and grading-company management. Administrators can create and remove accounts, but - like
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


// --- Grading companies --------------------------------------------------------

router.get('/grading-companies', (_req, res) => {
  res.json({ companies: listCompanies({ withUsage: true }) });
});

function assertNameFree(name, exceptId = null) {
  const clash = db.prepare('SELECT id FROM grading_companies WHERE name = ? AND id IS NOT ?').get(name, exceptId);
  if (clash) throw new HttpError(409, 'A grading company with that name already exists.');
}

router.post('/grading-companies', (req, res) => {
  const input = validateCompanyInput(req.body);
  assertNameFree(input.name);
  const info = db.prepare('INSERT INTO grading_companies (name, cert_url_template) VALUES (?, ?)')
    .run(input.name, input.certUrlTemplate);
  res.status(201).json({ company: companyView(getCompany(info.lastInsertRowid)) });
});

router.patch('/grading-companies/:id', (req, res) => {
  const company = getCompany(req.params.id);
  const input = validateCompanyInput(req.body);
  assertNameFree(input.name, company.id);
  db.prepare('UPDATE grading_companies SET name = ?, cert_url_template = ? WHERE id = ?')
    .run(input.name, input.certUrlTemplate, company.id);
  res.json({ company: companyView(getCompany(company.id)) });
});

router.delete('/grading-companies/:id', (req, res) => {
  const company = getCompany(req.params.id);
  const { n } = db.prepare('SELECT COUNT(*) AS n FROM collection_entries WHERE grading_company_id = ?').get(company.id);
  if (n > 0) {
    throw new HttpError(409, `${company.name} is used by ${n} graded card${n === 1 ? '' : 's'} and cannot be deleted. You can still rename it or change its link.`);
  }
  db.prepare('DELETE FROM grading_companies WHERE id = ?').run(company.id);
  res.json({ ok: true });
});


// --- Missing-printing reports -------------------------------------------------------

const reportView = (r) => {
  let known = {};
  try { known = JSON.parse(r.known_printings || '{}'); } catch { /* keep empty */ }
  let gameName = r.game;
  try { gameName = getGame(r.game).name; } catch { /* a game that is no longer offered */ }
  return {
    id: r.id,
    game: r.game,
    gameName,
    cardId: r.card_id,
    cardName: r.card_name,
    setName: r.set_name,
    number: r.number,
    knownPrintings: Array.isArray(known.printings) ? known.printings : [],
    knownLanguages: Array.isArray(known.languages) ? known.languages : [],
    details: r.details,
    reportedBy: r.username,
    createdAt: r.created_at,
    resolvedAt: r.resolved_at,
  };
};

const getReport = (id) => {
  const row = db.prepare('SELECT * FROM printing_reports WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(404, 'Report not found.');
  return row;
};

/** All reports, open ones first (oldest first, so they are dealt with in order), then resolved (newest first). */
router.get('/printing-reports', (_req, res) => {
  const rows = db.prepare(`SELECT * FROM printing_reports
    ORDER BY resolved_at IS NOT NULL, CASE WHEN resolved_at IS NULL THEN created_at END, resolved_at DESC, id`).all();
  res.json({ reports: rows.map(reportView) });
});

/** Mark a report resolved (e.g. added to the provider's database) or open again: { resolved: true | false }. */
router.patch('/printing-reports/:id', (req, res) => {
  const report = getReport(req.params.id);
  if (typeof req.body?.resolved !== 'boolean') throw new HttpError(400, 'resolved must be true or false.');
  db.prepare(`UPDATE printing_reports SET resolved_at = ${req.body.resolved ? "datetime('now')" : 'NULL'} WHERE id = ?`)
    .run(report.id);
  res.json({ report: reportView(getReport(report.id)) });
});

router.delete('/printing-reports/:id', (req, res) => {
  const report = getReport(req.params.id);
  db.prepare('DELETE FROM printing_reports WHERE id = ?').run(report.id);
  res.json({ ok: true });
});

export default router;
