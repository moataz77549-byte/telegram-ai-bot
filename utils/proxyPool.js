/**
 * utils/proxyPool.js
 *
 * Round-robin proxy pool with per-proxy temporary blacklisting.
 * When a proxy causes a connection failure, call .fail(proxy) to
 * exclude it for BLACKLIST_TTL_MS before it is tried again.
 *
 * Based on the blacklisting concept from the attached worker/proxyPool.js,
 * adapted for the existing project architecture.
 */

'use strict';

const DEFAULT_BLACKLIST_TTL_MS = 5 * 60 * 1000; // 5 minutes

class ProxyPool {
  constructor(proxies = [], blacklistTtlMs = DEFAULT_BLACKLIST_TTL_MS) {
    this.proxies       = proxies.filter(Boolean);
    this.blacklistTtlMs = blacklistTtlMs;
    this._index        = 0;
    this._blacklist    = new Map(); // proxy → expiry timestamp
  }

  get size() { return this.proxies.length; }

  get availableCount() {
    const now = Date.now();
    return this.proxies.filter(p => (this._blacklist.get(p) || 0) <= now).length;
  }

  /**
   * Return the next available (non-blacklisted) proxy.
   * Returns null if the pool is empty.
   * If ALL proxies are blacklisted, clears stale entries and retries.
   */
  next() {
    if (this.proxies.length === 0) return null;
    const now = Date.now();
    const available = this.proxies.filter(p => (this._blacklist.get(p) || 0) <= now);
    if (available.length === 0) {
      // All proxies blacklisted — clear and fall back to full list
      this._blacklist.clear();
      const p = this.proxies[this._index % this.proxies.length];
      this._index += 1;
      return p;
    }
    const proxy = available[this._index % available.length];
    this._index += 1;
    return proxy;
  }

  /**
   * Mark a proxy as failed — exclude it for blacklistTtlMs.
   * @param {string} proxy  - The proxy URL that failed
   * @param {number} [ttlMs] - Override TTL in milliseconds
   */
  fail(proxy, ttlMs) {
    if (!proxy) return;
    const expiry = Date.now() + (ttlMs ?? this.blacklistTtlMs);
    this._blacklist.set(proxy, expiry);
    console.warn(`[PROXY] Blacklisted ${Math.floor((ttlMs ?? this.blacklistTtlMs) / 1000)}s — ${proxy.split('@').pop()}`);
  }

  /**
   * Manually clear the blacklist (e.g. on bot restart or admin command).
   */
  clearBlacklist() {
    this._blacklist.clear();
    console.log('[PROXY] Blacklist cleared');
  }

  current() {
    if (this.proxies.length === 0) return null;
    return this.proxies[(this._index - 1) % this.proxies.length];
  }

  reset() { this._index = 0; }

  toString() {
    return `ProxyPool(total=${this.size} available=${this.availableCount} blacklisted=${this._blacklist.size})`;
  }
}

module.exports = ProxyPool;
