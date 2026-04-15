/**
 * utils/features.js
 *
 * Feature-flag helpers that read from the bot_settings table.
 * All functions are async and return booleans.
 *
 * DB keys (snake_case, consistent with existing bot_settings seeds):
 *   downloads_enabled  — master download toggle
 *   trimming_enabled   — /trim command toggle
 *   proxy_enabled      — proxy usage toggle
 *   cache_enabled      — file_id cache toggle
 *   vip_enabled        — VIP priority queue toggle
 */

'use strict';

const db = require('../db');

/**
 * Normalise camelCase or display names to the snake_case DB key used in bot_settings.
 */
function normaliseKey(flag) {
  const map = {
    downloadsEnabled:  'downloads_enabled',
    trimmingEnabled:   'trimming_enabled',
    proxyEnabled:      'proxy_enabled',
    cacheEnabled:      'cache_enabled',
    vipEnabled:        'vip_enabled',
  };
  return map[flag] || flag; // pass-through if already snake_case
}

async function isDownloadEnabled() {
  const v = await db.getSetting('downloads_enabled').catch(() => null);
  return v !== '0' && v !== 'false' && v !== false;
}

async function isTrimmingEnabled() {
  const v = await db.getSetting('trimming_enabled').catch(() => null);
  return v === null || (v !== '0' && v !== 'false' && v !== false);
}

async function isProxyEnabled() {
  const v = await db.getSetting('proxy_enabled').catch(() => null);
  return v === null || (v !== '0' && v !== 'false' && v !== false);
}

async function isCacheEnabled() {
  const v = await db.getSetting('cache_enabled').catch(() => null);
  return v === null || (v !== '0' && v !== 'false' && v !== false);
}

async function isVipEnabled() {
  const v = await db.getSetting('vip_enabled').catch(() => null);
  return v === null || (v !== '0' && v !== 'false' && v !== false);
}

/** Toggle a feature setting in the DB. Returns the NEW boolean value. */
async function toggleFeature(flag) {
  const key = normaliseKey(flag);
  const current = await db.getSetting(key).catch(() => null);
  const newValue = (current === '0' || current === 'false') ? '1' : '0';
  await db.setSetting(key, newValue);
  return newValue === '1';
}

module.exports = {
  normaliseKey,
  isDownloadEnabled,
  isTrimmingEnabled,
  isProxyEnabled,
  isCacheEnabled,
  isVipEnabled,
  toggleFeature,
};
