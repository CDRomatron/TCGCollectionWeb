/**
 * Tiny in-memory TTL cache with request de-duplication, used to avoid
 * hammering upstream card-data APIs.
 */
export class TtlCache {
  constructor({ maxEntries = 2000 } = {}) {
    this.maxEntries = maxEntries;
    this.entries = new Map();
  }

  async get(key, ttlMs, loader) {
    const now = Date.now();
    const hit = this.entries.get(key);
    if (hit && hit.expires > now) return hit.promise;

    const promise = loader();
    this.entries.set(key, { promise, expires: now + ttlMs });
    promise.catch(() => this.entries.delete(key));

    if (this.entries.size > this.maxEntries) {
      // Map keeps insertion order; drop the oldest entry.
      this.entries.delete(this.entries.keys().next().value);
    }
    return promise;
  }
}

/*
 * TCGdex publishes no hard rate limit but asks clients to "be considerate" and cache responses.
 * So: at most MAX_IN_FLIGHT requests at a time (big imports queue up instead of bursting), and if
 * the server ever answers 429, every request waits for its Retry-After before trying again.
 */
const MAX_IN_FLIGHT = 4;
const MAX_RETRY_WAIT_MS = 20_000;
let inFlight = 0;
const queue = [];
let blockedUntil = 0;

const sleep = (ms) => (ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve());

async function acquire() {
  if (inFlight >= MAX_IN_FLIGHT) await new Promise((resolve) => queue.push(resolve));
  inFlight++;
}

function release() {
  inFlight--;
  queue.shift()?.();
}

function busyError(waitMs) {
  const err = new Error(`The card database is limiting requests. Please wait about ${Math.ceil(waitMs / 1000)} seconds and try again.`);
  err.status = 503;
  err.expose = true;
  return err;
}

export async function fetchJson(url, { timeoutMs = 15000, retried = false } = {}) {
  if (blockedUntil - Date.now() > MAX_RETRY_WAIT_MS) throw busyError(blockedUntil - Date.now());
  await acquire();
  let res;
  try {
    await sleep(blockedUntil - Date.now());
    res = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'tcg-collection-web/1.0' },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } finally {
    release();
  }
  if (res.status === 429) {
    const seconds = Number.parseInt(res.headers.get('retry-after') ?? '', 10);
    const waitMs = (Number.isFinite(seconds) && seconds > 0 ? seconds : 30) * 1000;
    blockedUntil = Math.max(blockedUntil, Date.now() + waitMs);
    console.warn(`[tcgdex] rate limited; pausing requests for ${Math.round(waitMs / 1000)}s`);
    if (retried || waitMs > MAX_RETRY_WAIT_MS) throw busyError(waitMs);
    return fetchJson(url, { timeoutMs, retried: true });
  }
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = new Error(`Upstream request failed (${res.status})`);
    err.status = 502;
    throw err;
  }
  return res.json();
}
