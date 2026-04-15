/**
 * errorLog.js — In-memory rolling error buffer
 *
 * Stores the last MAX_ENTRIES errors across the whole process.
 * Entries are prepended (newest first).
 * Used by the admin panel "Error Logs" button.
 */

const MAX_ENTRIES = 50;
const _entries = [];

/**
 * Log an error entry.
 * @param {string} source   — e.g. '[DOWNLOAD]', '[Bot]', '[Queue]'
 * @param {string} message  — error message
 * @param {string} [detail] — optional extra context (url, userId, etc.)
 */
function logError(source, message, detail = '') {
  _entries.unshift({
    ts:      new Date().toISOString(),
    source:  String(source).slice(0, 30),
    message: String(message).slice(0, 350),
    detail:  String(detail).slice(0, 150),
  });
  if (_entries.length > MAX_ENTRIES) _entries.pop();
}

/**
 * Return the N most recent error entries (default: 10).
 * @returns {{ ts, source, message, detail }[]}
 */
function getRecent(n = 10) {
  return _entries.slice(0, Math.min(n, MAX_ENTRIES));
}

module.exports = { logError, getRecent };
