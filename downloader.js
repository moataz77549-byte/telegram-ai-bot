const { spawn, execSync } = require("child_process");
const path = require("path");
const fs = require("fs");

const defaults = require("./config/defaults");
const platforms = require("./config/platforms");
const loadProxies = require("./config/proxies");

const TEMP_DIR = path.join(__dirname, "temp");
const COOKIES_DIR = path.resolve(process.env.COOKIES_DIR || path.join(__dirname, "cookies"));

if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

function validateDependencies() {
  const results = { ytdlp: false, ffmpeg: false, ffprobe: false, ytdlpVersion: null, ffmpegVersion: null };
  try {
    results.ytdlpVersion = execSync("yt-dlp --version", { timeout: 5000 }).toString().trim();
    results.ytdlp = true;
  } catch (_) {
    console.error("[STARTUP] ❌ yt-dlp is NOT installed or not in PATH");
  }
  try {
    const out = execSync("ffmpeg -version", { timeout: 5000 }).toString();
    results.ffmpegVersion = (out.match(/ffmpeg version ([\S]+)/) || [])[1] || "unknown";
    results.ffmpeg = true;
  } catch (_) {
    console.error("[STARTUP] ❌ ffmpeg is NOT installed or not in PATH");
  }
  try {
    execSync("ffprobe -version", { timeout: 5000 });
    results.ffprobe = true;
  } catch (_) {
    console.error("[STARTUP] ❌ ffprobe is NOT installed or not in PATH");
  }
  if (results.ytdlp) console.log(`[STARTUP] ✅ yt-dlp ${results.ytdlpVersion}`);
  if (results.ffmpeg) console.log(`[STARTUP] ✅ ffmpeg ${results.ffmpegVersion}`);
  if (results.ffprobe) console.log(`[STARTUP] ✅ ffprobe OK`);
  return results;
}

// ─────────────────────────────────────────
// Anti-ban: User-Agent rotation
// ─────────────────────────────────────────
const USER_AGENTS = [
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0",
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36",
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15",
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0",
];

function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

// ─────────────────────────────────────────
// Anti-ban: Proxy rotation + validation
// ─────────────────────────────────────────
let proxyIndex = 0;
const proxyBlacklist = new Map(); // proxy URL → expiry timestamp (per-proxy temporary ban)
const PROXY_BLACKLIST_TTL_MS = 5 * 60 * 1000; // 5 minutes per-proxy blacklist duration

/**
 * Temporarily blacklist a specific proxy that caused a runtime connection failure.
 * Less aggressive than disableProxyRuntime — only affects the one bad proxy.
 */
function blacklistProxy(proxy, ttlMs = PROXY_BLACKLIST_TTL_MS) {
  if (!proxy) return;
  proxyBlacklist.set(proxy, Date.now() + ttlMs);
  console.warn(`[PROXY] Blacklisted for ${Math.floor(ttlMs / 1000)}s — ${proxy.split("@").pop()}`);
}

function getNextProxy() {
  const allProxies = loadProxies();
  if (allProxies.length === 0) return null;
  const now = Date.now();
  // Filter out temporarily blacklisted proxies
  const available = allProxies.filter(p => (proxyBlacklist.get(p) || 0) <= now);
  if (available.length === 0) {
    // All proxies are blacklisted — clear stale entries and retry with full list
    console.warn("[PROXY] ⚠️  All proxies temporarily blacklisted — clearing and retrying");
    proxyBlacklist.clear();
    const p = allProxies[proxyIndex % allProxies.length];
    proxyIndex = (proxyIndex + 1) % allProxies.length;
    return p;
  }
  const proxy = available[proxyIndex % available.length];
  proxyIndex = (proxyIndex + 1) % available.length;
  return proxy;
}

function hasProxy() { return loadProxies().length > 0; }

// ─────────────────────────────────────────
// Anti-ban: Adaptive delay
// Base delay + extra if recent error rate is high
// ─────────────────────────────────────────
let _metrics;
try { _metrics = require("./utils/metrics"); } catch (_) {}

async function antiBanDelay(platform) {
  let base = 1000 + Math.floor(Math.random() * 2000);

  if (_metrics) {
    const recentErrors = _metrics.getRecentErrorCount(platform, 5 * 60 * 1000);
    if (recentErrors >= 10) {
      base += 3000;
      console.log(`[ANTI-BAN] High error rate (${recentErrors}) for ${platform || "global"} — extended delay ${base}ms`);
    } else if (recentErrors >= 5) {
      base += 1500;
    }
  }

  await new Promise(r => setTimeout(r, base));
}

// ─────────────────────────────────────────
// Platform detection
// ─────────────────────────────────────────
function detectPlatform(url) {
  for (const [platformName, platformConfig] of Object.entries(platforms)) {
    if (new RegExp(platformConfig.domain, "i").test(url)) {
      return platformName;
    }
  }
  return null;
}

// ─────────────────────────────────────────
// Cookie helpers
// ─────────────────────────────────────────
function isValidCookieFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return false;
    const stat = fs.statSync(filePath);
    if (stat.size === 0) return false;
    const content = fs.readFileSync(filePath, "utf8");
    const validLines = content.split("\n").filter(line => {
      const t = line.trim();
      return t && !t.startsWith("#") && t.split("\t").length >= 7;
    });
    return validLines.length > 0;
  } catch (_) { return false; }
}

function getCookieFile(platform, silent = false) {
  if (!platform) {
    if (!silent) console.log("[COOKIES] No platform detected — skipping cookies");
    return null;
  }
  const platformConfig = platforms[platform];
  if (!platformConfig) {
    if (!silent) console.log(`[COOKIES] No platform config found for ${platform} — skipping cookies`);
    return null;
  }
  const file = path.join(COOKIES_DIR, platformConfig.cookiesFile);
  if (!fs.existsSync(file)) {
    if (!silent) console.log(`[COOKIES] Not found: ${platformConfig.cookiesFile}`);
    return null;
  }
  if (!isValidCookieFile(file)) {
    if (!silent) console.warn(`[COOKIES] Invalid file → skipped: ${platformConfig.cookiesFile}`);
    return null;
  }
  if (!silent) console.log(`[COOKIES] Using: ${platformConfig.cookiesFile}`);
  return file;
}

function getCookiesForUrl(url) {
  const platform = detectPlatform(url);
  return getCookieFile(platform, true);
}

// ─────────────────────────────────────────
// Format selection per quality
// ─────────────────────────────────────────
function getFormat(quality) {
  if (!defaults.featureFlags.qualitySelection) return defaults.ytDlpFlags[1]; // Fallback to default format if feature is off
  switch (quality) {
    case "audio":   return "bestaudio/best";
    case "360":   return "bestvideo[height<=360][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=360]+bestaudio/best[height<=360]/best";
    case "720":   return "bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best";
    case "1080":  return "bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best";
    case "best":  return "bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best";
    default:      return defaults.ytDlpFlags[1]; // Default from config
  }
}

// ─────────────────────────────────────────
// Build yt-dlp args
// ─────────────────────────────────────────
function buildArgs({ url, format, proxy, cookieFile, outputTemplate, isAudio, userAgent }) {
  const args = [
    url,
    "-f", format,
    "-o", outputTemplate,
    ...defaults.ytDlpFlags.filter(flag => !["-f", "--format"].includes(flag)), // Add default flags, but avoid duplicating format
    "--socket-timeout", (defaults.downloadTimeout / 1000).toString(),
    "--retries", defaults.retryCount.toString(),
    "--fragment-retries", defaults.retryCount.toString(),
    "--concurrent-fragments", defaults.queueConcurrency.toString(),
    "--user-agent", userAgent || getRandomUserAgent(),
  ];

  if (proxy) {
    args.push("--proxy", proxy);
  }

  if (cookieFile) {
    args.push("--cookies", cookieFile);
  }

  if (isAudio && defaults.featureFlags.audioOnly) {
    args.push(
      "-x", "--audio-format", "mp3", "--audio-quality", "0",
      "--embed-thumbnail",     // embed album-art thumbnail into MP3
    );
  } else if (!isAudio) {
    args.push(
      "--merge-output-format", "mp4",
      "--write-thumbnail",     // write thumbnail to disk alongside video
    );
  }

  return args;
}

// ─────────────────────────────────────────
// Main download function
// ─────────────────────────────────────────
async function downloadMedia(url, quality = "best", onProgress, onComplete, onError) {
  const platform = detectPlatform(url);
  const format = getFormat(quality);
  const outputFileName = `${Date.now()}_${Math.random().toString(36).substring(7)}`;
  const outputTemplate = path.join(TEMP_DIR, `${outputFileName}.%(ext)s`);
  const isAudio = quality === "audio";

  let currentProxy = getNextProxy();
  let cookieFile = getCookiesForUrl(url);

  const args = buildArgs({ url, format, proxy: currentProxy, cookieFile, outputTemplate, isAudio, userAgent: getRandomUserAgent() });

  console.log(`[DOWNLOAD] Starting download for ${url} with format ${format}`);
  if (currentProxy) console.log(`[DOWNLOAD] Using proxy: ${currentProxy.split("@").pop()}`);
  if (cookieFile) console.log(`[DOWNLOAD] Using cookies from: ${path.basename(cookieFile)}`);

  const ytDlp = spawn("yt-dlp", args);

  let downloadedBytes = 0;
  let totalBytes = 0;
  let lastProgress = 0;

  ytDlp.stdout.on("data", (data) => {
    const output = data.toString();
    // console.log(`yt-dlp: ${output}`); // For debugging yt-dlp output

    // Parse progress
    const progressMatch = output.match(/\s([0-9.]+)% of (~?[0-9.]+\w+) at/);
    if (progressMatch) {
      const progress = parseFloat(progressMatch[1]);
      const size = progressMatch[2];
      if (progress > lastProgress + 5 || progress === 100) { // Update every 5% or at 100%
        onProgress({ progress, size, status: "downloading" });
        lastProgress = progress;
      }
    }

    // Parse file size
    const sizeMatch = output.match(/Destination: .*? \[([0-9.]+\w+)\]/);
    if (sizeMatch && !totalBytes) {
      // This is a rough estimate, yt-dlp reports final size later
      // For now, we just log it.
    }
  });

  ytDlp.stderr.on("data", (data) => {
    const output = data.toString();
    console.error(`[YTDLP-ERR] ${output}`);
    // Check for proxy-related errors and blacklist if necessary
    if (currentProxy && (output.includes("Connection refused") || output.includes("Proxy Error"))) {
      blacklistProxy(currentProxy);
    }
  });

  ytDlp.on("close", async (code) => {
    if (code === 0) {
      // Find the actual downloaded file
      const files = fs.readdirSync(TEMP_DIR).filter(f => f.startsWith(outputFileName));
      if (files.length > 0) {
        const finalFilePath = path.join(TEMP_DIR, files[0]);
        const stats = fs.statSync(finalFilePath);
        if (stats.size > defaults.maxFileSize) {
          console.warn(`[DOWNLOAD] File ${finalFilePath} exceeds max size of ${defaults.maxFileSize / (1024 * 1024)}MB. Deleting.`);
          fs.unlinkSync(finalFilePath);
          onError("File too large");
          return;
        }
        onComplete(finalFilePath);
      } else {
        onError("Download completed but no file found.");
      }
    } else {
      onError(`yt-dlp exited with code ${code}`);
    }
    // Clean up temp files if any remain
    // This is a basic cleanup, a more robust solution would be a scheduled task
    fs.readdir(TEMP_DIR, (err, files) => {
      if (err) console.error("Error reading temp directory:", err);
      for (const file of files) {
        if (file.startsWith(outputFileName)) {
          fs.unlink(path.join(TEMP_DIR, file), err => {
            if (err) console.error("Error deleting temp file:", err);
          });
        }
      }
    });
  });

  ytDlp.on("error", (err) => {
    console.error(`[DOWNLOAD] Failed to start yt-dlp process: ${err.message}`);
    onError(`Failed to start downloader: ${err.message}`);
  });
}

module.exports = {
  validateDependencies,
  downloadMedia,
  getCookiesForUrl,
  detectPlatform,
  hasProxy,
  getNextProxy,
  blacklistProxy,
};
