/**
 * utils/platform.js
 *
 * Thin re-export of platform detection from the downloader.
 * Keeps the utils/ surface consistent with the rest of the project
 * without duplicating logic.
 */

const { detectPlatform } = require('../downloader');

module.exports = { detectPlatform };
