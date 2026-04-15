/**
 * utils/fs.js
 *
 * Lightweight file-system helpers used across the project.
 * All functions are synchronous and safe to call from anywhere.
 */

const fs   = require('fs');
const path = require('path');

function ensureDir(dir) {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
}

function safeUnlink(filePath) {
  try {
    if (filePath && fs.existsSync(filePath)) fs.unlinkSync(filePath);
  } catch (_) {}
}

function fileExists(filePath) {
  try { return fs.existsSync(filePath); } catch (_) { return false; }
}

function fileSizeBytes(filePath) {
  try { return fs.statSync(filePath).size; } catch (_) { return 0; }
}

function writeJson(filePath, data) {
  ensureDir(path.dirname(filePath));
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

function readJson(filePath, fallback = {}) {
  try {
    return fileExists(filePath)
      ? JSON.parse(fs.readFileSync(filePath, 'utf8'))
      : fallback;
  } catch (_) {
    return fallback;
  }
}

module.exports = { ensureDir, safeUnlink, fileExists, fileSizeBytes, writeJson, readJson };
