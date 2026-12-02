import path from 'node:path';

function bool(value, fallback = false) {
  if (value === undefined || value === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase());
}

const trustProxy = process.env.TRUST_PROXY;

const config = {
  port: Number(process.env.PORT) || 3000,
  dataDir: process.env.DATA_DIR || path.resolve('data'),

  // Initial admin account. Only used the first time the app starts with no admin.
  adminUsername: process.env.ADMIN_USERNAME || 'admin',
  adminPassword: process.env.ADMIN_PASSWORD || '',
  // Force the admin password to ADMIN_PASSWORD on every start (testing / lost password).
  adminResetPassword: bool(process.env.ADMIN_RESET_PASSWORD, false),

  // Set to true when served over HTTPS (e.g. behind a reverse proxy for public use).
  cookieSecure: bool(process.env.COOKIE_SECURE, false),
  // Set to true (or a hop count / subnet) when running behind a reverse proxy.
  trustProxy: trustProxy === undefined || ['', 'false', '0', 'no', 'off'].includes(String(trustProxy).toLowerCase())
    ? false
    : ['1', 'true', 'yes', 'on'].includes(String(trustProxy).toLowerCase()) ? true : trustProxy,

  sessionDays: Number(process.env.SESSION_DAYS) || 30,

  // Card data language for TCGdex (en, fr, de, es, it, pt, ...).
  tcgdexLanguage: process.env.TCGDEX_LANG || 'en',
  tcgdexBaseUrl: process.env.TCGDEX_BASE_URL || 'https://api.tcgdex.net/v2',
};

export default config;
