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

export async function fetchJson(url, { timeoutMs = 15000 } = {}) {
  const res = await fetch(url, {
    headers: { Accept: 'application/json', 'User-Agent': 'tcg-collection-web' },
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    const err = new Error(`Upstream request failed (${res.status})`);
    err.status = 502;
    throw err;
  }
  return res.json();
}
