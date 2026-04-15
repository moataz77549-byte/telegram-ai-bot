/**
 * envLoader.js
 *
 * Runs once at startup.
 * Reads proxy and cookie data from environment variables,
 * validates them, and writes cookie content to physical files
 * that yt-dlp can consume.
 *
 * Supported ENV variables:
 *   PROXY_URL          — http/https/socks5 proxy URL
 *   COOKIES_YOUTUBE    — Full Netscape cookies.txt content for YouTube
 *   COOKIES_INSTAGRAM  — Full Netscape cookies.txt content for Instagram
 *   COOKIES_TIKTOK     — Full Netscape cookies.txt content for TikTok
 *   COOKIES_FACEBOOK   — Full Netscape cookies.txt content for Facebook
 *   COOKIES_TWITTER    — Full Netscape cookies.txt content for Twitter/X
 */

const fs = require("fs");
const path = require("path");
const defaults = require("./defaults");
const platforms = require("./platforms");
const loadProxies = require("./proxies");

const COOKIES_DIR = path.resolve(
  process.env.COOKIES_DIR || path.join(__dirname, "..", "cookies")
);

const PLATFORM_ENV_MAP = {};
for (const [platformName, platformConfig] of Object.entries(platforms)) {
  PLATFORM_ENV_MAP[platformName] = `COOKIES_${platformName.toUpperCase()}`;
}

// ─────────────────────────────────────────
// Validate proxy URL format
// Rejects placeholder strings (e.g. "http://username:password@ip:port")
// and non-numeric port values.
// ─────────────────────────────────────────
function validateProxy(url) {
  if (!url || typeof url !== "string") return false;
  const s = url.trim();
  if (!s) return false;

  // Must start with a supported scheme
  if (!/^(https?|socks5h?):\/\//i.test(s)) return false;

  // Reject obvious placeholder words
  if (/\b(port|username|password|user|pass|host|example)\b/i.test(s)) return false;

  // Check port is numeric if present
  try {
    const parsed = new URL(s);
    if (parsed.port && !/^\d+$/.test(parsed.port)) return false;
    const portNum = parsed.port ? parseInt(parsed.port, 10) : 0;
    if (portNum !== 0 && (portNum < 1 || portNum > 65535)) return false;
  } catch (_) {
    return false;
  }

  return true;
}

// ─────────────────────────────────────────
// Validate Netscape cookie content
// Must have at least one real data line (7 tab-separated fields)
// ─────────────────────────────────────────
function validateCookieContent(content) {
  if (!content || typeof content !== "string" || !content.trim()) return false;
  return content.split("\n").some(line => {
    const t = line.trim();
    return t && !t.startsWith("#") && t.split("\t").length >= 7;
  });
}

// ─────────────────────────────────────────
// Count valid cookie entries (for logging, never print values)
// ─────────────────────────────────────────
function countCookieEntries(content) {
  return content.split("\n").filter(line => {
    const t = line.trim();
    return t && !t.startsWith("#") && t.split("\t").length >= 7;
  }).length;
}

// ─────────────────────────────────────────
// Main loader — called once at startup
// ─────────────────────────────────────────
function loadEnv() {
  console.log("[ENV] Loading configuration...");

  // Ensure cookies directory exists
  if (!fs.existsSync(COOKIES_DIR)) {
    fs.mkdirSync(COOKIES_DIR, { recursive: true });
    console.log(`[ENV] Created cookies directory: ${COOKIES_DIR}`);
  }

  // ── Proxy ──────────────────────────────
  const proxies = loadProxies();
  const proxyReady = proxies.length > 0;
  if (proxyReady) {
    console.log(`[ENV] Loaded ${proxies.length} proxies.`);
  } else {
    console.log("[ENV] No proxies loaded. Bot will operate without proxies.");
  }

  // ── Cookies from ENV ────────────────────────────
  let loadedEnvCookiesCount = 0;

  for (const [platform, envKey] of Object.entries(PLATFORM_ENV_MAP)) {
    const rawContent = process.env[envKey];

    if (!rawContent) continue; // ENV var not set — skip

    if (!validateCookieContent(rawContent)) {
      console.warn(`[ENV] ⚠️  ${envKey} is set but content is invalid (not Netscape format) — skipping`);
      continue;
    }

    const filePath = path.join(COOKIES_DIR, platforms[platform].cookiesFile);
    try {
      // Normalise line endings before writing
      const normalized = rawContent.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
      fs.writeFileSync(filePath, normalized, { encoding: "utf8" });

      const entryCount = countCookieEntries(normalized);
      console.log(`[ENV] ✅ ${platform} cookies loaded (${entryCount} entries) → ${path.basename(filePath)}`);
      loadedEnvCookiesCount++;
    } catch (err) {
      console.error(`[ENV] ❌ Failed to write ${platform} cookies: ${err.message}`);
    }
  }

  if (loadedEnvCookiesCount === 0) {
    console.log("[ENV] No cookie ENV vars found.");
  } else {
    console.log(`[ENV] ${loadedEnvCookiesCount} cookie file(s) written from ENV variables`);
  }

  // ── Scan disk for cookie files (catches both ENV-loaded and manually placed) ──
  const cookiePlatforms = Object.keys(platforms)
    .filter(p => {
      const f = path.join(COOKIES_DIR, platforms[p].cookiesFile);
      try {
        if (!fs.existsSync(f)) return false;
        const content = fs.readFileSync(f, "utf8");
        return validateCookieContent(content);
      } catch (_) { return false; }
    });

  if (cookiePlatforms.length > 0) {
    console.log(`[ENV] Found ${cookiePlatforms.length} valid cookie file(s) on disk: [${cookiePlatforms.join(", ")}]`);
  } else {
    console.log("[ENV] No valid cookie files found on disk.");
  }

  console.log(`[ENV] Summary — Proxy: ${proxyReady ? "ON" : "OFF"} | Cookie platforms: [${cookiePlatforms.join(", ") || "none"}]`);

  return {
    defaults,
    platforms,
    proxies,
    proxyReady,
    cookiesDir: COOKIES_DIR,
    cookiePlatforms,
  };
}

module.exports = { loadEnv };
