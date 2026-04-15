const { spawn, execSync } = require('child_process');
const path = require('path');
const fs = require('fs');

const TEMP_DIR = path.join(__dirname, 'temp');
const COOKIES_DIR = path.resolve(process.env.COOKIES_DIR || path.join(__dirname, 'cookies'));
const MAX_SIZE_BYTES = 50 * 1024 * 1024; // 50 MB

if (!fs.existsSync(TEMP_DIR)) fs.mkdirSync(TEMP_DIR, { recursive: true });

function validateDependencies() {
  const results = { ytdlp: false, ffmpeg: false, ffprobe: false, ytdlpVersion: null, ffmpegVersion: null };
  try {
    results.ytdlpVersion = execSync('yt-dlp --version', { timeout: 5000 }).toString().trim();
    results.ytdlp = true;
  } catch (_) {
    console.error('[STARTUP] ❌ yt-dlp is NOT installed or not in PATH');
  }
  try {
    const out = execSync('ffmpeg -version', { timeout: 5000 }).toString();
    results.ffmpegVersion = (out.match(/ffmpeg version ([\S]+)/) || [])[1] || 'unknown';
    results.ffmpeg = true;
  } catch (_) {
    console.error('[STARTUP] ❌ ffmpeg is NOT installed or not in PATH');
  }
  try {
    execSync('ffprobe -version', { timeout: 5000 });
    results.ffprobe = true;
  } catch (_) {
    console.error('[STARTUP] ❌ ffprobe is NOT installed or not in PATH');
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
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:121.0) Gecko/20100101 Firefox/121.0',
  'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Safari/537.36',
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.2 Safari/605.1.15',
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/121.0.0.0 Safari/537.36 Edg/121.0.0.0',
];

function getRandomUserAgent() {
  return USER_AGENTS[Math.floor(Math.random() * USER_AGENTS.length)];
}

// ─────────────────────────────────────────
// Anti-ban: Proxy rotation + validation
// ─────────────────────────────────────────
let proxyIndex = 0;
let proxyDisabledRuntime = false; // set true if a nonnumeric-port error is detected at runtime
const proxyBlacklist     = new Map(); // proxy URL → expiry timestamp (per-proxy temporary ban)
const PROXY_BLACKLIST_TTL_MS = 5 * 60 * 1000; // 5 minutes per-proxy blacklist duration

/**
 * Temporarily blacklist a specific proxy that caused a runtime connection failure.
 * Less aggressive than disableProxyRuntime — only affects the one bad proxy.
 */
function blacklistProxy(proxy, ttlMs = PROXY_BLACKLIST_TTL_MS) {
  if (!proxy) return;
  proxyBlacklist.set(proxy, Date.now() + ttlMs);
  console.warn(`[PROXY] Blacklisted for ${Math.floor(ttlMs / 1000)}s — ${proxy.split('@').pop()}`);
}

/**
 * Validate a single proxy URL.
 * Rejects:
 *  - empty strings
 *  - URLs containing placeholder words (port, username, password, ip, host, example, user, pass)
 *  - URLs whose port component is not a valid number (1-65535)
 */
function validateProxy(proxyUrl) {
  if (!proxyUrl || typeof proxyUrl !== 'string') return false;
  const s = proxyUrl.trim();
  if (!s) return false;

  // Reject obvious placeholders
  if (/\b(port|username|password|user|pass|host|example)\b/i.test(s)) {
    console.warn(`[PROXY] ⚠️  Rejected placeholder proxy: ${s.replace(/\/\/.*@/, '//***@')}`);
    return false;
  }

  // Parse URL to extract port
  try {
    // Ensure there's a scheme so new URL() works
    const urlStr = /^https?:\/\//i.test(s) ? s : `http://${s}`;
    const parsed = new URL(urlStr);

    if (parsed.port) {
      if (!/^\d+$/.test(parsed.port)) {
        console.warn(`[PROXY] ⚠️  Rejected non-numeric port "${parsed.port}" in: ${s.replace(/\/\/.*@/, '//***@')}`);
        return false;
      }
      const portNum = parseInt(parsed.port, 10);
      if (portNum < 1 || portNum > 65535) {
        console.warn(`[PROXY] ⚠️  Rejected out-of-range port ${portNum}`);
        return false;
      }
    }

    return true;
  } catch (_) {
    console.warn(`[PROXY] ⚠️  Rejected malformed proxy URL: ${s.replace(/\/\/.*@/, '//***@')}`);
    return false;
  }
}

function getProxyList() {
  if (proxyDisabledRuntime) return [];
  const raw = (process.env.PROXY_URL || '').trim();
  if (!raw) return [];
  const all = raw.split(',').map(p => p.trim()).filter(p => p.length > 0);
  const valid = all.filter(validateProxy);
  if (all.length > 0 && valid.length === 0) {
    console.warn('[PROXY] ⚠️  All proxy entries are invalid — proxy disabled.');
  }
  return valid;
}

function getNextProxy() {
  const proxies = getProxyList();
  if (proxies.length === 0) return null;
  const now = Date.now();
  // Filter out temporarily blacklisted proxies
  const available = proxies.filter(p => (proxyBlacklist.get(p) || 0) <= now);
  if (available.length === 0) {
    // All proxies are blacklisted — clear stale entries and retry with full list
    console.warn('[PROXY] ⚠️  All proxies temporarily blacklisted — clearing and retrying');
    proxyBlacklist.clear();
    const p = proxies[proxyIndex % proxies.length];
    proxyIndex = (proxyIndex + 1) % proxies.length;
    return p;
  }
  const proxy = available[proxyIndex % available.length];
  proxyIndex  = (proxyIndex + 1) % available.length;
  return proxy;
}

function hasProxy() { return getProxyList().length > 0; }

/**
 * Called when a nonnumeric-port (or similar proxy config) error is detected at runtime.
 * Disables ALL proxy stages for the lifetime of this process.
 */
function disableProxyRuntime(reason) {
  if (!proxyDisabledRuntime) {
    proxyDisabledRuntime = true;
    console.error(`[PROXY] ❌ Disabled permanently — ${reason}`);
  }
}

// ─────────────────────────────────────────
// Anti-ban: Adaptive delay
// Base delay + extra if recent error rate is high
// ─────────────────────────────────────────
let _metrics;
try { _metrics = require('./utils/metrics'); } catch (_) {}

async function antiBanDelay(platform) {
  let base = 1000 + Math.floor(Math.random() * 2000);

  if (_metrics) {
    const recentErrors = _metrics.getRecentErrorCount(platform, 5 * 60 * 1000);
    if (recentErrors >= 10) {
      base += 3000;
      console.log(`[ANTI-BAN] High error rate (${recentErrors}) for ${platform || 'global'} — extended delay ${base}ms`);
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
  if (/youtube\.com|youtu\.be/i.test(url)) return 'youtube';
  if (/tiktok\.com/i.test(url)) return 'tiktok';
  if (/instagram\.com/i.test(url)) return 'instagram';
  if (/facebook\.com|fb\.watch/i.test(url)) return 'facebook';
  if (/twitter\.com|x\.com/i.test(url)) return 'twitter';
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
    const content = fs.readFileSync(filePath, 'utf8');
    const validLines = content.split('\n').filter(line => {
      const t = line.trim();
      return t && !t.startsWith('#') && t.split('\t').length >= 7;
    });
    return validLines.length > 0;
  } catch (_) { return false; }
}

function getCookieFile(platform, silent = false) {
  if (!platform) {
    if (!silent) console.log('[COOKIES] No platform detected — skipping cookies');
    return null;
  }
  const file = path.join(COOKIES_DIR, `${platform}.txt`);
  if (!fs.existsSync(file)) {
    if (!silent) console.log(`[COOKIES] Not found: ${platform}.txt`);
    return null;
  }
  if (!isValidCookieFile(file)) {
    if (!silent) console.warn(`[COOKIES] Invalid file → skipped: ${platform}.txt`);
    return null;
  }
  if (!silent) console.log(`[COOKIES] Using: ${platform}.txt`);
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
  switch (quality) {
    case 'audio': return 'bestaudio/best';
    case '360':   return 'bestvideo[height<=360][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=360]+bestaudio/best[height<=360]/best';
    case '720':   return 'bestvideo[height<=720][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=720]+bestaudio/best[height<=720]/best';
    case '1080':  return 'bestvideo[height<=1080][ext=mp4]+bestaudio[ext=m4a]/bestvideo[height<=1080]+bestaudio/best[height<=1080]/best';
    case 'best':  return 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best';
    default:      return 'bestvideo[ext=mp4]+bestaudio[ext=m4a]/bestvideo+bestaudio/best';
  }
}

// ─────────────────────────────────────────
// Build yt-dlp args
// ─────────────────────────────────────────
function buildArgs({ url, format, proxy, cookieFile, outputTemplate, isAudio, userAgent }) {
  const args = [
    url,
    '-f', format,
    '-o', outputTemplate,
    '--no-playlist',
    '--socket-timeout', '30',
    '--retries', '5',
    '--fragment-retries', '5',
    '--concurrent-fragments', '5',
    '--http-chunk-size', '10M',
    '--buffer-size', '16K',
    '--no-part',
    '--newline',
    '--progress',
    '--user-agent', userAgent || getRandomUserAgent(),
    '--add-metadata',
  ];

  if (isAudio) {
    args.push(
      '-x', '--audio-format', 'mp3', '--audio-quality', '0',
      '--embed-thumbnail',     // embed album-art thumbnail into MP3
    );
  } else {
    args.push(
      '--merge-output-format', 'mp4',
      '--write-thumbnail',     // write thumbnail to disk alongside video
      '--convert-thumbnails', 'jpg', // normalise webp → jpg for Telegram compat
    );
  }

  if (proxy) args.push('--proxy', proxy);
  if (cookieFile) args.push('--cookies', cookieFile);

  return args;
}

// ─────────────────────────────────────────
// Progress bar builder
// ─────────────────────────────────────────
function buildProgressBar(percent, width = 20) {
  const clamped = Math.max(0, Math.min(100, percent || 0));
  const filled = Math.round((clamped / 100) * width);
  const empty  = width - filled;
  return '█'.repeat(filled) + '░'.repeat(empty);
}

const ISLAMIC_MESSAGES = [
  '✨ سبحان الله وبحمده، سبحان الله العظيم',
  '✨ اللهم صلِّ وسلم على نبينا محمد ﷺ',
  '✨ لا حول ولا قوة إلا بالله العلي العظيم',
  '✨ استغفر الله العظيم وأتوب إليه',
  '✨ سبحان الله والحمد لله ولا إله إلا الله والله أكبر',
  '✨ اللهم إني أسألك العفو والعافية',
  '✨ ربِّ اشرح لي صدري ويسّر لي أمري',
  '✨ حسبنا الله ونعم الوكيل',
  '✨ لا إله إلا أنت سبحانك إني كنت من الظالمين',
  '✨ اللهم لك الحمد حتى ترضى ولك الحمد إذا رضيت',
];

function getIslamicMessage(seed) {
  return ISLAMIC_MESSAGES[seed % ISLAMIC_MESSAGES.length];
}

function formatProgressMessage(serverLabel, info, platformTag, islamicIdx) {
  const pct = info.percent || 0;
  const bar = buildProgressBar(pct);
  const speedLine = info.speed ? `⚡ السرعة: ${info.speed}` : '';
  const etaLine   = info.eta   ? `⏳ المتبقي: ${info.eta}` : '';
  const islamic   = getIslamicMessage(islamicIdx);

  let text = `📥 *جاري التحميل عبر ${serverLabel}*\n\n\`[${bar}]\` ${pct.toFixed(0)}%`;
  if (speedLine || etaLine) text += '\n';
  if (speedLine) text += `\n${speedLine}`;
  if (etaLine)   text += `\n${etaLine}`;
  text += `\n\n${islamic}`;
  if (platformTag) text += `\n\n📌 ${platformTag}`;
  return text;
}

// ─────────────────────────────────────────
// Run yt-dlp subprocess
// onProgress({ percent, speed, eta }) called at most every 2.5s
// Rejects with an Error that carries a .rawStderr property for proxy-error detection
// ─────────────────────────────────────────
function runYtdlp(args, onProgress = null, timeoutMs = 300000) {
  return new Promise((resolve, reject) => {
    let proc;
    try {
      proc = spawn('yt-dlp', args);
    } catch (err) {
      return reject(new Error('yt-dlp لم يتم تثبيته'));
    }

    let stdout = '';
    let stderr = '';
    let lastProgressCall = 0;

    const parseProgress = (chunk) => {
      if (!onProgress) return;
      const lines = chunk.split('\n');
      for (const line of lines) {
        const match = line.match(/\[download\]\s+(\d+\.?\d*)%/);
        if (match) {
          const percent = parseFloat(match[1]);
          const now = Date.now();
          if (now - lastProgressCall >= 2500) {
            lastProgressCall = now;
            const speedMatch = line.match(/at\s+([\d.]+\s*\w+\/s)/i);
            const etaMatch   = line.match(/ETA\s+([\d:]+)/i);
            const info = {
              percent,
              speed: speedMatch ? speedMatch[1] : null,
              eta:   etaMatch   ? etaMatch[1]   : null,
            };
            try { onProgress(info); } catch (_) {}
          }
        }
      }
    };

    proc.stdout.on('data', d => {
      const chunk = d.toString();
      stdout += chunk;
      parseProgress(chunk);
    });

    proc.stderr.on('data', d => {
      const chunk = d.toString();
      stderr += chunk;
      parseProgress(chunk);
    });

    const timeout = setTimeout(() => {
      proc.kill('SIGTERM');
      setTimeout(() => { try { proc.kill('SIGKILL'); } catch (_) {} }, 5000);
      reject(new Error(`⏱ انتهت مهلة التحميل (${Math.floor(timeoutMs / 1000)} ثانية)`));
    }, timeoutMs);

    proc.on('close', code => {
      clearTimeout(timeout);
      if (code === 0) {
        resolve(stdout);
      } else {
        const stderrTail = (stderr || '').trim().split('\n').slice(-10).join('\n');
        console.error(`[YT-DLP] Exit code ${code} — last 10 stderr lines:\n${stderrTail}`);
        const err = new Error(classifyError(stderr));
        err.rawStderr = stderr;
        err.exitCode = code;
        reject(err);
      }
    });

    proc.on('error', err => {
      clearTimeout(timeout);
      if (err.code === 'ENOENT') reject(new Error('yt-dlp غير مثبت على الخادم'));
      else reject(err);
    });
  });
}

// ─────────────────────────────────────────
// Classify yt-dlp stderr into Arabic user message
// ─────────────────────────────────────────
// Errors that indicate a broken proxy config — triggers runtime disable
const PROXY_CONFIG_ERROR_PATTERNS = [
  /nonnumeric port/i,
  /invalid proxy/i,
  /cannot connect to proxy/i,
  /proxy.*refused/i,
  /proxyerror/i,
];

function isProxyConfigError(stderr) {
  return PROXY_CONFIG_ERROR_PATTERNS.some(p => p.test(stderr || ''));
}

function classifyError(stderr) {
  if (!stderr) return '❌ خطأ غير معروف';
  const s = stderr.toLowerCase();
  if (/nonnumeric port/i.test(s))                       return '⚙️ إعداد البروكسي خاطئ (nonnumeric port)';
  if (/private video/i.test(s))                         return '🔒 الفيديو خاص ولا يمكن تحميله';
  if (/video unavailable|not available/i.test(s))       return '🌍 الفيديو غير متاح في منطقتك';
  if (/this video is age.restricted/i.test(s))          return '🔞 الفيديو مقيد بالعمر — استخدم cookies';
  if (/login required|sign in|not.*logged in/i.test(s)) return '🍪 يتطلب تسجيل دخول — أضف cookies';
  if (/members.only/i.test(s))                          return '👥 الفيديو للأعضاء فقط';
  if (/copyright/i.test(s))                             return '⚖️ الفيديو محجوب بسبب حقوق الملكية';
  if (/unsupported url/i.test(s))                       return '❌ الرابط غير مدعوم';
  if (/unable to extract/i.test(s))                     return '⚠️ تعذّر استخراج الفيديو';
  if (/http error 429/i.test(s))                        return '🚫 طلبات كثيرة — انتظر قليلاً';
  if (/http error 403/i.test(s))                        return '🚫 الوصول مرفوض (403) — جرّب مع proxy';
  if (/http error 404/i.test(s))                        return '🔍 الفيديو غير موجود (404)';
  if (/http error 410/i.test(s))                        return '🗑️ تم حذف الفيديو (410)';
  if (/no video formats found/i.test(s))                return '⚠️ لم يتم العثور على صيغ فيديو';
  if (/geo.?restrict|country/i.test(s))                 return '🌍 الفيديو محظور في هذه المنطقة';
  if (/network.?error|connection.?reset|ECONNRESET/i.test(s)) return '🌐 خطأ في الشبكة — حاول مرة أخرى';
  if (/timed?\s*out|ETIMEDOUT/i.test(s))                return '⏱ انتهت المهلة — حاول مرة أخرى';
  if (/ffmpeg.*not found|ffprobe.*not found/i.test(s))  return '⚙️ ffmpeg غير مثبت على الخادم';
  if (/no.*js.*runtime|deno/i.test(s) && /error/i.test(s)) return '⚠️ خطأ في استخراج الفيديو — جاري المحاولة';
  const errorLines = stderr.trim().split('\n').filter(l => /error/i.test(l) && !l.startsWith('WARNING'));
  if (errorLines.length > 0) return `❌ فشل التحميل: ${errorLines[errorLines.length - 1].substring(0, 150)}`;
  const lines = stderr.trim().split('\n').filter(l => l.trim());
  return `❌ فشل التحميل: ${(lines[lines.length - 1] || '').substring(0, 150)}`;
}

// ─────────────────────────────────────────
// Find downloaded file by job prefix
// ─────────────────────────────────────────
const VIDEO_EXTS   = new Set(['.mp4', '.mkv', '.webm', '.avi', '.mov', '.flv', '.m4v']);
const THUMB_EXTS   = new Set(['.jpg', '.jpeg', '.png', '.webp']);
const AUDIO_EXTS   = new Set(['.mp3', '.m4a', '.ogg', '.opus', '.aac', '.wav']);

function findDownloadedFile(jobId) {
  try {
    const files = fs.readdirSync(TEMP_DIR)
      .filter(f => f.startsWith(jobId))
      .map(f => ({ full: path.join(TEMP_DIR, f), ext: path.extname(f).toLowerCase() }));

    // Prefer actual media file (video or audio) over thumbnails
    const media = files.find(f => VIDEO_EXTS.has(f.ext) || AUDIO_EXTS.has(f.ext));
    if (media) return media.full;

    // Fall back to any file with the job prefix
    return files.length > 0 ? files[0].full : null;
  } catch (_) { return null; }
}

function findThumbnailFile(jobId) {
  try {
    const files = fs.readdirSync(TEMP_DIR)
      .filter(f => f.startsWith(jobId))
      .map(f => ({ full: path.join(TEMP_DIR, f), ext: path.extname(f).toLowerCase() }));
    const thumb = files.find(f => THUMB_EXTS.has(f.ext));
    return thumb ? thumb.full : null;
  } catch (_) { return null; }
}

// ─────────────────────────────────────────
// Compress video with ffmpeg (when > 50MB)
// ─────────────────────────────────────────
async function compressVideo(inputPath) {
  const ext  = path.extname(inputPath);
  const base = inputPath.slice(0, -ext.length);
  const outputPath = `${base}_compressed.mp4`;

  return new Promise((resolve, reject) => {
    const args = [
      '-i', inputPath,
      '-vf', 'scale=-2:720',
      '-c:v', 'libx264', '-crf', '28', '-preset', 'fast',
      '-c:a', 'aac', '-b:a', '128k',
      '-y', outputPath,
    ];

    const proc = spawn('ffmpeg', args);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });

    const timeout = setTimeout(() => { proc.kill('SIGTERM'); reject(new Error('ffmpeg timeout')); }, 180000);

    proc.on('close', code => {
      clearTimeout(timeout);
      if (code === 0 && fs.existsSync(outputPath)) resolve(outputPath);
      else reject(new Error('ffmpeg compression failed'));
    });
    proc.on('error', err => { clearTimeout(timeout); reject(err); });
  });
}

// ─────────────────────────────────────────
// Trim video/audio with ffmpeg
//
// startTime / endTime: "HH:MM:SS" or "MM:SS" or seconds as string
// Tries stream copy first (fast), falls back to re-encode.
// ─────────────────────────────────────────
async function trimVideo(inputPath, startTime, endTime) {
  const ext        = path.extname(inputPath) || '.mp4';
  const base       = inputPath.slice(0, -ext.length);
  const outputPath = `${base}_trimmed${ext}`;

  const runFfmpeg = (args) => new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    const timeout = setTimeout(() => { proc.kill('SIGTERM'); reject(new Error('ffmpeg trim timeout')); }, 120000);
    proc.on('close', code => {
      clearTimeout(timeout);
      if (code === 0 && fs.existsSync(outputPath)) resolve(outputPath);
      else reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-200)}`));
    });
    proc.on('error', err => { clearTimeout(timeout); reject(err); });
  });

  // Stage 1: stream copy (fast, no quality loss)
  try {
    return await runFfmpeg([
      '-i', inputPath,
      '-ss', startTime, '-to', endTime,
      '-c', 'copy',
      '-avoid_negative_ts', 'make_zero',
      '-y', outputPath,
    ]);
  } catch (_) {}

  // Stage 2: re-encode fallback
  return runFfmpeg([
    '-i', inputPath,
    '-ss', startTime, '-to', endTime,
    '-c:v', 'libx264', '-crf', '23', '-preset', 'fast',
    '-c:a', 'aac',
    '-y', outputPath,
  ]);
}

// ─────────────────────────────────────────
// Get video duration in seconds via ffprobe
// ─────────────────────────────────────────
function getVideoDuration(filePath) {
  return new Promise((resolve) => {
    const proc = spawn('ffprobe', [
      '-v', 'quiet',
      '-print_format', 'json',
      '-show_streams',
      filePath,
    ]);
    let stdout = '';
    proc.stdout.on('data', d => { stdout += d.toString(); });
    proc.on('close', () => {
      try {
        const data = JSON.parse(stdout);
        const stream = data.streams.find(s => s.codec_type === 'video') || data.streams[0];
        resolve(parseFloat(stream?.duration) || 0);
      } catch { resolve(0); }
    });
    proc.on('error', () => resolve(0));
  });
}

// ─────────────────────────────────────────
// Split a video into equal-length clips (for platform auto-split)
// Returns [{ path, index, total }] — caller is responsible for cleanup.
// ─────────────────────────────────────────
async function splitVideoIntoClips(inputPath, maxClipSecs, jobId) {
  const duration = await getVideoDuration(inputPath);
  if (!duration || duration <= 0) throw new Error('تعذر تحديد مدة الفيديو');

  const numClips = Math.ceil(duration / maxClipSecs);
  const clips    = [];

  for (let i = 0; i < numClips; i++) {
    const start   = i * maxClipSecs;
    const len     = Math.min(maxClipSecs, duration - start);
    const outPath = path.join(TEMP_DIR, `${jobId}_part${i + 1}.mp4`);

    await new Promise((resolve, reject) => {
      // Try fast stream-copy first; fall back to re-encode if copy fails
      const runCut = (extraArgs) => new Promise((res, rej) => {
        const proc = spawn('ffmpeg', [
          '-i', inputPath,
          '-ss', String(start),
          '-t',  String(len),
          ...extraArgs,
          '-avoid_negative_ts', 'make_zero',
          '-y', outPath,
        ]);
        let stderr = '';
        proc.stderr.on('data', d => { stderr += d.toString(); });
        const timer = setTimeout(() => { proc.kill('SIGTERM'); rej(new Error('ffmpeg split timeout')); }, 120000);
        proc.on('close', code => {
          clearTimeout(timer);
          if (code === 0 && fs.existsSync(outPath)) res();
          else rej(new Error(`ffmpeg exit ${code}: ${stderr.slice(-200)}`));
        });
        proc.on('error', err => { clearTimeout(timer); rej(err); });
      });

      runCut(['-c', 'copy'])
        .then(resolve)
        .catch(() => runCut(['-c:v', 'libx264', '-crf', '23', '-preset', 'fast', '-c:a', 'aac']).then(resolve).catch(reject));
    });

    clips.push({ path: outPath, index: i + 1, total: numClips });
  }

  return clips;
}

// ─────────────────────────────────────────
// Validate trim time string (HH:MM:SS / MM:SS / seconds)
// ─────────────────────────────────────────
function validateTime(str) {
  if (!str || typeof str !== 'string') return false;
  const s = str.trim();
  return /^\d+$/.test(s) ||             // plain seconds
         /^\d{1,2}:\d{2}$/.test(s) ||   // MM:SS
         /^\d{1,2}:\d{2}:\d{2}$/.test(s); // HH:MM:SS
}

// ─────────────────────────────────────────
// Fallback strategy definitions
// Each strategy uses a different yt-dlp approach tried in order.
// They are only activated after ALL primary stages (direct / proxy / cookies) fail.
// ─────────────────────────────────────────
const FALLBACK_STRATEGIES = [
  {
    // Strategy 1 — "generic-best"
    // Drop format requirements entirely; let yt-dlp pick whatever it can download.
    // Helps when the primary quality selector (e.g. bestvideo+bestaudio) has no match.
    id: 'generic-best',
    label: 'أفضل جودة متاحة',
    arabicLabel: 'سيرفر الطوارئ #1 🔴',
    buildArgs(url, outputTemplate, isAudio, cookieFile) {
      const args = [
        url,
        '-f', isAudio ? 'bestaudio/best' : 'best',
        '-o', outputTemplate,
        '--no-playlist',
        '--socket-timeout', '45',
        '--retries', '5',
        '--fragment-retries', '5',
        '--http-chunk-size', '10M',
        '--newline', '--progress',
        '--user-agent', getRandomUserAgent(),
        '--no-part',
      ];
      if (isAudio) {
        args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
      } else {
        args.push('--merge-output-format', 'mp4');
      }
      if (cookieFile) args.push('--cookies', cookieFile);
      return args;
    },
  },
  {
    id: 'compat',
    label: 'وضع التوافق',
    arabicLabel: 'سيرفر الطوارئ #2 🔴',
    buildArgs(url, outputTemplate, isAudio, cookieFile) {
      const args = [
        url,
        '-f', isAudio ? 'bestaudio/best' : 'bestvideo+bestaudio/best',
        '-o', outputTemplate,
        '--no-playlist',
        '--socket-timeout', '60',
        '--retries', '5',
        '--fragment-retries', '10',
        '--concurrent-fragments', '1',
        '--newline', '--progress',
        '--user-agent', getRandomUserAgent(),
        '--no-part',
        '--compat-options', 'no-youtube-unavailable-videos',
      ];
      if (isAudio) {
        args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
      } else {
        args.push('--merge-output-format', 'mp4');
      }
      if (cookieFile) args.push('--cookies', cookieFile);
      return args;
    },
  },
  {
    // Strategy 3 — "hls-stream"
    // Forces HLS/MPEGTS protocol selection.
    // Targets content served as live streams or adaptive HLS manifests
    // that fail when yt-dlp tries to download individual DASH segments.
    id: 'hls-stream',
    label: 'بروتوكول البث',
    arabicLabel: 'سيرفر الطوارئ #3 🔴',
    buildArgs(url, outputTemplate, isAudio, cookieFile) {
      const args = [
        url,
        '-f', 'best[protocol^=m3u8]/bestvideo[protocol^=m3u8]+bestaudio/best',
        '-o', outputTemplate,
        '--no-playlist',
        '--socket-timeout', '60',
        '--retries', '3',
        '--newline', '--progress',
        '--user-agent', getRandomUserAgent(),
        '--hls-use-mpegts',   // write as MPEG-TS chunks — works on broken HLS streams
        '--no-part',
      ];
      if (!isAudio) args.push('--merge-output-format', 'mp4');
      if (cookieFile) args.push('--cookies', cookieFile);
      return args;
    },
  },
  {
    // Strategy 4 — "generic-extractor"
    // Uses yt-dlp's built-in generic extractor as a last resort.
    // Works for sites not in yt-dlp's extractor database (e.g. video embedded in HTML).
    id: 'generic-extractor',
    label: 'المستخرج العام',
    arabicLabel: 'سيرفر الطوارئ #4 🔴',
    buildArgs(url, outputTemplate, isAudio, cookieFile) {
      const args = [
        url,
        '-f', 'best',
        '-o', outputTemplate,
        '--no-playlist',
        '--socket-timeout', '60',
        '--retries', '3',
        '--newline', '--progress',
        '--user-agent', getRandomUserAgent(),
        '--force-generic-extractor',
        '--no-part',
      ];
      if (isAudio) args.push('-x', '--audio-format', 'mp3', '--audio-quality', '0');
      if (cookieFile) args.push('--cookies', cookieFile);
      return args;
    },
  },
];

// ─────────────────────────────────────────
// Fallback download engine
// Runs FALLBACK_STRATEGIES in order.
// onStageChange(arabicLabel) is called before each strategy so bot.js can
// update the live status message with the current "server" number.
// ─────────────────────────────────────────
async function downloadFallback(url, quality, onProgress, onStageChange) {
  const platform    = detectPlatform(url);
  const cookieFile  = getCookieFile(platform);
  const isAudio     = quality === 'audio';
  const jobId       = `fb_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`;
  const outputTpl   = path.join(TEMP_DIR, `${jobId}_%(title).50s.%(ext)s`);

  let lastError;

  for (const strategy of FALLBACK_STRATEGIES) {
    // Notify bot UI which emergency server is being tried right now
    if (typeof onStageChange === 'function') {
      try { await onStageChange(strategy.arabicLabel); } catch (_) {}
    }

    console.log(`[FALLBACK] Trying strategy: ${strategy.id}`);
    await antiBanDelay(platform);

    const args = strategy.buildArgs(url, outputTpl, isAudio, cookieFile);

    try {
      await runYtdlp(args, onProgress);

      const filePath = findDownloadedFile(jobId);
      if (!filePath) throw new Error('الملف غير موجود بعد التحميل (fallback)');

      const size         = fs.statSync(filePath).size;
      const sizeMB       = (size / 1024 / 1024).toFixed(1);
      const thumbnailPath = isAudio ? null : findThumbnailFile(jobId);
      console.log(`[FALLBACK] ✅ ${strategy.id}: ${path.basename(filePath)} (${sizeMB}MB)${thumbnailPath ? ' + thumb' : ''}`);

      let finalPath = filePath;
      let finalSize = size;

      if (!isAudio && size > MAX_SIZE_BYTES) {
        try {
          finalPath = await compressVideo(filePath);
          cleanup(filePath);
          finalSize = fs.statSync(finalPath).size;
        } catch (_) {
          finalPath = filePath;
          finalSize = size;
        }
      }

      return {
        filePath: finalPath,
        size: finalSize,
        stage: `fallback:${strategy.id}`,
        platform,
        proxyUsed: false,
        cookiesUsed: !!cookieFile,
        thumbnailPath,
      };

    } catch (err) {
      console.error(`[FALLBACK] ${strategy.id} ❌: ${err.message}`);
      lastError = err;
      const partial = findDownloadedFile(jobId);
      if (partial) cleanup(partial);
      const partialThumb = findThumbnailFile(jobId);
      if (partialThumb) cleanup(partialThumb);
    }
  }

  throw lastError || new Error('❌ فشلت جميع سيرفرات الطوارئ');
}

// ─────────────────────────────────────────
// Main download function — 3-stage primary
// Direct+Cookies → Proxy+Cookies → Direct-bare
// ─────────────────────────────────────────
// onStageChange(arabicLabel) — optional callback fired before each stage so
// bot.js can display "جاري التحميل عبر سيرفر X" in real time.
async function download(url, quality = '720', onProgress = null, onStageChange = null) {
  const platform  = detectPlatform(url);
  const cookieFile = getCookieFile(platform);
  const isAudio   = quality === 'audio';
  const format    = getFormat(quality);
  const jobId     = `${Date.now()}_${Math.random().toString(36).substr(2, 8)}`;
  const outputTemplate = path.join(TEMP_DIR, `${jobId}_%(title).50s.%(ext)s`);

  const stages = [
    { num: 1, name: 'direct+cookies', arabicLabel: 'السيرفر الرئيسي 🟢',         proxyFn: () => null,           cookies: cookieFile, needsProxy: false },
    { num: 2, name: 'proxy+cookies',  arabicLabel: 'سيرفر بديل #1 🔵',           proxyFn: () => getNextProxy(),  cookies: cookieFile, needsProxy: true  },
    { num: 3, name: 'direct-bare',    arabicLabel: 'سيرفر بديل #2 🔵',           proxyFn: () => null,           cookies: null,       needsProxy: false },
  ].filter(s => {
    if (s.needsProxy && !hasProxy()) return false;
    if (s.name === 'direct-bare' && !cookieFile) return false;
    return true;
  });

  console.log(`[DOWNLOAD] Starting: ${url}`);
  console.log(`[DOWNLOAD] Quality: ${quality} | Platform: ${platform || 'unknown'} | Cookies: ${cookieFile ? path.basename(cookieFile) : 'none'} | Stages: ${stages.length}`);

  let lastError;

  for (const stage of stages) {
    const proxy = stage.proxyFn();
    console.log(`[DOWNLOAD] Stage ${stage.num}/${stages.length}: ${stage.name.toUpperCase()} | proxy:${proxy ? proxy.split('@').pop() : 'none'} | cookies:${stage.cookies ? 'on' : 'off'}`);

    // Notify bot UI which server is active before starting this stage
    if (typeof onStageChange === 'function') {
      try { await onStageChange(stage.arabicLabel); } catch (_) {}
    }

    await antiBanDelay(platform);

    const args = buildArgs({
      url, format,
      proxy,
      cookieFile: stage.cookies,
      outputTemplate,
      isAudio,
      userAgent: getRandomUserAgent(),
    });

    try {
      await runYtdlp(args, onProgress);

      const filePath = findDownloadedFile(jobId);
      if (!filePath) throw new Error('الملف غير موجود بعد التحميل');

      const size         = fs.statSync(filePath).size;
      const sizeMB       = (size / 1024 / 1024).toFixed(1);
      const thumbnailPath = isAudio ? null : findThumbnailFile(jobId);
      console.log(`[DOWNLOAD] ✅ Success via ${stage.name}: ${path.basename(filePath)} (${sizeMB}MB)${thumbnailPath ? ' + thumb' : ''}`);

      let finalPath = filePath;
      let finalSize = size;

      if (!isAudio && size > MAX_SIZE_BYTES) {
        console.log(`[DOWNLOAD] ${sizeMB}MB > 50MB — compressing...`);
        try {
          finalPath = await compressVideo(filePath);
          cleanup(filePath);
          finalSize = fs.statSync(finalPath).size;
          console.log(`[DOWNLOAD] Compressed → ${(finalSize / 1024 / 1024).toFixed(1)}MB`);
        } catch (compressErr) {
          console.error(`[DOWNLOAD] Compression failed: ${compressErr.message} — using original`);
          finalPath = filePath;
          finalSize = size;
        }
      }

      return { filePath: finalPath, size: finalSize, stage: stage.name, platform, proxyUsed: !!proxy, cookiesUsed: !!stage.cookies, thumbnailPath };

    } catch (err) {
      // ── Proxy config error (nonnumeric port etc.): disable all proxies globally ──
      if (isProxyConfigError(err.rawStderr || err.message)) {
        disableProxyRuntime(`nonnumeric port / bad proxy config detected at stage ${stage.num}`);
        console.log('[PROXY] Skipping all remaining proxy stages after config error.');
        const partial = findDownloadedFile(jobId);
        if (partial) cleanup(partial);
        const partialThumb = findThumbnailFile(jobId);
        if (partialThumb) cleanup(partialThumb);
        lastError = err;
        break; // exit stage loop — downloadWithRetry will retry direct-only
      }

      // ── Proxy connection error: blacklist only THIS proxy temporarily ──
      if (proxy && /proxy|403|429|timeout|connection.refused|ECONNREFUSED/i.test(err.message || '')) {
        blacklistProxy(proxy);
      }

      console.error(`[DOWNLOAD] Stage ${stage.num} ❌: ${err.message}`);
      lastError = err;
      const partial = findDownloadedFile(jobId);
      if (partial) cleanup(partial);
      const partialThumb = findThumbnailFile(jobId);
      if (partialThumb) cleanup(partialThumb);
    }
  }

  throw lastError || new Error('❌ فشلت جميع محاولات التحميل');
}

// ─────────────────────────────────────────
// Retry wrapper — up to 3 attempts
// ─────────────────────────────────────────
const PERMANENT_ERROR_PATTERNS = [
  /خاص/, /غير متاح/, /مقيد بالعمر/, /تسجيل دخول/,
  /للأعضاء فقط/, /حقوق الملكية/, /غير مدعوم/,
  /private video/i, /video unavailable/i, /age.restricted/i,
  /login required/i, /members.only/i, /copyright/i, /unsupported url/i,
];

function isPermanentError(msg) {
  return PERMANENT_ERROR_PATTERNS.some(p => p.test(msg));
}

// onProgress({ percent, speed, eta }) — throttled progress bar callback (from worker.js)
// onFallback()              — called once when all primary retries are exhausted
// onStageChange(label)      — called before every stage/strategy change so the
//                             bot can display "جاري التحميل عبر سيرفر X" live
//
// Exponential backoff between primary retries: 2s → 5s → 10s
// Each retry picks the next proxy in round-robin (getNextProxy advances on each call).
async function downloadWithRetry(url, quality = '720', maxAttempts = 3, onProgress = null, onFallback = null, onStageChange = null) {
  // Exponential backoff delays matching the "2s, 5s, 10s" spec
  const BACKOFF_MS = [2000, 5000, 10000];

  let lastError;

  // ── Phase 1: Primary stages (direct / proxy / proxy+cookies) with retries ──
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // When retrying, notify the UI so the user isn't staring at a stale message
    if (attempt > 1 && typeof onStageChange === 'function') {
      try { await onStageChange(`إعادة المحاولة #${attempt} عبر سيرفر مختلف ↺`); } catch (_) {}
    }

    try {
      const result = await download(url, quality, onProgress, onStageChange);
      if (attempt > 1) console.log(`[RETRY] ✅ Succeeded on attempt ${attempt}`);
      return result;
    } catch (err) {
      lastError = err;
      console.warn(`[RETRY] Attempt ${attempt}/${maxAttempts} failed: ${err.message}`);
      if (isPermanentError(err.message)) {
        console.log('[RETRY] Permanent error — skipping fallback');
        throw err;
      }
      if (attempt < maxAttempts) {
        const delay = BACKOFF_MS[attempt - 1] ?? 10000; // 2s, 5s, 10s
        console.log(`[RETRY] Exponential backoff: waiting ${delay / 1000}s before attempt ${attempt + 1}...`);
        await new Promise(r => setTimeout(r, delay));
      }
    }
  }

  // ── Phase 2: Fallback strategies — only for transient/recoverable errors ──
  // Permanent errors (private video, copyright, login required) are already
  // thrown above and never reach this point.
  console.log('[FALLBACK] All primary retries exhausted — activating fallback strategies...');

  // Notify bot UI once that we are switching to emergency servers
  if (typeof onFallback === 'function') {
    try { await onFallback(); } catch (_) {}
  }

  try {
    // Pass onStageChange so each fallback strategy updates the server label live
    const result = await downloadFallback(url, quality, onProgress, onStageChange);
    return result;
  } catch (fallbackErr) {
    console.error(`[FALLBACK] All strategies failed: ${fallbackErr.message}`);
    // Surface the original error to the user — it's usually more descriptive
    throw lastError || fallbackErr;
  }
}

// ─────────────────────────────────────────
// Cleanup temp file
// ─────────────────────────────────────────
function cleanup(filePath) {
  if (!filePath) return;
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
      console.log(`[DOWNLOAD] Cleaned: ${path.basename(filePath)}`);
    }
  } catch (e) {
    console.error(`[DOWNLOAD] Cleanup error: ${e.message}`);
  }
}

// ─────────────────────────────────────────
// Status helpers (used by bot.js)
// ─────────────────────────────────────────
function getProxyStatus() {
  if (proxyDisabledRuntime) return '🌐 Proxy: DISABLED (config error)';
  const count = getProxyList().length;
  if (count === 0) return '🌐 Proxy: OFF';
  if (count === 1) return '🌐 Proxy: ON';
  return `🌐 Proxy: ON (×${count})`;
}

function getCookiesStatus(platform) {
  return getCookieFile(platform, true) ? '🍪 Cookies: ON' : '🍪 Cookies: OFF';
}

const FORMAT_PRESETS = {
  reels:    { label: 'Reels / TikTok', emoji: '📱', width: 1080, height: 1920, maxSecs: 60,  aspect: '9:16' },
  facebook: { label: 'Facebook',       emoji: '📘', width: 1080, height: 1350, maxSecs: null, aspect: '4:5'  },
  whatsapp: { label: 'WhatsApp Status',emoji: '🟢', width: 1080, height: 1920, maxSecs: 30,  aspect: '9:16' },
  twitter:  { label: 'Twitter / X',    emoji: '🐦', width: 1280, height: 720,  maxSecs: 140, aspect: '16:9' },
};

async function formatVideo(inputPath, preset, jobId) {
  const outPath = path.join(TEMP_DIR, `${jobId}_formatted.mp4`);
  const { width, height, maxSecs } = preset;

  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:black`;

  const args = ['-i', inputPath];
  if (maxSecs) args.push('-t', String(maxSecs));
  args.push(
    '-vf', vf,
    '-c:v', 'libx264', '-crf', '23', '-preset', 'fast',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+faststart',
    '-y', outPath
  );

  return new Promise((resolve, reject) => {
    const proc = spawn('ffmpeg', args);
    let stderr = '';
    proc.stderr.on('data', d => { stderr += d.toString(); });
    const timer = setTimeout(() => { proc.kill('SIGTERM'); reject(new Error('ffmpeg format timeout')); }, 180000);
    proc.on('close', code => {
      clearTimeout(timer);
      if (code === 0 && fs.existsSync(outPath)) resolve(outPath);
      else reject(new Error(`ffmpeg format exit ${code}: ${stderr.slice(-300)}`));
    });
    proc.on('error', err => { clearTimeout(timer); reject(err); });
  });
}

module.exports = {
  download, downloadWithRetry, cleanup,
  detectPlatform, getProxyStatus, getCookiesStatus,
  getCookiesForUrl, isValidCookieFile,
  buildProgressBar, formatProgressMessage,
  validateTime, trimVideo,
  getVideoDuration, splitVideoIntoClips,
  validateDependencies,
  formatVideo, FORMAT_PRESETS,
};
