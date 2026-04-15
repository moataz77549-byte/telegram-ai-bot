const sqlite3 = require('sqlite3').verbose();
const path = require('path');

const dbPath = path.join(__dirname, 'data.db');
const db = new sqlite3.Database(dbPath, (err) => {
  if (err) {
    console.error('[DB] Error opening database:', err.message);
  } else {
    console.log('[DB] Connected to SQLite database.');
    initializeDatabase();
  }
});

function initializeDatabase() {
  db.serialize(() => {
    // Downloads history
    db.run(`CREATE TABLE IF NOT EXISTS downloads (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id   INTEGER,
      username  TEXT,
      url       TEXT,
      platform  TEXT,
      quality   TEXT,
      status    TEXT,
      timestamp DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Global counters
    db.run(`CREATE TABLE IF NOT EXISTS stats (
      key   TEXT PRIMARY KEY,
      value INTEGER DEFAULT 0
    )`);

    // File cache — keyed by (url, quality), TTL 7 days enforced at query time
    db.run(`CREATE TABLE IF NOT EXISTS cache (
      id         INTEGER PRIMARY KEY AUTOINCREMENT,
      url        TEXT NOT NULL,
      quality    TEXT NOT NULL,
      file_id    TEXT NOT NULL,
      file_type  TEXT NOT NULL DEFAULT 'video',
      platform   TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      UNIQUE(url, quality)
    )`);

    // Users — VIP and ban status
    db.run(`CREATE TABLE IF NOT EXISTS users (
      user_id   INTEGER PRIMARY KEY,
      username  TEXT,
      is_vip    INTEGER DEFAULT 0,
      is_banned INTEGER DEFAULT 0,
      joined_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )`);

    // Bot settings — feature toggles and config
    db.run(`CREATE TABLE IF NOT EXISTS bot_settings (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`);

    // Seed stat keys
    db.run(`INSERT OR IGNORE INTO stats (key, value) VALUES ('total_downloads', 0)`);
    db.run(`INSERT OR IGNORE INTO stats (key, value) VALUES ('cache_hits', 0)`);
    db.run(`INSERT OR IGNORE INTO stats (key, value) VALUES ('channel_uploads', 0)`);

    // Default settings
    db.run(`INSERT OR IGNORE INTO bot_settings (key, value) VALUES ('downloads_enabled', '1')`);
    db.run(`INSERT OR IGNORE INTO bot_settings (key, value) VALUES ('trimming_enabled',  '1')`);
    db.run(`INSERT OR IGNORE INTO bot_settings (key, value) VALUES ('proxy_enabled',      '1')`);
    db.run(`INSERT OR IGNORE INTO bot_settings (key, value) VALUES ('cache_enabled',      '1')`);
    db.run(`INSERT OR IGNORE INTO bot_settings (key, value) VALUES ('vip_enabled',        '1')`);
  });
}

// ─────────────────────────────────────────
// Promise wrappers
// ─────────────────────────────────────────
function dbGet(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.get(sql, params, (err, row) => (err ? reject(err) : resolve(row || null)));
  });
}

function dbRun(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.run(sql, params, function (err) {
      if (err) reject(err);
      else resolve(this.lastID);
    });
  });
}

function dbAll(sql, params = []) {
  return new Promise((resolve, reject) => {
    db.all(sql, params, (err, rows) => (err ? reject(err) : resolve(rows || [])));
  });
}

// ─────────────────────────────────────────
const dbUtils = {

  // ── Downloads ─────────────────────────
  saveDownload: (userId, username, url, platform, quality, status) =>
    dbRun(
      'INSERT INTO downloads (user_id, username, url, platform, quality, status) VALUES (?, ?, ?, ?, ?, ?)',
      [userId, username, url, platform, quality, status]
    ),

  incrementDownloads: () =>
    dbRun("UPDATE stats SET value = value + 1 WHERE key = 'total_downloads'"),

  getHistory: (limit = 100) =>
    dbAll('SELECT * FROM downloads ORDER BY timestamp DESC LIMIT ?', [limit]),

  clearHistory: () => dbRun('DELETE FROM downloads'),

  // ── Cache ─────────────────────────────
  getCachedFile: (url, quality) =>
    dbGet(
      `SELECT file_id, file_type FROM cache
       WHERE url = ? AND quality = ?
         AND created_at > datetime('now', '-7 days')`,
      [url, quality]
    ),

  saveCachedFile: (url, quality, fileId, fileType, platform) =>
    dbRun(
      `INSERT OR REPLACE INTO cache (url, quality, file_id, file_type, platform, created_at)
       VALUES (?, ?, ?, ?, ?, CURRENT_TIMESTAMP)`,
      [url, quality, fileId, fileType || 'video', platform || null]
    ),

  incrementCacheHits: () =>
    dbRun("UPDATE stats SET value = value + 1 WHERE key = 'cache_hits'"),

  incrementChannelUploads: () =>
    dbRun("UPDATE stats SET value = value + 1 WHERE key = 'channel_uploads'"),

  // ── Users — VIP & Ban ─────────────────
  /**
   * Creates or updates a user record on first interaction.
   */
  upsertUser: (userId, username) =>
    dbRun(
      `INSERT INTO users (user_id, username) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET username = excluded.username`,
      [userId, username || 'unknown']
    ),

  isVip: async (userId) => {
    const row = await dbGet('SELECT is_vip FROM users WHERE user_id = ?', [userId]);
    return row ? row.is_vip === 1 : false;
  },

  isBanned: async (userId) => {
    const row = await dbGet('SELECT is_banned FROM users WHERE user_id = ?', [userId]);
    return row ? row.is_banned === 1 : false;
  },

  setVip: (userId, isVip) =>
    dbRun(
      `INSERT INTO users (user_id, is_vip) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET is_vip = excluded.is_vip`,
      [userId, isVip ? 1 : 0]
    ),

  setBanned: (userId, isBanned) =>
    dbRun(
      `INSERT INTO users (user_id, is_banned) VALUES (?, ?)
       ON CONFLICT(user_id) DO UPDATE SET is_banned = excluded.is_banned`,
      [userId, isBanned ? 1 : 0]
    ),

  getVipList: () =>
    dbAll('SELECT user_id, username FROM users WHERE is_vip = 1 ORDER BY joined_at DESC'),

  getBannedList: () =>
    dbAll('SELECT user_id, username FROM users WHERE is_banned = 1 ORDER BY joined_at DESC'),

  /**
   * Returns all registered users (from /start), excluding banned ones, for broadcast.
   */
  getAllUserIds: () =>
    dbAll('SELECT user_id, username FROM users WHERE is_banned = 0 ORDER BY joined_at ASC'),

  /** Total registered user count (all, including banned). */
  getUserCount: () =>
    dbGet('SELECT COUNT(*) AS count FROM users'),

  /** Fetch a single user by ID. */
  getUserById: (userId) =>
    dbGet('SELECT user_id, username, is_vip, is_banned, joined_at FROM users WHERE user_id = ?', [userId]),

  /** Permanently remove a user (blocked / deactivated). */
  removeUser: (userId) =>
    dbRun('DELETE FROM users WHERE user_id = ?', [userId]),

  // ── Bot Settings ──────────────────────
  getSetting: async (key) => {
    const row = await dbGet('SELECT value FROM bot_settings WHERE key = ?', [key]);
    return row ? row.value : null;
  },

  setSetting: (key, value) =>
    dbRun(
      'INSERT OR REPLACE INTO bot_settings (key, value) VALUES (?, ?)',
      [key, String(value)]
    ),

  // ── Stats ─────────────────────────────
  getStats: async () => {
    const [
      totalRow, cacheRow, channelRow, usersRow, successRow, failedRow,
      topPlatformRows, topQualityRow, vipRow, bannedRow,
    ] = await Promise.all([
      dbGet("SELECT value FROM stats WHERE key = 'total_downloads'"),
      dbGet("SELECT value FROM stats WHERE key = 'cache_hits'"),
      dbGet("SELECT value FROM stats WHERE key = 'channel_uploads'"),
      dbGet('SELECT COUNT(*) as count FROM users'),
      dbGet("SELECT COUNT(*) as count FROM downloads WHERE status = 'success'"),
      dbGet("SELECT COUNT(*) as count FROM downloads WHERE status = 'failed'"),
      dbAll("SELECT platform, COUNT(*) as count FROM downloads WHERE status = 'success' GROUP BY platform ORDER BY count DESC"),
      dbGet("SELECT quality, COUNT(*) as count FROM downloads WHERE status = 'success' GROUP BY quality ORDER BY count DESC LIMIT 1"),
      dbGet('SELECT COUNT(*) as count FROM users WHERE is_vip = 1'),
      dbGet('SELECT COUNT(*) as count FROM users WHERE is_banned = 1'),
    ]);

    return {
      totalDownloads:  totalRow   ? totalRow.value    : 0,
      cacheHits:       cacheRow   ? cacheRow.value     : 0,
      channelUploads:  channelRow ? channelRow.value   : 0,
      uniqueUsers:     usersRow   ? usersRow.count     : 0,
      successCount:    successRow ? successRow.count   : 0,
      failedCount:     failedRow  ? failedRow.count    : 0,
      byPlatform:      topPlatformRows,
      topPlatform:     topPlatformRows.length ? topPlatformRows[0].platform : 'N/A',
      topQuality:      topQualityRow ? topQualityRow.quality : 'N/A',
      vipCount:        vipRow     ? vipRow.count       : 0,
      bannedCount:     bannedRow  ? bannedRow.count    : 0,
    };
  },
};

module.exports = dbUtils;
