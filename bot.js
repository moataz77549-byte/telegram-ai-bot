const TelegramBot = require('node-telegram-bot-api');
const fs   = require('fs');
const path = require('path');
const {
  detectPlatform,
  getProxyStatus, getCookiesStatus,
  buildProgressBar, validateTime,
} = require('./downloader');
const {
  startDownload,
  startTrimDownload,
  startPlatformSplitDownload,
  startFormatDownload,
  retryState,
} = require('./worker');
const db          = require('./db');
const { isRateLimited } = require('./rateLimiter');
const downloadQueue     = require('./queue');
const sysmon      = require('./sysmon');
const errorLog    = require('./errorLog');
const groupLogger = require('./groupLogger');
const adminPanel  = require('./admin/panel');
const ytSearch    = require('youtube-search-without-api-key');

const TEMP_DIR    = path.join(__dirname, 'temp');
const COOKIES_DIR = path.join(__dirname, 'cookies');

// ─────────────────────────────────────────
// Platform auto-split config
// Defines max clip duration for each target platform
// ─────────────────────────────────────────
const PLATFORM_SPLIT_CONFIG = {
  instagram: { label: 'Instagram Reels', emoji: '📸', maxSecs: 60  },
  tiktok:    { label: 'TikTok',          emoji: '📱', maxSecs: 60  },
  facebook:  { label: 'Facebook Reels',  emoji: '👍', maxSecs: 60  },
  whatsapp:  { label: 'WhatsApp Status', emoji: '💬', maxSecs: 30  },
  twitter:   { label: 'Twitter / X',     emoji: '🐦', maxSecs: 140 },
};

// ─────────────────────────────────────────
// Keyboard builder helpers
// ─────────────────────────────────────────
function buildQualityKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '📱 360p',      callback_data: 'quality:360'  },
        { text: '🎬 720p',      callback_data: 'quality:720'  },
      ],
      [
        { text: '🎥 1080p',     callback_data: 'quality:1080' },
        { text: '⚡ أفضل جودة', callback_data: 'quality:best' },
      ],
      [
        { text: '🎵 تحميل صوت (MP3)', callback_data: 'quality:audio' },
      ],
    ],
  };
}

function buildActionMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '⬇️ تحميل كامل', callback_data: 'action:download_full' },
      ],
      [
        { text: '✂️ تقطيع حسب المنصة', callback_data: 'action:trim_platform' },
      ],
      [
        { text: '✂️ تقطيع مخصص',       callback_data: 'action:custom_trim' },
      ],
      [
        { text: '↩️ رجوع للجودة', callback_data: 'action:back_quality' },
      ],
    ],
  };
}

function buildTrimPlatformKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '📸 Instagram Reels (60ث)', callback_data: 'trim_platform:instagram' },
        { text: '📱 TikTok (60ث)',          callback_data: 'trim_platform:tiktok'    },
      ],
      [
        { text: '👍 Facebook Reels (60ث)',  callback_data: 'trim_platform:facebook'  },
        { text: '💬 WhatsApp (30ث)',        callback_data: 'trim_platform:whatsapp'  },
      ],
      [
        { text: '🐦 Twitter / X (140ث)',    callback_data: 'trim_platform:twitter'   },
        { text: '✂️ مخصص (وقت محدد)',       callback_data: 'action:custom_trim'      },
      ],
      [
        { text: '↩️ رجوع', callback_data: 'action:back_quality' },
      ],
    ],
  };
}

function buildFormatKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '📱 Reels / TikTok (9:16, 60ث)', callback_data: 'format:reels' },
      ],
      [
        { text: '📘 Facebook (4:5)',              callback_data: 'format:facebook' },
        { text: '🟢 WhatsApp (9:16, 30ث)',        callback_data: 'format:whatsapp' },
      ],
      [
        { text: '🐦 Twitter / X (16:9, 140ث)',    callback_data: 'format:twitter' },
      ],
      [
        { text: '⬇️ بدون تنسيق (الأصلي)',          callback_data: 'format:original' },
      ],
      [
        { text: '↩️ رجوع', callback_data: 'action:back_action' },
      ],
    ],
  };
}

// ─────────────────────────────────────────
// Auto-cleanup: sweep temp/ every 30 min
// Delete files untouched for > 2 hours (crash leftovers)
// ─────────────────────────────────────────
const AUTO_CLEANUP_INTERVAL = 30 * 60 * 1000;  // 30 min
const STALE_FILE_AGE_MS     =  2 * 60 * 60 * 1000; // 2 hours

function autoCleanupTempDir() {
  try {
    if (!fs.existsSync(TEMP_DIR)) return;
    const now   = Date.now();
    const files = fs.readdirSync(TEMP_DIR);
    let removed = 0;
    for (const file of files) {
      const full = path.join(TEMP_DIR, file);
      try {
        const stat = fs.statSync(full);
        if (now - stat.mtimeMs > STALE_FILE_AGE_MS) {
          fs.unlinkSync(full);
          removed++;
        }
      } catch (_) {}
    }
    if (removed > 0) console.log(`[AutoCleanup] Removed ${removed} stale file(s) from temp/`);
  } catch (e) {
    console.error('[AutoCleanup] Error:', e.message);
  }
}

setInterval(autoCleanupTempDir, AUTO_CLEANUP_INTERVAL).unref();
autoCleanupTempDir(); // run once at startup

// Channel used for Telegram-side file storage (avoids re-uploading the same file)
const STORAGE_CHANNEL_ID = process.env.STORAGE_CHANNEL_ID || '-1003842905500';

const URL_REGEX = /https?:\/\/(www\.)?(youtube\.com|youtu\.be|tiktok\.com|instagram\.com|facebook\.com|fb\.watch|twitter\.com|x\.com)[^\s]*/i;

// Per-user state maps
const userState  = new Map(); // userId → { url, platform, username, isVip, quality?, ts }
const trimState  = new Map(); // userId → { url, platform, username, isVip, step, quality?, startTime?, ts }
// retryState is owned by worker.js and imported above — bot.js reads/deletes it for the retry callback
const adminState = new Map(); // adminId → { action: 'broadcast' }

// Clean stale state every 10 min (sweep all state maps)
setInterval(() => {
  const cutoff = Date.now() - 10 * 60 * 1000;
  for (const [k, v] of retryState.entries()) if (v.timestamp < cutoff) retryState.delete(k);
  for (const [k, v] of trimState.entries())  if (v.ts && v.ts < cutoff) trimState.delete(k);
  for (const [k, v] of userState.entries())  if (v.ts && v.ts < cutoff) userState.delete(k);
}, 10 * 60 * 1000);

// ─────────────────────────────────────────
// Global safety net — logs to both console and errorLog buffer
// ─────────────────────────────────────────
process.on('unhandledRejection', (reason) => {
  const msg = reason?.message || String(reason);
  console.error('[Bot] ⚠️  Unhandled rejection:', msg);
  errorLog.logError('[Global]', msg);
});
process.on('uncaughtException', (err) => {
  console.error('[Bot] ⚠️  Uncaught exception:', err.message);
  errorLog.logError('[Global]', err.message, err.stack?.split('\n')[1] || '');
});

// ─────────────────────────────────────────
// initBot
// ─────────────────────────────────────────
function initBot(options = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error('[Bot] ❌ Missing TELEGRAM_BOT_TOKEN — bot not started.');
    return null;
  }

  const webhookMode = options.webhookMode === true;

  const adminIds = (process.env.ADMIN_IDS || process.env.ALLOWED_USER_IDS || '')
    .split(',').map(id => parseInt(id.trim(), 10)).filter(Boolean);

  const botConfig = webhookMode
    ? {}
    : { polling: { interval: 300, autoStart: true, params: { timeout: 10 } } };

  const bot = new TelegramBot(token, botConfig);
  const mode = webhookMode ? 'WEBHOOK' : 'POLLING';
  console.log(`[Bot] ✅ Video Downloader Bot running... [${mode}]`);
  if (adminIds.length > 0) console.log(`[Bot] Admin IDs: ${adminIds.join(', ')}`);
  const groupId = process.env.ADMIN_GROUP_ID || '-1003759098246';
  console.log(`[Bot] Admin Log Group: ${groupId}`);

  // ── Polling watchdog ──────────────────
  if (!webhookMode) {
    let pollingErrors = 0, pollingRestarting = false, conflictErrors = 0;

    bot.on('polling_error', async (err) => {
      if (err.message?.includes('409')) {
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
          console.log('[Bot] ✅ Polling restarted');
        } catch (_) { pollingRestarting = false; }
      }
    });

    bot.on('error', (err) => console.error('[Bot] Bot error:', err.message));
    bot.on('message', () => { pollingErrors = 0; conflictErrors = 0; });
  }

  // ─────────────────────────────────────────
  // Auth helpers
  // ─────────────────────────────────────────
  /**
   * Check whether a given Telegram user is allowed to use the bot.
   *
   * If ALLOWED_USER_IDS is defined (comma separated list of numeric IDs),
   * only those users will be permitted. When undefined or empty, the bot
   * will permit all users by default. Set ALLOW_ALL=false to force
   * explicit whitelisting.
   *
   * @param {number} userId
   * @returns {boolean}
   */
  function isAllowed(userId) {
    const listRaw = process.env.ALLOWED_USER_IDS || '';
    const allowAll = (process.env.ALLOW_ALL || 'true').toLowerCase() !== 'false';
    const ids = listRaw.split(',').map(s => parseInt(s.trim(), 10)).filter(Boolean);
    if (ids.length === 0) return allowAll;
    return ids.includes(userId);
  }
  function isAdmin(userId) { return adminIds.includes(userId); }

  // ─────────────────────────────────────────
  // Admin panel builder
  // ─────────────────────────────────────────
  async function buildAdminPanel() {
    const [stats, dlEnabled] = await Promise.all([
      db.getStats(),
      db.getSetting('downloads_enabled'),
    ]);

    const dlStatus = dlEnabled === '1' ? '✅ مفعّل' : '❌ موقوف';
    const dlToggleLabel = dlEnabled === '1' ? '⏹ إيقاف التحميلات' : '▶️ تشغيل التحميلات';

    const text =
      `⚙️ *لوحة تحكم المشرف*\n\n` +
      `📥 التحميلات: ${dlStatus}\n` +
      `👥 المستخدمون: *${stats.uniqueUsers}*\n` +
      `📊 إجمالي التحميلات: *${stats.totalDownloads}*\n` +
      `✅ ناجح: *${stats.successCount}* | ❌ فاشل: *${stats.failedCount}*\n` +
      `⚡ من الكاش: *${stats.cacheHits}*\n` +
      `📡 رُفع للقناة: *${stats.channelUploads}*\n` +
      `👑 VIP: *${stats.vipCount}* | 🚫 محظور: *${stats.bannedCount}*\n` +
      `🏆 أكثر منصة: *${stats.topPlatform}*\n\n` +
      `_آخر تحديث: ${new Date().toLocaleTimeString('ar-SA')}_`;

    const keyboard = {
      inline_keyboard: [
        [
          { text: dlToggleLabel,          callback_data: 'admin:toggle_dl'      },
          { text: '🔄 تحديث',            callback_data: 'admin:refresh'         },
        ],
        [
          { text: '📢 بث رسالة',          callback_data: 'admin:broadcast'       },
          { text: '📊 إحصائيات',          callback_data: 'admin:stats'           },
        ],
        [
          { text: '👑 قائمة VIP',          callback_data: 'admin:vip_list'        },
          { text: '🚫 المحظورون',          callback_data: 'admin:ban_list'        },
        ],
        [
          { text: '💻 حالة النظام',        callback_data: 'admin:sysinfo'         },
          { text: '📋 سجل الأخطاء',       callback_data: 'admin:error_log'       },
        ],
        [
          { text: '🧹 تنظيف الكاش',       callback_data: 'admin:clear_cache'     },
          { text: '🍪 تحديث Cookies',     callback_data: 'admin:upload_cookies'  },
        ],
        [
          { text: '⚙️ إعدادات المميزات',   callback_data: 'admin:settings'        },
          { text: '👥 المستخدمون',         callback_data: 'admin:users:0'         },
        ],
        [
          { text: '📈 أداء المنصات',        callback_data: 'admin:metrics'         },
          { text: '🔍 بحث مستخدم',         callback_data: 'admin:search'          },
        ],
      ],
    };

    return { text, keyboard };
  }

  // ─────────────────────────────────────────
  // /start
  // ─────────────────────────────────────────
  bot.onText(/\/start/, async (msg) => {
    if (!isAllowed(msg.from.id)) return;

    // Detect first-time registration before upsert overwrites the record
    const existingUser = await db.getUserById(msg.from.id).catch(() => null);
    await db.upsertUser(msg.from.id, msg.from.username).catch(() => {});
    if (!existingUser) {
      groupLogger.logNewUser(bot, msg.from).catch(() => {});
    }

    try {
      await bot.sendMessage(msg.chat.id,
        `أهلا بكم في بوت التحميل المتنوع تمت برمجة هذا البوت بواسطة معتز العلقمي \n\n` +
        `للإشتراك في قناته : \n\n` +
        `https://t.me/M_A_De`,
        {
          reply_markup: {
            inline_keyboard: [
              [
                { text: 'YouTube 🔴',    callback_data: 'platform_info' },
                { text: 'Facebook 🔵',   callback_data: 'platform_info' },
              ],
              [
                { text: 'Instagram 📸',  callback_data: 'platform_info' },
                { text: 'TikTok 🎵',     callback_data: 'platform_info' },
              ],
              [
                { text: 'Twitter / X 🐦', callback_data: 'platform_info' },
              ],
            ],
          },
        }
      );
    } catch (e) { console.error('[Bot] /start error:', e.message); }
  });

  // ─────────────────────────────────────────
  // /help
  // ─────────────────────────────────────────
  bot.onText(/\/help/, async (msg) => {
    if (!isAllowed(msg.from.id)) return;
    try {
      await bot.sendMessage(msg.chat.id,
        `📖 *طريقة الاستخدام*\n\n` +
        `1️⃣ أرسل رابط الفيديو مباشرةً\n` +
        `2️⃣ اختر الجودة من الأزرار\n` +
        `3️⃣ يمكنك أيضاً اختيار ✂️ تقطيع لقص جزء منه\n\n` +
        `⚙️ *الأوامر:*\n` +
        `/download <رابط> — تحميل فيديو\n` +
        `/audio <رابط> — استخراج الصوت MP3\n` +
        `/stats — إحصائيات البوت\n\n` +
        `🔗 *المنصات:*\n` +
        `YouTube • TikTok • Instagram • Facebook • Twitter/X`,
        { parse_mode: 'Markdown' }
      );
    } catch (e) { console.error('[Bot] /help error:', e.message); }
  });

  // ─────────────────────────────────────────
  // /stats
  // ─────────────────────────────────────────
  bot.onText(/\/stats/, async (msg) => {
    if (!isAllowed(msg.from.id)) return;
    try {
      const s = await db.getStats();
      const successRate = s.successCount + s.failedCount > 0
        ? ((s.successCount / (s.successCount + s.failedCount)) * 100).toFixed(1)
        : '0.0';
      const topQualityLabel = s.topQuality === 'audio' ? 'MP3' : s.topQuality ? `${s.topQuality}p` : 'N/A';
      await bot.sendMessage(msg.chat.id,
        `📊 *إحصائيات البوت*\n\n` +
        `👥 المستخدمون: *${s.uniqueUsers}*\n` +
        `📥 إجمالي التحميلات: *${s.totalDownloads}*\n` +
        `✅ ناجح: *${s.successCount}*\n` +
        `❌ فاشل: *${s.failedCount}*\n` +
        `📈 معدل النجاح: *${successRate}%*\n` +
        `⚡ من الكاش: *${s.cacheHits}*\n` +
        `📡 رُفع للقناة: *${s.channelUploads}*\n\n` +
        `🏆 أكثر منصة: *${s.topPlatform || 'N/A'}*\n` +
        `🎥 أكثر جودة: *${topQualityLabel}*`,
        { parse_mode: 'Markdown' }
      );
    } catch (e) {
      console.error('[Bot] /stats error:', e.message);
      try { await bot.sendMessage(msg.chat.id, '⚠️ تعذّر تحميل الإحصائيات.'); } catch (_) {}
    }
  });

  // ─────────────────────────────────────────
  // /admin
  // ─────────────────────────────────────────
  bot.onText(/\/admin/, async (msg) => {
    if (!isAdmin(msg.from.id)) {
      try { await bot.sendMessage(msg.chat.id, '⛔ هذا الأمر للمشرفين فقط.'); } catch (_) {}
      return;
    }
    try {
      const { text, keyboard } = await buildAdminPanel();
      await bot.sendMessage(msg.chat.id, text, { parse_mode: 'Markdown', reply_markup: keyboard });
    } catch (e) { console.error('[Bot] /admin error:', e.message); }
  });

  // ─────────────────────────────────────────
  // /search — YouTube video search
  // Usage: /search <query>
  // ─────────────────────────────────────────
  bot.onText(/\/search(?:\s+(.+))?/, async (msg, match) => {
    if (!isAllowed(msg.from.id)) return;
    if (await db.isBanned(msg.from.id).catch(() => false)) {
      try { await bot.sendMessage(msg.chat.id, '🚫 أنت محظور.'); } catch (_) {}
      return;
    }

    const query = (match[1] || '').trim();
    if (!query) {
      try {
        await bot.sendMessage(msg.chat.id,
          `🔍 *البحث في YouTube*\n\nأرسل: \`/search <اسم الفيديو>\`\n_مثال: /search اغاني_`,
          { parse_mode: 'Markdown' }
        );
      } catch (_) {}
      return;
    }

    let statusMsg;
    try {
      statusMsg = await bot.sendMessage(msg.chat.id, `🔍 جاري البحث عن: *${query}*…`, { parse_mode: 'Markdown' });
    } catch (_) {}

    try {
      const limit = Number(process.env.YOUTUBE_SEARCH_LIMIT || 5);
      const videos = await ytSearch.search(query);
      const top = videos.slice(0, limit);

      if (!top.length) {
        try { await bot.sendMessage(msg.chat.id, '⚠️ لم يتم العثور على نتائج.'); } catch (_) {}
        return;
      }

      const rows = top.map((v, i) => {
        const dur   = v.duration_raw || '';
        const label = `${i + 1}. ${(v.title || '').substring(0, 50)}${dur ? ' (' + dur + ')' : ''}`;
        return [{ text: label, callback_data: `search:download:${v.id}` }];
      });

      const listText = top.map((v, i) =>
        `*${i + 1}.* ${(v.title || 'بدون عنوان').substring(0, 60)}` +
        (v.duration_raw ? ` _(${v.duration_raw})_` : '')
      ).join('\n');

      try {
        if (statusMsg) await bot.deleteMessage(msg.chat.id, statusMsg.message_id).catch(() => {});
        await bot.sendMessage(msg.chat.id,
          `🔍 نتائج البحث عن: *${query}*\n\n${listText}\n\nاضغط على الفيديو لتحميله:`,
          {
            parse_mode: 'Markdown',
            reply_markup: { inline_keyboard: rows },
          }
        );
      } catch (_) {}
    } catch (e) {
      console.error('[Bot] /search error:', e.message);
      try { await bot.sendMessage(msg.chat.id, `⚠️ فشل البحث: ${e.message}`); } catch (_) {}
    }
  });

  // ─────────────────────────────────────────
  // /addvip /removevip /viplist /ban /unban
  // ─────────────────────────────────────────
  bot.onText(/\/addvip\s+(\d+)/, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;
    const id = parseInt(match[1], 10);
    try {
      await db.setVip(id, true);
      await bot.sendMessage(msg.chat.id, `👑 تم منح VIP للمستخدم \`${id}\``, { parse_mode: 'Markdown' });
    } catch (e) { await bot.sendMessage(msg.chat.id, '⚠️ فشل: ' + e.message); }
  });

  bot.onText(/\/removevip\s+(\d+)/, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;
    const id = parseInt(match[1], 10);
    try {
      await db.setVip(id, false);
      await bot.sendMessage(msg.chat.id, `✅ تم إلغاء VIP للمستخدم \`${id}\``, { parse_mode: 'Markdown' });
    } catch (e) { await bot.sendMessage(msg.chat.id, '⚠️ فشل: ' + e.message); }
  });

  bot.onText(/\/viplist/, async (msg) => {
    if (!isAdmin(msg.from.id)) return;
    try {
      const list = await db.getVipList();
      if (list.length === 0) { await bot.sendMessage(msg.chat.id, '👑 لا يوجد مستخدمون VIP.'); return; }
      const lines = list.map(u => `• \`${u.user_id}\` — ${u.username || 'بدون اسم'}`).join('\n');
      await bot.sendMessage(msg.chat.id, `👑 *قائمة VIP (${list.length})*\n\n${lines}`, { parse_mode: 'Markdown' });
    } catch (e) { console.error('[Bot] /viplist error:', e.message); }
  });

  bot.onText(/\/ban\s+(\d+)/, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;
    const id = parseInt(match[1], 10);
    try {
      await db.setBanned(id, true);
      await bot.sendMessage(msg.chat.id, `🚫 تم حظر المستخدم \`${id}\``, { parse_mode: 'Markdown' });
    } catch (e) { await bot.sendMessage(msg.chat.id, '⚠️ فشل: ' + e.message); }
  });

  bot.onText(/\/unban\s+(\d+)/, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;
    const id = parseInt(match[1], 10);
    try {
      await db.setBanned(id, false);
      await bot.sendMessage(msg.chat.id, `✅ تم رفع الحظر عن \`${id}\``, { parse_mode: 'Markdown' });
    } catch (e) { await bot.sendMessage(msg.chat.id, '⚠️ فشل: ' + e.message); }
  });

  // ─────────────────────────────────────────
  // /send_to <user_id> — Targeted message to one user
  // Admin sends the command, then sends the content in the next message.
  // ─────────────────────────────────────────
  bot.onText(/\/send_to\s+(\d+)/, async (msg, match) => {
    if (!isAdmin(msg.from.id)) return;
    const targetId = parseInt(match[1], 10);
    const chatId   = msg.chat.id;

    const user = await db.getUserById(targetId).catch(() => null);
    if (!user) {
      try {
        await bot.sendMessage(chatId,
          `⚠️ المستخدم \`${targetId}\` غير موجود في قاعدة البيانات.\n\nيجب أن يكون قد أرسل /start للبوت من قبل.`,
          { parse_mode: 'Markdown' }
        );
      } catch (_) {}
      return;
    }

    adminState.set(msg.from.id, { action: 'send_to_content', targetId, targetUsername: user.username });
    try {
      await bot.sendMessage(chatId,
        `📨 *إرسال رسالة مستهدفة*\n\n` +
        `👤 المستخدم: \`${targetId}\`${user.username ? ` (@${user.username})` : ''}\n\n` +
        `أرسل الآن الرسالة التي تريد إيصالها إليه (نص، صورة، فيديو، ملف، صوت…).`,
        { parse_mode: 'Markdown' }
      );
    } catch (_) {}
  });

  // ─────────────────────────────────────────
  // /download <url>
  // ─────────────────────────────────────────
  bot.onText(/\/download (.+)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const { from } = msg;
    if (!isAllowed(from.id)) return;
    if (await db.isBanned(from.id).catch(() => false)) {
      try { await bot.sendMessage(chatId, '🚫 أنت محظور من استخدام هذا البوت.'); } catch (_) {}
      return;
    }
    const vip = await db.isVip(from.id).catch(() => false);
    if (!vip && isRateLimited(from.id)) {
      try { await bot.sendMessage(chatId, '⏱ أنت تتجاوز الحد المسموح. انتظر دقيقة.'); } catch (_) {}
      return;
    }
    await db.upsertUser(from.id, from.username).catch(() => {});
    await showTypeMenu(bot, chatId, from.id, from.username, match[1].trim(), vip);
  });

  // ─────────────────────────────────────────
  // /audio <url>
  // ─────────────────────────────────────────
  bot.onText(/\/audio (.+)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const { from } = msg;
    if (!isAllowed(from.id)) return;
    if (await db.isBanned(from.id).catch(() => false)) {
      try { await bot.sendMessage(chatId, '🚫 أنت محظور.'); } catch (_) {}
      return;
    }
    const vip = await db.isVip(from.id).catch(() => false);
    if (!vip && isRateLimited(from.id)) {
      try { await bot.sendMessage(chatId, '⏱ انتظر قليلاً.'); } catch (_) {}
      return;
    }
    await db.upsertUser(from.id, from.username).catch(() => {});
    await enqueueDownload(bot, chatId, from.id, from.username, match[1].trim(), 'audio', vip);
  });

  // ─────────────────────────────────────────
  // Document handler — admin cookie file upload
  // ─────────────────────────────────────────
  bot.on('message', async (msg) => {
    if (!msg.document) return;
    const { from } = msg;
    if (!isAdmin(from.id)) return;
    const st = adminState.get(from.id);
    if (!st || st.action !== 'upload_cookies') return;
    adminState.delete(from.id);
    await handleCookieUpload(bot, msg.chat.id, msg.document, st.platform);
  });

  // ─────────────────────────────────────────
  // Any-type admin state handler
  // Intercepts broadcast and send_to_content states before the text handler.
  // Accepts ANY message type: text, photo, video, document, audio, voice…
  // ─────────────────────────────────────────
  bot.on('message', async (msg) => {
    const { from } = msg;
    if (!from || !isAdmin(from.id)) return;
    const st = adminState.get(from.id);
    if (!st) return;
    const allowedStates = ['broadcast', 'send_to_content', 'admin_search'];
    if (!allowedStates.includes(st.action)) return;
    if (msg.text && msg.text.startsWith('/')) return; // let commands through

    adminState.delete(from.id);

    if (st.action === 'broadcast') {
      await handleBroadcast(bot, from.id, msg.chat.id, msg);
    } else if (st.action === 'send_to_content') {
      await handleSendTo(bot, msg.chat.id, st.targetId, st.targetUsername, msg);
    } else if (st.action === 'admin_search') {
      const rawId = (msg.text || '').trim();
      const uid   = parseInt(rawId, 10);
      if (isNaN(uid)) {
        try { await bot.sendMessage(msg.chat.id, '⚠️ يرجى إدخال رقم ID صالح.'); } catch (_) {}
        return;
      }
      await adminPanel.handleUser(bot, msg.chat.id, uid);
    }
  });

  // ─────────────────────────────────────────
  // Plain message handler
  // Handles: URLs, trim state machine
  // ─────────────────────────────────────────
  bot.on('message', async (msg) => {
    if (!msg.text || msg.text.startsWith('/')) return;
    const chatId = msg.chat.id;
    const { from } = msg;
    const text = msg.text.trim();

    if (!isAllowed(from.id)) return;

    if (await db.isBanned(from.id).catch(() => false)) {
      try { await bot.sendMessage(chatId, '🚫 أنت محظور.'); } catch (_) {}
      return;
    }

    const vip = await db.isVip(from.id).catch(() => false);
    if (!vip && isRateLimited(from.id)) {
      try { await bot.sendMessage(chatId, '⏱ انتظر قليلاً.'); } catch (_) {}
      return;
    }

    await db.upsertUser(from.id, from.username).catch(() => {});

    // ── Trim state machine ────────────────
    const ts = trimState.get(from.id);
    if (ts) {
      if (ts.step === 'trim_start') {
        if (!validateTime(text)) {
          try { await bot.sendMessage(chatId, '⚠️ صيغة الوقت غير صحيحة.\nأمثلة: `00:00:30` أو `1:30` أو `90`', { parse_mode: 'Markdown' }); } catch (_) {}
          return;
        }
        trimState.set(from.id, { ...ts, step: 'trim_end', startTime: text });
        try { await bot.sendMessage(chatId, `✅ وقت البداية: \`${text}\`\n\n⏱ أرسل *وقت النهاية*\nمثال: \`00:01:30\` أو \`90\``, { parse_mode: 'Markdown' }); } catch (_) {}
        return;
      }

      if (ts.step === 'trim_end') {
        if (!validateTime(text)) {
          try { await bot.sendMessage(chatId, '⚠️ صيغة الوقت غير صحيحة.\nأمثلة: `00:01:30` أو `90`', { parse_mode: 'Markdown' }); } catch (_) {}
          return;
        }
        const { url, quality, startTime, username, isVip: trimVip } = ts;
        trimState.delete(from.id);
        await enqueueTrim(bot, chatId, from.id, username, url, quality, startTime, text, trimVip);
        return;
      }
    }

    // ── URL detection ─────────────────────
    const urlMatch = text.match(URL_REGEX);
    if (!urlMatch) {
      // Forward non-URL user messages to admin group for real-time monitoring
      groupLogger.logUserMessage(bot, from, text).catch(() => {});
      try {
        await bot.sendMessage(chatId,
          `⚠️ لم يتم التعرف على الرابط.\n\nأرسل رابطاً من:\nYouTube • TikTok • Instagram • Facebook • Twitter/X`
        );
      } catch (_) {}
      return;
    }

    await showTypeMenu(bot, chatId, from.id, from.username, urlMatch[0], vip);
  });

  // ─────────────────────────────────────────
  // Callback query handler
  // ─────────────────────────────────────────
  bot.on('callback_query', async (query) => {
    const { from, data, message } = query;
    const chatId = message.chat.id;

    // ── Admin callbacks ───────────────────
    if (data && data.startsWith('admin:')) {
      if (!isAdmin(from.id)) {
        try { await bot.answerCallbackQuery(query.id, { text: '⛔ للمشرفين فقط.' }); } catch (_) {}
        return;
      }
      await handleAdminCallback(bot, query, data, from.id, chatId, message, buildAdminPanel);
      return;
    }

    // ── YouTube search result download ────
    if (data && data.startsWith('search:download:')) {
      try { await bot.answerCallbackQuery(query.id, { text: '📥 جاري الإضافة للطابور...' }); } catch (_) {}

      if (!isAllowed(from.id)) return;
      if (await db.isBanned(from.id).catch(() => false)) {
        try { await bot.sendMessage(chatId, '🚫 أنت محظور.'); } catch (_) {}
        return;
      }

      const videoId = data.split(':')[2];
      const url     = `https://www.youtube.com/watch?v=${videoId}`;
      const vip     = await db.isVip(from.id).catch(() => false);
      await db.upsertUser(from.id, from.username).catch(() => {});
      await enqueueDownload(bot, chatId, from.id, from.username, url, '720', vip);
      return;
    }

    if (!isAllowed(from.id)) {
      try { await bot.answerCallbackQuery(query.id, { text: '⛔ غير مصرح لك.' }); } catch (_) {}
      return;
    }

    // ── Retry ─────────────────────────────
    if (data && data.startsWith('retry:')) {
      const uid = parseInt(data.split(':')[1], 10);
      const saved = retryState.get(uid);
      if (!saved) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت صلاحية الإعادة.' }); } catch (_) {}
        return;
      }
      retryState.delete(uid);
      try { await bot.answerCallbackQuery(query.id, { text: '🔄 جاري إعادة المحاولة...' }); } catch (_) {}
      try { await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: message.message_id }); } catch (_) {}
      const vip = await db.isVip(from.id).catch(() => false);
      await enqueueDownload(bot, chatId, from.id, from.username, saved.url, saved.quality, vip);
      return;
    }

    // ── Trim: show quality menu ───────────
    if (data === 'trim:select_quality') {
      const state = userState.get(from.id);
      if (!state) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }
      try { await bot.answerCallbackQuery(query.id, { text: '✂️ اختر الجودة للتقطيع' }); } catch (_) {}
      try {
        await bot.editMessageReplyMarkup({
          inline_keyboard: [
            [
              { text: '📱 360p',    callback_data: 'trim_q:360'   },
              { text: '🎬 720p',    callback_data: 'trim_q:720'   },
            ],
            [
              { text: '🎥 1080p',   callback_data: 'trim_q:1080'  },
              { text: '🎵 صوت MP3', callback_data: 'trim_q:audio' },
            ],
          ],
        }, { chat_id: chatId, message_id: message.message_id });
      } catch (_) {}
      return;
    }

    // ── Trim: quality selected → ask start time ──
    if (data && data.startsWith('trim_q:')) {
      const quality = data.split(':')[1];
      const state = userState.get(from.id);
      if (!state) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة.' }); } catch (_) {}
        return;
      }
      userState.delete(from.id);
      const vip = await db.isVip(from.id).catch(() => false);
      trimState.set(from.id, {
        url: state.url, platform: state.platform,
        username: state.username, isVip: vip,
        quality, step: 'trim_start', ts: Date.now(),
      });
      try { await bot.answerCallbackQuery(query.id, { text: '⏱ أرسل وقت البداية' }); } catch (_) {}
      try {
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: message.message_id });
      } catch (_) {}
      try {
        await bot.sendMessage(chatId,
          `✂️ *وضع التقطيع — الجودة: ${quality === 'audio' ? 'MP3' : quality + 'p'}*\n\n` +
          `⏱ أرسل *وقت البداية*\nمثال: \`00:00:30\` أو \`1:30\` أو \`90\` (ثانية)`,
          { parse_mode: 'Markdown' }
        );
      } catch (_) {}
      return;
    }

    // ── Platform info (UX buttons on /start) ──
    if (data === 'platform_info') {
      try { await bot.answerCallbackQuery(query.id, { text: '📥 أرسل رابط الفيديو مباشرةً وسيتم التحميل فوراً!' }); } catch (_) {}
      return;
    }

    // ── Quality selection → store quality, show action menu (audio: download immediately) ──
    if (data && data.startsWith('quality:')) {
      const quality = data.split(':')[1]; // 360 | 720 | 1080 | best | audio
      const state = userState.get(from.id);
      if (!state) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }

      // Audio: no trim option — download immediately
      if (quality === 'audio') {
        try { await bot.answerCallbackQuery(query.id, { text: '🎵 جاري إضافة تحميل الصوت...' }); } catch (_) {}
        try {
          await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: message.message_id });
        } catch (_) {}
        userState.delete(from.id);
        await enqueueDownload(bot, chatId, from.id, from.username, state.url, 'audio', state.isVip);
        return;
      }

      // Store selected quality and show action menu (Step 2)
      const qualityLabels = { '360': '📱 360p', '720': '🎬 720p', '1080': '🎥 1080p', 'best': '⚡ أفضل جودة' };
      userState.set(from.id, { ...state, quality });
      try { await bot.answerCallbackQuery(query.id, { text: `✅ الجودة: ${qualityLabels[quality] || quality}` }); } catch (_) {}
      try {
        await bot.editMessageText(
          `🔗 *الجودة المختارة:* ${qualityLabels[quality] || quality}\n\n` +
          `📌 *الخطوة 2:* اختر العملية المطلوبة:`,
          {
            chat_id: chatId, message_id: message.message_id,
            parse_mode: 'Markdown', reply_markup: buildActionMenuKeyboard(),
          }
        );
      } catch (_) {}
      return;
    }

    // ── Action: back to quality selection ──
    if (data === 'action:back_quality') {
      const state = userState.get(from.id);
      if (!state) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }
      try { await bot.answerCallbackQuery(query.id, { text: '↩️ رجوع' }); } catch (_) {}
      try {
        await bot.editMessageText(
          `🔗 *تم استلام الرابط*\n\n📌 *الخطوة 1:* اختر الجودة:`,
          {
            chat_id: chatId, message_id: message.message_id,
            parse_mode: 'Markdown', reply_markup: buildQualityKeyboard(),
          }
        );
      } catch (_) {}
      return;
    }

    // ── Action: back to action menu (from format selection) ──
    if (data === 'action:back_action') {
      const state = userState.get(from.id);
      if (!state || !state.quality) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }
      delete state.action;
      userState.set(from.id, state);
      try { await bot.answerCallbackQuery(query.id, { text: '↩️ رجوع' }); } catch (_) {}
      try {
        await bot.editMessageText(
          `🔗 *الخطوة 2:* اختر الإجراء:\n\n📌 الجودة: *${state.quality}*`,
          {
            chat_id: chatId, message_id: message.message_id,
            parse_mode: 'Markdown', reply_markup: buildActionMenuKeyboard(),
          }
        );
      } catch (_) {}
      return;
    }

    // ── Format selection: format:reels / format:facebook / etc ──
    if (data && data.startsWith('format:')) {
      const formatKey = data.split(':')[1];
      const state = userState.get(from.id);
      if (!state || !state.quality) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }
      try {
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: message.message_id });
      } catch (_) {}

      const { url, quality: q, isVip } = state;
      userState.delete(from.id);

      if (formatKey === 'original') {
        try { await bot.answerCallbackQuery(query.id, { text: '⬇️ جاري التحميل بالتنسيق الأصلي...' }); } catch (_) {}
        await enqueueDownload(bot, chatId, from.id, from.username, url, q, isVip);
      } else {
        try { await bot.answerCallbackQuery(query.id, { text: '🎬 جاري التحميل والتنسيق...' }); } catch (_) {}
        await enqueueFormatDownload(bot, chatId, from.id, from.username, url, q, formatKey, isVip);
      }
      return;
    }

    // ── Action: download full → show format selection ──
    if (data === 'action:download_full') {
      const state = userState.get(from.id);
      if (!state || !state.quality) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }
      state.action = 'download';
      userState.set(from.id, state);
      try { await bot.answerCallbackQuery(query.id, { text: '📐 اختر تنسيق الفيديو' }); } catch (_) {}
      try {
        await bot.editMessageText(
          `🔗 *الخطوة 3:* اختر تنسيق الفيديو:\n\n📌 الجودة: *${state.quality}*`,
          {
            chat_id: chatId, message_id: message.message_id,
            parse_mode: 'Markdown', reply_markup: buildFormatKeyboard(),
          }
        );
      } catch (_) {}
      return;
    }

    // ── Action: trim for platform → show platform selector ──
    if (data === 'action:trim_platform') {
      const state = userState.get(from.id);
      if (!state || !state.quality) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }
      try { await bot.answerCallbackQuery(query.id, { text: '✂️ اختر المنصة المستهدفة' }); } catch (_) {}
      try {
        await bot.editMessageReplyMarkup(buildTrimPlatformKeyboard(), { chat_id: chatId, message_id: message.message_id });
      } catch (_) {}
      return;
    }

    // ── Action: custom trim → enter trim state machine ──
    if (data === 'action:custom_trim') {
      const state = userState.get(from.id);
      if (!state || !state.quality) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }
      const vip = await db.isVip(from.id).catch(() => false);
      trimState.set(from.id, {
        url: state.url, platform: state.platform,
        username: state.username, isVip: vip,
        quality: state.quality, step: 'trim_start', ts: Date.now(),
      });
      userState.delete(from.id);
      try { await bot.answerCallbackQuery(query.id, { text: '⏱ أرسل وقت البداية' }); } catch (_) {}
      try {
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: message.message_id });
      } catch (_) {}
      try {
        await bot.sendMessage(chatId,
          `✂️ *وضع التقطيع المخصص* — الجودة: *${state.quality}*\n\n` +
          `⏱ أرسل *وقت البداية*\nمثال: \`00:00:30\` أو \`1:30\` أو \`90\` (ثانية)`,
          { parse_mode: 'Markdown' }
        );
      } catch (_) {}
      return;
    }

    // ── Trim platform: auto-split for a target platform ──────
    if (data && data.startsWith('trim_platform:')) {
      const targetPlatform = data.split(':')[1];
      const state = userState.get(from.id);
      if (!state) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ انتهت الجلسة. أرسل الرابط مجدداً.' }); } catch (_) {}
        return;
      }

      const cfg = PLATFORM_SPLIT_CONFIG[targetPlatform];
      if (!cfg) {
        try { await bot.answerCallbackQuery(query.id, { text: '⚠️ منصة غير معروفة.' }); } catch (_) {}
        return;
      }

      try { await bot.answerCallbackQuery(query.id, { text: `${cfg.emoji} جاري التقطيع لـ${cfg.label}...` }); } catch (_) {}
      try {
        await bot.editMessageReplyMarkup({ inline_keyboard: [] }, { chat_id: chatId, message_id: message.message_id });
      } catch (_) {}
      const vip = await db.isVip(from.id).catch(() => false);
      userState.delete(from.id);
      await enqueuePlatformSplit(bot, chatId, from.id, from.username, state.url, cfg, vip);
      return;
    }

    // ── Legacy fallback: old type:* buttons from pre-update messages ──
    if (data && data.startsWith('type:')) {
      try { await bot.answerCallbackQuery(query.id, { text: '⚠️ القائمة تغيرت. أرسل الرابط مجدداً.' }); } catch (_) {}
      return;
    }
  });

  return bot;
}

// ─────────────────────────────────────────
// Step 1: Show the main type-selection menu after URL is received
// ─────────────────────────────────────────
async function showTypeMenu(bot, chatId, userId, username, url, isVip = false) {
  const platform     = detectPlatform(url);
  const platformName = platform ? platform.charAt(0).toUpperCase() + platform.slice(1) : 'Unknown';
  const proxyStatus  = getProxyStatus();
  const cookiesStatus = getCookiesStatus(platform);
  const vipBadge     = isVip ? ' 👑 VIP' : '';

  userState.set(userId, { url, platform, username, isVip, ts: Date.now() });

  groupLogger.logDownloadRequest(bot, { id: userId, first_name: username || 'مجهول', username }, url, platformName).catch(() => {});

  try {
    await bot.sendMessage(chatId,
      `🔗 *تم استلام الرابط*\n` +
      `📌 المنصة: *${platformName}*${vipBadge}\n` +
      `${proxyStatus}  |  ${cookiesStatus}\n\n` +
      `📌 *الخطوة 1:* اختر الجودة:`,
      { parse_mode: 'Markdown', reply_markup: buildQualityKeyboard() }
    );
  } catch (e) {
    console.error('[Bot] showTypeMenu error:', e.message);
  }
}

// ─────────────────────────────────────────
// Enqueue download — VIP priority
// ─────────────────────────────────────────
async function enqueueDownload(bot, chatId, userId, username, url, quality, isVip = false) {
  const dlEnabled = await db.getSetting('downloads_enabled').catch(() => '1');
  if (dlEnabled !== '1') {
    try { await bot.sendMessage(chatId, '⏹ *التحميلات متوقفة مؤقتاً.*', { parse_mode: 'Markdown' }); } catch (_) {}
    return;
  }

  const waitingCount = downloadQueue.waitingCount;
  if (!isVip && waitingCount >= 10) {
    try { await bot.sendMessage(chatId, '🚫 قائمة التحميل ممتلئة. انتظر قليلاً.'); } catch (_) {}
    return;
  }

  const dedupeKey = downloadQueue.constructor.keyFor(url, quality);
  const qualityLabel = quality === 'audio' ? 'صوت MP3' : quality === 'best' ? 'أفضل جودة' : `${quality}p`;
  const platform = detectPlatform(url) || 'unknown';

  const fanOutCallback = async (err) => {
    try {
      if (err) {
        await bot.sendMessage(chatId,
          `❌ *فشل التحميل*\nأعد إرسال الرابط للمحاولة مجدداً.`,
          { parse_mode: 'Markdown' }
        );
        console.log(`[BOT] [FAN-OUT] Notified subscriber user:${userId} of failure`);
        return;
      }
      const cached = await db.getCachedFile(url, quality).catch(() => null);
      if (cached?.file_id) {
        const caption = `⚡ *تم — تسليم فوري من الكاش!*\n📌 ${platform} | ${qualityLabel}`;
        if (cached.file_type === 'audio') {
          await bot.sendAudio(chatId, cached.file_id, { caption, parse_mode: 'Markdown' });
        } else if (cached.file_type === 'document') {
          await bot.sendDocument(chatId, cached.file_id, { caption, parse_mode: 'Markdown' });
        } else {
          await bot.sendVideo(chatId, cached.file_id, { caption, parse_mode: 'Markdown', supports_streaming: true });
        }
        await db.incrementCacheHits().catch(() => {});
        await db.incrementDownloads().catch(() => {});
        console.log(`[BOT] [FAN-OUT] Delivered cached file to subscriber user:${userId}`);
      }
    } catch (e) {
      console.error(`[BOT] [FAN-OUT] Failed to deliver to user:${userId}: ${e.message}`);
    }
  };

  const result = downloadQueue.addDeduped(
    dedupeKey,
    () => startDownload(bot, chatId, userId, username, url, quality),
    isVip,
    fanOutCallback
  );

  if (result.duplicate) {
    try {
      await bot.sendMessage(chatId,
        `⏳ *هذا الرابط قيد التحميل بالفعل*\n` +
        `سيصلك الفيديو تلقائياً فور الانتهاء — لا داعي لإعادة الإرسال. 🚀`,
        { parse_mode: 'Markdown' }
      );
    } catch (_) {}
    return;
  }

  if (waitingCount > 0) {
    const posMsg = isVip
      ? `👑 *VIP — تم تقديم طلبك* ⚡`
      : `⏳ الموضع في الطابور: *${waitingCount + 1}*`;
    try { await bot.sendMessage(chatId, posMsg, { parse_mode: 'Markdown' }); } catch (_) {}
  }
}

// ─────────────────────────────────────────
// Enqueue trim — download then trim with ffmpeg
// ─────────────────────────────────────────
async function enqueueTrim(bot, chatId, userId, username, url, quality, startTime, endTime, isVip = false) {
  const dlEnabled = await db.getSetting('downloads_enabled').catch(() => '1');
  if (dlEnabled !== '1') {
    try { await bot.sendMessage(chatId, '⏹ التحميلات متوقفة.'); } catch (_) {}
    return;
  }

  if (!isVip && downloadQueue.waitingCount >= 10) {
    try { await bot.sendMessage(chatId, '🚫 الطابور ممتلئ. انتظر.'); } catch (_) {}
    return;
  }

  downloadQueue.add(
    () => startTrimDownload(bot, chatId, userId, username, url, quality, startTime, endTime),
    isVip
  );
}

// ─────────────────────────────────────────
// Enqueue platform auto-split job
// ─────────────────────────────────────────
async function enqueuePlatformSplit(bot, chatId, userId, username, url, cfg, isVip = false) {
  const dlEnabled = await db.getSetting('downloads_enabled').catch(() => '1');
  if (dlEnabled !== '1') {
    try { await bot.sendMessage(chatId, '⏹ التحميلات متوقفة.'); } catch (_) {}
    return;
  }
  if (!isVip && downloadQueue.waitingCount >= 10) {
    try { await bot.sendMessage(chatId, '🚫 الطابور ممتلئ. انتظر.'); } catch (_) {}
    return;
  }
  downloadQueue.add(
    () => startPlatformSplitDownload(bot, chatId, userId, username, url, cfg),
    isVip
  );
}

// ─────────────────────────────────────────
// Enqueue format download — download + ffmpeg format conversion
// ─────────────────────────────────────────
async function enqueueFormatDownload(bot, chatId, userId, username, url, quality, formatKey, isVip = false) {
  const dlEnabled = await db.getSetting('downloads_enabled').catch(() => '1');
  if (dlEnabled !== '1') {
    try { await bot.sendMessage(chatId, '⏹ التحميلات متوقفة.'); } catch (_) {}
    return;
  }
  if (!isVip && downloadQueue.waitingCount >= 10) {
    try { await bot.sendMessage(chatId, '🚫 الطابور ممتلئ. انتظر.'); } catch (_) {}
    return;
  }
  downloadQueue.add(
    () => startFormatDownload(bot, chatId, userId, username, url, quality, formatKey),
    isVip
  );
}

// ─────────────────────────────────────────
// Handle admin panel callbacks
// ─────────────────────────────────────────
async function handleAdminCallback(bot, query, data, adminId, chatId, message, buildAdminPanel) {
  const action = data.split(':')[1];

  switch (action) {
    case 'refresh':
    case 'toggle_dl': {
      if (action === 'toggle_dl') {
        const current = await db.getSetting('downloads_enabled');
        await db.setSetting('downloads_enabled', current === '1' ? '0' : '1');
      }
      try { await bot.answerCallbackQuery(query.id, { text: '🔄 تم التحديث' }); } catch (_) {}
      try {
        const { text, keyboard } = await buildAdminPanel();
        await bot.editMessageText(text, {
          chat_id: chatId, message_id: message.message_id,
          parse_mode: 'Markdown', reply_markup: keyboard,
        });
      } catch (_) {}
      break;
    }

    case 'stats': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      const s = await db.getStats();
      const successRate = s.successCount + s.failedCount > 0
        ? ((s.successCount / (s.successCount + s.failedCount)) * 100).toFixed(1)
        : '0.0';
      const byPlatformText = s.byPlatform.length
        ? s.byPlatform.map(p => `  • ${p.platform}: ${p.count}`).join('\n')
        : '  لا توجد بيانات';
      try {
        await bot.sendMessage(chatId,
          `📊 *الإحصائيات التفصيلية*\n\n` +
          `👥 المستخدمون: *${s.uniqueUsers}*\n` +
          `📥 إجمالي التحميلات: *${s.totalDownloads}*\n` +
          `✅ ناجح: *${s.successCount}*\n` +
          `❌ فاشل: *${s.failedCount}*\n` +
          `📈 معدل النجاح: *${successRate}%*\n` +
          `⚡ من الكاش: *${s.cacheHits}*\n` +
          `📡 رُفع للقناة: *${s.channelUploads}*\n` +
          `👑 VIP: *${s.vipCount}*\n` +
          `🚫 محظور: *${s.bannedCount}*\n\n` +
          `📡 *حسب المنصة:*\n${byPlatformText}`,
          { parse_mode: 'Markdown' }
        );
      } catch (_) {}
      break;
    }

    case 'broadcast': {
      try { await bot.answerCallbackQuery(query.id, { text: '📢 أرسل الرسالة الآن...' }); } catch (_) {}
      adminState.set(adminId, { action: 'broadcast' });
      try {
        const countRow = await db.getUserCount().catch(() => null);
        const total = countRow ? countRow.count : '؟';
        await bot.sendMessage(chatId,
          `📢 *وضع البث الجماعي*\n\n` +
          `👥 المستخدمون المسجّلون: *${total}*\n\n` +
          `أرسل الآن الرسالة التي تريد بثّها لجميع المستخدمين.\n` +
          `_مدعوم: نص، صورة، فيديو، ملف، صوت، رسالة صوتية._`,
          { parse_mode: 'Markdown' }
        );
      } catch (_) {}
      break;
    }

    case 'vip_list': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      const list = await db.getVipList();
      const text = list.length
        ? `👑 *قائمة VIP (${list.length})*\n\n` +
          list.map(u => `• \`${u.user_id}\` — ${u.username || 'بدون اسم'}`).join('\n') +
          `\n\n_لإضافة: /addvip <id>_\n_لإزالة: /removevip <id>_`
        : '👑 لا يوجد مستخدمون VIP.\n\n_لإضافة: /addvip <id>_';
      try { await bot.sendMessage(chatId, text, { parse_mode: 'Markdown' }); } catch (_) {}
      break;
    }

    case 'ban_list': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      const banned = await db.getBannedList();
      const banText = banned.length
        ? `🚫 *المحظورون (${banned.length})*\n\n` +
          banned.map(u => `• \`${u.user_id}\` — ${u.username || 'بدون اسم'}`).join('\n') +
          `\n\n_لرفع الحظر: /unban <id>_`
        : '🚫 لا يوجد محظورون.\n\n_للحظر: /ban <id>_';
      try { await bot.sendMessage(chatId, banText, { parse_mode: 'Markdown' }); } catch (_) {}
      break;
    }

    // ── System Status ──────────────────────
    case 'sysinfo': {
      try { await bot.answerCallbackQuery(query.id, { text: '💻 جاري الجلب...' }); } catch (_) {}
      const ram  = sysmon.getRam();
      const disk = sysmon.getDisk();
      const cpu  = sysmon.getCpuPercent().toFixed(1);
      const up   = sysmon.getUptime();
      const tempMB = sysmon.getTempDirSize(TEMP_DIR);
      const waiting = downloadQueue.waitingCount;

      try {
        await bot.sendMessage(chatId,
          `💻 *حالة النظام*\n\n` +
          `🔲 CPU: *${cpu}%*  ${sysmon.statBar(cpu)}\n` +
          `🧠 RAM: *${ram.usedMB}/${ram.totalMB} MB* (${ram.percent}%)  ${sysmon.statBar(ram.percent)}\n` +
          `💾 Disk: *${disk.usedMB}/${disk.totalMB} MB* (${disk.percent})  ${sysmon.statBar(parseInt(disk.percent) || 0)}\n` +
          `📂 مجلد Temp: *${tempMB} MB*\n` +
          `⏳ طابور التحميل: *${waiting}* مهمة\n` +
          `⏱ وقت التشغيل: *${up}*`,
          { parse_mode: 'Markdown' }
        );
      } catch (_) {}
      break;
    }

    // ── Platform Performance Metrics ─────
    case 'metrics': {
      try { await bot.answerCallbackQuery(query.id, { text: '📈 جاري الجلب...' }); } catch (_) {}
      const platformMetrics = require('./utils/metrics');
      const memCacheStats = require('./utils/memCache');
      const g = platformMetrics.getGlobalStats();
      const l1 = memCacheStats.stats;

      let text = `📈 *أداء التحميل*\n\n`;
      text += `📊 إجمالي: *${g.total}* | نجاح: *${g.successRate}* | متوسط: *${g.avgDurationSec}s*\n`;

      const allPlat = platformMetrics.getAllStats();
      for (const [plat, s] of Object.entries(allPlat)) {
        text += `\n▸ *${plat}*: ${s.total} تحميل | ${s.successRate} نجاح | ${s.avgDurationSec}s`;
      }

      text += `\n\n🧠 *L1 Cache (ذاكرة)*\n`;
      text += `حجم: ${l1.size} | نسبة النجاح: ${l1.hitRate}\n`;
      text += `HIT: ${l1.hits} | MISS: ${l1.misses}`;

      try {
        await bot.sendMessage(chatId, text, { parse_mode: 'Markdown' });
      } catch (_) {}
      break;
    }

    // ── Error Log ─────────────────────────
    case 'error_log': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      const errors = errorLog.getRecent(10);
      if (errors.length === 0) {
        try { await bot.sendMessage(chatId, '✅ لا توجد أخطاء مسجّلة.'); } catch (_) {}
        break;
      }
      const lines = errors.map((e, i) =>
        `*${i + 1}.* [${e.source}]\n` +
        `📅 ${e.ts.slice(11, 19)}\n` +
        `❌ ${e.message}` +
        (e.detail ? `\n_${e.detail}_` : '')
      ).join('\n\n');
      try {
        await bot.sendMessage(chatId,
          `📋 *آخر ${errors.length} أخطاء*\n\n${lines}`,
          { parse_mode: 'Markdown' }
        );
      } catch (_) {}
      break;
    }

    // ── Cache Cleaner ─────────────────────
    case 'clear_cache': {
      try { await bot.answerCallbackQuery(query.id, { text: '🧹 جاري التنظيف...' }); } catch (_) {}
      let count = 0, freed = 0;
      try {
        if (fs.existsSync(TEMP_DIR)) {
          for (const file of fs.readdirSync(TEMP_DIR)) {
            const full = path.join(TEMP_DIR, file);
            try {
              const size = fs.statSync(full).size;
              fs.unlinkSync(full);
              count++;
              freed += size;
            } catch (_) {}
          }
        }
        try { require('./utils/memCache').clear(); } catch (_) {}
        const freedMB = (freed / 1024 / 1024).toFixed(1);
        console.log(`[Admin] Cache cleared: ${count} files, ${freedMB} MB freed (L1 flushed)`);
        await bot.sendMessage(chatId,
          `🧹 *تم تنظيف الكاش*\n\n🗑 ${count} ملف محذوف\n💾 ${freedMB} MB محررة\n🧠 L1 تم مسحها`,
          { parse_mode: 'Markdown' }
        );
      } catch (e) {
        try { await bot.sendMessage(chatId, '⚠️ خطأ في التنظيف: ' + e.message); } catch (_) {}
      }
      break;
    }

    // ── Feature Settings Menu ─────────────────
    case 'settings': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      await adminPanel.handleSettings(bot, chatId);
      break;
    }

    // ── Toggle a feature flag ─────────────────
    case 'toggle': {
      try { await bot.answerCallbackQuery(query.id, { text: '🔄 جاري التغيير...' }); } catch (_) {}
      const flagKey = data.split(':')[2];
      await adminPanel.handleToggle(bot, chatId, flagKey);
      break;
    }

    // ── Paginated user list ───────────────────
    case 'users': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      const pageNum = Number(data.split(':')[2] || 0);
      await adminPanel.handleUsers(bot, chatId, pageNum);
      break;
    }

    // ── Single user card ──────────────────────
    case 'user': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      const targetId = data.split(':')[2];
      await adminPanel.handleUser(bot, chatId, targetId);
      break;
    }

    // ── VIP / ban operation on a user ─────────
    // callback_data format: admin:set:vip:<userId>:<0|1>
    //                        admin:set:ban:<userId>:<0|1>
    case 'set': {
      try { await bot.answerCallbackQuery(query.id, { text: '⏳ جاري التطبيق...' }); } catch (_) {}
      const [, , field, setUserId, setValue] = data.split(':');
      await adminPanel.handleUserOp(bot, chatId, field, setUserId, setValue);
      break;
    }

    // ── Admin user search prompt ──────────────
    case 'search': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      adminState.set(adminId, { action: 'admin_search' });
      await adminPanel.handleSearch(bot, chatId);
      break;
    }

    // ── Cookie Upload: show platform selector ──
    case 'upload_cookies': {
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
      try {
        await bot.sendMessage(chatId,
          `🍪 *تحديث ملف Cookies*\n\nاختر المنصة التي تريد تحديث ملف الكوكيز لها:`,
          {
            parse_mode: 'Markdown',
            reply_markup: {
              inline_keyboard: [
                [
                  { text: '▶️ YouTube',    callback_data: 'admin:cookie_platform:youtube'   },
                  { text: '📸 Instagram',  callback_data: 'admin:cookie_platform:instagram' },
                ],
                [
                  { text: '🎵 TikTok',     callback_data: 'admin:cookie_platform:tiktok'    },
                  { text: '👥 Facebook',   callback_data: 'admin:cookie_platform:facebook'  },
                ],
                [
                  { text: '🐦 Twitter/X',  callback_data: 'admin:cookie_platform:twitter'   },
                ],
              ],
            },
          }
        );
      } catch (_) {}
      break;
    }

    default: {
      // Handle cookie_platform:xxx sub-action  (data = "admin:cookie_platform:youtube")
      if (action === 'cookie_platform') {
        const platform = data.split(':')[2]; // 3rd segment
        const SUPPORTED = ['youtube', 'instagram', 'tiktok', 'facebook', 'twitter'];
        if (!SUPPORTED.includes(platform)) {
          try { await bot.answerCallbackQuery(query.id, { text: '⚠️ منصة غير مدعومة' }); } catch (_) {}
          break;
        }
        adminState.set(adminId, { action: 'upload_cookies', platform });
        try { await bot.answerCallbackQuery(query.id, { text: `📤 أرسل ملف ${platform}.txt الآن` }); } catch (_) {}
        try {
          await bot.sendMessage(chatId,
            `🍪 *رفع Cookies — ${platform}*\n\n` +
            `أرسل ملف \`${platform}.txt\` (Netscape cookies format) الآن.\n` +
            `سيتم استبدال الملف القديم فوراً دون إعادة تشغيل البوت.`,
            { parse_mode: 'Markdown' }
          );
        } catch (_) {}
        break;
      }
      try { await bot.answerCallbackQuery(query.id); } catch (_) {}
    }
  }
}

// ─────────────────────────────────────────
// Handle admin cookie file upload
// Downloads the document from Telegram and writes it to cookies/
// ─────────────────────────────────────────
async function handleCookieUpload(bot, chatId, document, platform) {
  let statusMsg;
  try { statusMsg = await bot.sendMessage(chatId, `🍪 جاري تحديث cookies لـ *${platform}*...`, { parse_mode: 'Markdown' }); } catch (_) {}

  try {
    if (!fs.existsSync(COOKIES_DIR)) fs.mkdirSync(COOKIES_DIR, { recursive: true });

    // Get file link from Telegram
    const file = await bot.getFile(document.file_id);
    const fileUrl = `https://api.telegram.org/file/bot${process.env.TELEGRAM_BOT_TOKEN}/${file.file_path}`;

    // Download the file content
    const res  = await fetch(fileUrl, { signal: AbortSignal.timeout(30000) });
    if (!res.ok) throw new Error(`HTTP ${res.status} downloading file`);
    const content = await res.text();

    // Validate: must be Netscape cookies format
    const validLines = content.split('\n').filter(line => {
      const t = line.trim();
      return t && !t.startsWith('#') && t.split('\t').length >= 7;
    });

    if (validLines.length === 0) {
      throw new Error('الملف لا يحتوي على بيانات cookies صالحة (Netscape format مطلوب)');
    }

    // Write to cookies dir
    const destPath = path.join(COOKIES_DIR, `${platform}.txt`);
    const normalized = content.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    fs.writeFileSync(destPath, normalized, { encoding: 'utf8' });

    console.log(`[Admin] ✅ Cookies updated for ${platform}: ${validLines.length} entries`);

    const doneText = `✅ *تم تحديث Cookies — ${platform}*\n\n🍪 *${validLines.length}* إدخال صالح\n📁 تم الحفظ في: \`cookies/${platform}.txt\`\n\n_التغييرات مفعّلة فوراً — لا يلزم إعادة التشغيل._`;
    try {
      if (statusMsg) {
        await bot.editMessageText(doneText, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' });
      } else {
        await bot.sendMessage(chatId, doneText, { parse_mode: 'Markdown' });
      }
    } catch (_) {}

  } catch (e) {
    console.error(`[Admin] Cookie upload failed: ${e.message}`);
    errorLog.logError('[Admin]', `Cookie upload failed: ${e.message}`, platform);
    const errText = `❌ *فشل تحديث Cookies*\n\n${e.message}`;
    try {
      if (statusMsg) {
        await bot.editMessageText(errText, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' });
      } else {
        await bot.sendMessage(chatId, errText, { parse_mode: 'Markdown' });
      }
    } catch (_) {}
  }
}

// ─────────────────────────────────────────
// Dead-user error detection
// Catches: blocked, deactivated, chat-not-found
// ─────────────────────────────────────────
function isDeadUserError(err) {
  const m = (err && err.message) ? err.message.toLowerCase() : '';
  return (
    m.includes('bot was blocked by the user') ||
    m.includes('user is deactivated')         ||
    m.includes('chat not found')              ||
    m.includes('peer_id_invalid')
  );
}

// ─────────────────────────────────────────
// Broadcast to all users — any message type
// Uses copyMessage so photo/video/document/text all work identically.
// Live progress updates every 3 s; dead users auto-removed from DB.
// ─────────────────────────────────────────
async function handleBroadcast(bot, adminId, chatId, sourceMsg) {
  let statusMsg;
  try { statusMsg = await bot.sendMessage(chatId, `📢 جاري تحضير البث...`); } catch (_) {}

  const rows = await db.getAllUserIds().catch(() => []);
  if (rows.length === 0) {
    try { await bot.editMessageText('⚠️ لا يوجد مستخدمون مسجّلون بعد.',
      { chat_id: chatId, message_id: statusMsg?.message_id }); } catch (_) {}
    return;
  }

  const total   = rows.length;
  let success   = 0, failed = 0, removed = 0;
  let lastUpdate = 0;

  const updateProgress = async (force = false) => {
    const now = Date.now();
    if (!force && now - lastUpdate < 3000) return;
    lastUpdate = now;
    const processed = success + failed;
    const bar = buildProgressBar(Math.round((processed / total) * 100));
    try {
      await bot.editMessageText(
        `📢 *جاري البث...*\n\n${bar}\n📊 ${processed}/${total}\n` +
        `✅ وصل: ${success}  ❌ فشل: ${failed}  🗑 محذوف: ${removed}`,
        { chat_id: chatId, message_id: statusMsg?.message_id, parse_mode: 'Markdown' }
      );
    } catch (_) {}
  };

  for (const row of rows) {
    if (row.user_id === adminId) continue; // don't send to self
    try {
      await bot.copyMessage(row.user_id, sourceMsg.chat.id, sourceMsg.message_id);
      success++;
    } catch (e) {
      failed++;
      if (isDeadUserError(e)) {
        await db.removeUser(row.user_id).catch(() => {});
        removed++;
        console.log(`[Broadcast] Removed dead user ${row.user_id}: ${e.message}`);
      }
    }
    await updateProgress();
    await new Promise(r => setTimeout(r, 50)); // Telegram flood control
  }

  console.log(`[Admin] Broadcast by ${adminId}: ${success} sent, ${failed} failed, ${removed} removed`);
  try {
    await bot.editMessageText(
      `📢 *اكتمل البث*\n\n` +
      `✅ وصل إلى: *${success}* مستخدم\n` +
      `❌ فشل: *${failed}*\n` +
      `🗑 حُذف (محظور/غير نشط): *${removed}*\n` +
      `📊 إجمالي المستهدفين: *${total}*`,
      { chat_id: chatId, message_id: statusMsg?.message_id, parse_mode: 'Markdown' }
    );
  } catch (_) {}
}

// ─────────────────────────────────────────
// Send targeted message to a specific user
// ─────────────────────────────────────────
async function handleSendTo(bot, chatId, targetId, targetUsername, sourceMsg) {
  try {
    await bot.copyMessage(targetId, sourceMsg.chat.id, sourceMsg.message_id);
    const label = targetUsername ? `@${targetUsername}` : String(targetId);
    try {
      await bot.sendMessage(chatId,
        `✅ *تم الإرسال بنجاح*\n\n📨 وصلت الرسالة إلى ${label} (\`${targetId}\`)`,
        { parse_mode: 'Markdown' }
      );
    } catch (_) {}
  } catch (e) {
    const dead = isDeadUserError(e);
    if (dead) {
      await db.removeUser(targetId).catch(() => {});
      console.log(`[SendTo] Removed dead user ${targetId}: ${e.message}`);
    }
    const reason = dead
      ? '🚫 المستخدم حظر البوت أو حذف حسابه — تم إزالته من قاعدة البيانات تلقائياً.'
      : `⚠️ فشل الإرسال: ${e.message}`;
    try { await bot.sendMessage(chatId, reason); } catch (_) {}
  }
}

module.exports = initBot;
