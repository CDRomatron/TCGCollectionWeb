import db from './db.js';
import { HttpError } from './errors.js';

/** Placeholder in a company's lookup URL that is replaced by the certificate number. */
export const CERT_PLACEHOLDER = '{cert}';

export function buildCertUrl(template, certNumber) {
  if (!template || !certNumber) return null;
  return template.split(CERT_PLACEHOLDER).join(encodeURIComponent(certNumber));
}

export const companyView = (row) => ({
  id: row.id,
  name: row.name,
  certUrlTemplate: row.cert_url_template,
  inUse: row.in_use ?? undefined,
});

export function listCompanies({ withUsage = false } = {}) {
  const rows = withUsage
    ? db.prepare(`SELECT g.*, (SELECT COUNT(*) FROM collection_entries e WHERE e.grading_company_id = g.id) AS in_use
                  FROM grading_companies g ORDER BY g.name COLLATE NOCASE`).all()
    : db.prepare('SELECT * FROM grading_companies ORDER BY name COLLATE NOCASE').all();
  return rows.map(companyView);
}

export function getCompany(id) {
  const row = db.prepare('SELECT * FROM grading_companies WHERE id = ?').get(Number(id));
  if (!row) throw new HttpError(400, 'Unknown grading company.');
  return row;
}

export function validateCompanyInput(body) {
  const name = String(body?.name ?? '').trim();
  if (!name || name.length > 40) throw new HttpError(400, 'Company name is required (up to 40 characters).');

  const template = String(body?.certUrlTemplate ?? '').trim();
  if (template) {
    if (template.length > 300) throw new HttpError(400, 'The lookup URL is too long.');
    let url;
    try { url = new URL(template.split(CERT_PLACEHOLDER).join('0')); } catch { url = null; }
    if (!url || !['https:', 'http:'].includes(url.protocol)) {
      throw new HttpError(400, 'The lookup URL must be a full http(s):// address.');
    }
    if (!template.includes(CERT_PLACEHOLDER)) {
      throw new HttpError(400, `The lookup URL must contain ${CERT_PLACEHOLDER} where the certification number goes.`);
    }
  }
  return { name, certUrlTemplate: template };
}

export function validateCertNumber(value) {
  const cert = String(value ?? '').trim();
  if (!/^[A-Za-z0-9-]{1,40}$/.test(cert)) {
    throw new HttpError(400, 'Certification number must be 1-40 letters, numbers or dashes.');
  }
  return cert;
}
