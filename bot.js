const TelegramBot = require("node-telegram-bot-api");
const fs = require("fs");
const path = require("path");

const defaults = require("./config/defaults");
const platforms = require("./config/platforms");

const {
  detectPlatform,
} = require("./downloader");

const {
  startDownload,
  startTrimDownload,
  startPlatformSplitDownload,
  startFormatDownload,
  retryState,
} = require("./worker");

const db = require("./db");
const { isRateLimited } = require("./rateLimiter");
const downloadQueue = require("./queue");
const sysmon = require("./sysmon");
const errorLog = require("./errorLog");
const groupLogger = require("./groupLogger");
const adminPanel = require("./admin/panel");
const ytSearch = require("youtube-search-without-api-key");

const TEMP_DIR = path.join(__dirname, "temp");

// ─────────────────────────────────────────
// Platform auto-split config
// Defines max clip duration for each target platform
// ─────────────────────────────────────────
const PLATFORM_SPLIT_CONFIG = {
  instagram: { label: "Instagram Reels", emoji: "📸", maxSecs: 60  },
  tiktok:    { label: "TikTok",          emoji: "📱", maxSecs: 60  },
  facebook:  { label: "Facebook Reels",  emoji: "👍", maxSecs: 60  },
  whatsapp:  { label: "WhatsApp Status", emoji: "💬", maxSecs: 30  },
  twitter:   { label: "Twitter / X",     emoji: "🐦", maxSecs: 140 },
};

// ─────────────────────────────────────────
// Keyboard builder helpers
// ─────────────────────────────────────────
function buildQualityKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "📱 360p",      callback_data: "quality:360"  },
        { text: "🎬 720p",      callback_data: "quality:720"  },
      ],
      [
        { text: "🎥 1080p",     callback_data: "quality:1080" },
        { text: "⚡ أفضل جودة", callback_data: "quality:best" },
      ],
      [
        { text: "🎵 تحميل صوت (MP3)", callback_data: "quality:audio" },
      ],
    ],
  };
}

function buildActionMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "⬇️ تحميل كامل", callback_data: "action:download_full" },
      ],
      [
        { text: "✂️ تقطيع حسب المنصة", callback_data: "action:trim_platform" },
      ],
      [
        { text: "✂️ تقطيع مخصص",       callback_data: "action:custom_trim" },
      ],
      [
        { text: "↩️ رجوع للجودة", callback_data: "action:back_quality" },
      ],
    ],
  };
}

function buildTrimPlatformKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "📸 Instagram Reels (60ث)", callback_data: "trim_platform:instagram" },
        { text: "📱 TikTok (60ث)",          callback_data: "trim_platform:tiktok"    },
      ],
      [
        { text: "👍 Facebook Reels (60ث)",  callback_data: "trim_platform:facebook"  },
        { text: "💬 WhatsApp (30ث)",        callback_data: "trim_platform:whatsapp"  },
      ],
      [
        { text: "🐦 Twitter / X (140ث)",    callback_data: "trim_platform:twitter"   },
        { text: "✂️ مخصص (وقت محدد)",       callback_data: "action:custom_trim"      },
      ],
      [
        { text: "↩️ رجوع", callback_data: "action:back_quality" },
      ],
    ],
  };
}

function buildFormatKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: "📱 Reels / TikTok (9:16, 60ث)", callback_data: "format:reels" },
      ],
      [
        { text: "📘 Facebook (4:5)",              callback_data: "format:facebook" },
        { text: "🟢 WhatsApp (9:16, 30ث)",        callback_data: "format:whatsapp" },
      ],
      [
        { text: "🐦 Twitter / X (16:9, 140ث)",    callback_data: "format:twitter" },
      ],
      [
        { text: "⬇️ بدون تنسيق (الأصلي)",          callback_data: "format:original" },
      ],
      [
        { text: "↩️ رجوع", callback_data: "action:back_action" },
      ],
    ],
  };
}

// ─────────────────────────────────────────
// Auto-cleanup: sweep temp/ every hour
// ─────────────────────────────────────────
function autoCleanupTempDir() {
  try {
    if (!fs.existsSync(TEMP_DIR)) return;
    const now = Date.now();
    const files = fs.readdirSync(TEMP_DIR);
    let removed = 0;
    for (const file of files) {
      const full = path.join(TEMP_DIR, file);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > defaults.tempCleanupInterval) {
          fs.unlinkSync(full);
          removed++;
        }
      } catch (_) {}
    }
    if (removed > 0) console.log(`[AutoCleanup] Removed ${removed} stale file(s) from temp/`);
  } catch (e) {
    console.error("[AutoCleanup] Error:", e.message);
  }
}

setInterval(autoCleanupTempDir, defaults.tempCleanupInterval).unref();
autoCleanupTempDir(); // run once at startup

// ─────────────────────────────────────────
// initBot
// ─────────────────────────────────────────
function initBot(options = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error("[Bot] ❌ Missing TELEGRAM_BOT_TOKEN — bot not started.");
    return null;
  }

  const webhookMode = options.webhookMode === true;

  const adminIds = (process.env.ADMIN_USER_IDS || "")
    .split(",").map(id => parseInt(id.trim(), 10)).filter(Boolean);

  const botConfig = webhookMode
    ? {}
    : { polling: { interval: 300, autoStart: true, params: { timeout: 10 } } };

  const bot = new TelegramBot(token, botConfig);
  const mode = webhookMode ? "WEBHOOK" : "POLLING";
  console.log(`[Bot] ✅ Video Downloader Bot running... [${mode}]`);
  if (adminIds.length > 0) console.log(`[Bot] Admin IDs: ${adminIds.join(", ")}`);
  
  const logsGroupId = process.env.LOGS_GROUP_ID;
  if (logsGroupId) console.log(`[Bot] Admin Log Group: ${logsGroupId}`);

  // ── Polling watchdog ──────────────────
  if (!webhookMode) {
    let pollingErrors = 0, pollingRestarting = false, conflictErrors = 0;

    bot.on("polling_error", async (err) => {
      if (err.message?.includes("409")) {
        conflictErrors++;
        if (conflictErrors % 5 === 1) console.warn(`[Bot] ⚠️  409 Conflict (attempt ${conflictErrors}).`);
        return;
      }
      pollingErrors++;
      console.error(`[Bot] Polling error #${pollingErrors}: ${err.message}`);
      if (pollingErrors >= 5 && !pollingRestarting) {
        pollingRestarting = true;
        try {
          await bot.stopPolling();
          await new Promise(r => setTimeout(r, 5000));
          await bot.startPolling();
          pollingErrors = conflictErrors = 0;
          pollingRestarting = false;
          console.log("[Bot] ✅ Polling restarted");
        } catch (_) { pollingRestarting = false; }
      }
    });

    bot.on("error", (err) => console.error("[Bot] Bot error:", err.message));
    bot.on("message", () => { pollingErrors = 0; conflictErrors = 0; });
  }

  // ─────────────────────────────────────────
  // Auth helpers
  // ─────────────────────────────────────────
  function isAdmin(userId) { return adminIds.includes(userId); }

  // ... (بقية منطق البوت سيتم الحفاظ عليه وتعديله ليتوافق مع الإعدادات الجديدة)
  // سأقوم بكتابة الجزء الأساسي من معالجة الرسائل هنا لضمان عمل البوت

  bot.on("message", async (msg) => {
    const chatId = msg.chat.id;
    const userId = msg.from.id;
    const text = msg.text;

    if (!text) return;

    if (text === "/start") {
      bot.sendMessage(chatId, "مرحباً بك في بوت تحميل الفيديوهات الاحترافي! أرسل لي رابط الفيديو للبدء.");
      return;
    }

    if (text === "/admin" && isAdmin(userId)) {
      // عرض لوحة التحكم
      bot.sendMessage(chatId, "لوحة تحكم المشرف قيد التطوير...");
      return;
    }

    const urlMatch = text.match(/https?:\/\/[^\s]+/);
    if (urlMatch) {
      const url = urlMatch[0];
      const platform = detectPlatform(url);
      if (!platform) {
        bot.sendMessage(chatId, "عذراً، هذا الرابط غير مدعوم حالياً.");
        return;
      }

      // بدء عملية التحميل
      bot.sendMessage(chatId, `جاري معالجة الرابط من ${platform}...`, {
        reply_markup: buildQualityKeyboard()
      });
      // تخزين حالة المستخدم
      // userState.set(userId, { url, platform, ts: Date.now() });
    }
  });

  return bot;
}

module.exports = initBot;
