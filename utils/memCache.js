'use strict';

const DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_ENTRIES    = 2000;
const SWEEP_INTERVAL = 5 * 60 * 1000;

class MemCache {
  constructor(ttlMs = DEFAULT_TTL_MS, maxEntries = MAX_ENTRIES) {
    this._map       = new Map();
    this._ttlMs     = ttlMs;
    this._maxEntries = maxEntries;
    this._hits       = 0;
    this._misses     = 0;

    this._sweepTimer = setInterval(() => this._sweep(), SWEEP_INTERVAL);
    this._sweepTimer.unref();
  }

  _key(url, quality) {
    return `${url}::${quality}`;
  }

  get(url, quality) {
    const k = this._key(url, quality);
    const entry = this._map.get(k);
    if (!entry) {
      this._misses++;
      return null;
    }
    if (Date.now() > entry.expiresAt) {
      this._map.delete(k);
      this._misses++;
      return null;
    }
    this._hits++;
    this._map.delete(k);
    this._map.set(k, entry);
    return entry.value;
  }

  set(url, quality, fileId, fileType) {
    const k = this._key(url, quality);

    if (this._map.size >= this._maxEntries && !this._map.has(k)) {
      const oldest = this._map.keys().next().value;
      this._map.delete(oldest);
    }

    this._map.set(k, {
      value: { file_id: fileId, file_type: fileType },
      expiresAt: Date.now() + this._ttlMs,
    });
  }

  invalidate(url, quality) {
    this._map.delete(this._key(url, quality));
  }

  clear() {
    this._map.clear();
    this._hits = 0;
    this._misses = 0;
  }

  _sweep() {
    const now = Date.now();
    let swept = 0;
    for (const [k, entry] of this._map) {
      if (now > entry.expiresAt) {
        this._map.delete(k);
        swept++;
      }
    }
    if (swept > 0) {
      console.log(`[L1-CACHE] Swept ${swept} expired entries (${this._map.size} remaining)`);
    }
  }

  get stats() {
    return {
      size: this._map.size,
      hits: this._hits,
      misses: this._misses,
      hitRate: this._hits + this._misses > 0
        ? ((this._hits / (this._hits + this._misses)) * 100).toFixed(1) + '%'
        : 'N/A',
    };
  }
}

module.exports = new MemCache();
