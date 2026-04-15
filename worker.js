/**
 * worker.js
 *
 * Download worker module — all job execution logic lives here.
 * bot.js is the producer (enqueues jobs via queue.js).
 * This module is the consumer (does the actual work).
 *
 * Architecture:
 *   bot.js  →  queue.js  →  worker.js  →  downloader.js
 *              [QUEUE]      [WORKER]        [DOWNLOAD]
 *
 * No Redis required — queue.js provides an in-memory priority queue
 * with VIP fast-lane support and up to 5 concurrent workers.
 */

'use strict';

const fs   = require('fs');
const memCache = require('./utils/memCache');
const metrics  = require('./utils/metrics');
const {
  downloadWithRetry, cleanup, detectPlatform,
  buildProgressBar, formatProgressMessage,
  trimVideo, splitVideoIntoClips,
  formatVideo, FORMAT_PRESETS,
} = require('./downloader');
const db          = require('./db');
const errorLog    = require('./errorLog');
const groupLogger = require('./groupLogger');

const STORAGE_CHANNEL_ID = process.env.STORAGE_CHANNEL_ID || '-1003842905500';

// ─────────────────────────────────────────
// Shared retry state (bot.js reads this for the Retry button)
// Export so bot.js can clear/check it without owning the Map.
// ─────────────────────────────────────────
const retryState = new Map(); // userId → { url, quality, timestamp }

// ─────────────────────────────────────────
// Extract Telegram file_id from a sent-message object
// ─────────────────────────────────────────
function extractFileId(message, fileType) {
  try {
    if (!message) return null;
    if (fileType === 'audio'    && message.audio)    return message.audio.file_id;
    if (fileType === 'document' && message.document) return message.document.file_id;
    if (fileType === 'video'    && message.video)    return message.video.file_id;
  } catch (_) {}
  return null;
}

// ─────────────────────────────────────────
// [WORKER] Upload file to Telegram storage channel
// Returns { fileId, fileType } or null on failure.
// Caching the file_id means future requests skip the download entirely.
// ─────────────────────────────────────────
async function uploadToChannel(bot, filePath, quality, platform) {
  if (!STORAGE_CHANNEL_ID) return null;
  const qualityLabel = quality === 'audio' ? 'MP3' : quality === 'best' ? 'أفضل جودة' : `${quality}p`;
  const caption = `📦 ${platform || 'unknown'} | ${qualityLabel} | ${new Date().toISOString().split('T')[0]}`;

  try {
    let sentMessage;
    let fileType;

    if (quality === 'audio') {
      fileType = 'audio';
      sentMessage = await bot.sendAudio(STORAGE_CHANNEL_ID, filePath, { caption });
    } else {
      fileType = 'video';
      sentMessage = await bot.sendVideo(STORAGE_CHANNEL_ID, filePath, {
        caption, supports_streaming: true,
      });
    }

    const fileId = extractFileId(sentMessage, fileType);
    if (!fileId) throw new Error('no file_id returned');

    console.log(`[WORKER] [CHANNEL_UPLOAD] ✅ Uploaded — file_id: ${fileId.slice(0, 20)}...`);
    await db.incrementChannelUploads().catch(() => {});
    return { fileId, fileType };
  } catch (e) {
    console.error(`[WORKER] [CHANNEL_UPLOAD] ❌ Failed: ${e.message}`);
    return null;
  }
}

// ─────────────────────────────────────────
// [WORKER] Core download executor
// Flow: cache-check → download → channel-upload → send to user → cache file_id
// ─────────────────────────────────────────
async function startDownload(bot, chatId, userId, username, url, quality) {
  const qualityLabel = quality === 'audio' ? 'صوت MP3' : quality === 'best' ? 'أفضل جودة' : `${quality}p`;
  const platform = detectPlatform(url) || 'unknown';

  console.log(`[WORKER] [DOWNLOAD] Starting — user:${userId} platform:${platform} quality:${quality}`);

  // ── [CACHE] Check — L1 memory first, then L2 SQLite ──
  const downloadStartTime = Date.now();
  let cached = memCache.get(url, quality);
  let cacheSource = 'L1';
  if (!cached) {
    cached = await db.getCachedFile(url, quality).catch(() => null);
    cacheSource = 'L2';
    if (cached?.file_id) {
      memCache.set(url, quality, cached.file_id, cached.file_type);
    }
  }
  if (cached?.file_id) {
    console.log(`[WORKER] [CACHE] HIT ⚡ (${cacheSource}) — user:${userId} platform:${platform} quality:${quality}`);
    try {
      const cacheCaption = `⚡ *Cache HIT — تسليم فوري!*\n📌 ${platform} | ${qualityLabel}`;
      if (cached.file_type === 'audio') {
        await bot.sendAudio(chatId, cached.file_id, { caption: cacheCaption, parse_mode: 'Markdown' });
      } else if (cached.file_type === 'document') {
        await bot.sendDocument(chatId, cached.file_id, { caption: cacheCaption, parse_mode: 'Markdown' });
      } else {
        await bot.sendVideo(chatId, cached.file_id, { caption: cacheCaption, parse_mode: 'Markdown', supports_streaming: true });
      }
      await db.incrementCacheHits().catch(() => {});
      await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'success').catch(() => {});
      await db.incrementDownloads().catch(() => {});
      metrics.recordSuccess(platform, Date.now() - downloadStartTime);
      return;
    } catch (_) {
      console.warn(`[WORKER] [CACHE] Stale file_id — falling back to download`);
      memCache.invalidate(url, quality);
    }
  } else {
    console.log(`[WORKER] [CACHE] MISS — user:${userId} — proceeding to download`);
  }

  // ── Status message ─────────────────────
  let statusMsg;
  try {
    statusMsg = await bot.sendMessage(chatId,
      `📥 *جاري التحميل بجودة ${qualityLabel}...*\n\n\`[${'░'.repeat(20)}]\` 0%`,
      { parse_mode: 'Markdown' }
    );
  } catch (e) {
    console.error(`[WORKER] [DOWNLOAD] Failed to send status message: ${e.message}`);
    return;
  }

  await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'started').catch(() => {});

  let currentServerLabel = 'السيرفر الرئيسي 🟢';

  const platformTag = `${platform} | ${qualityLabel}`;
  let progressTick = 0;

  const onStageChange = async (label) => {
    currentServerLabel = label;
    progressTick = 0;
    console.log(`[WORKER] [DOWNLOAD] Stage → ${label} — user:${userId}`);
    try {
      const text = formatProgressMessage(label, { percent: 0 }, platformTag, progressTick);
      await bot.editMessageText(text, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' });
    } catch (_) {}
  };

  let lastEditTime = 0;
  const onProgress = async (info) => {
    const now = Date.now();
    if (now - lastEditTime < 3000) return;
    lastEditTime = now;
    progressTick++;
    try {
      const text = formatProgressMessage(currentServerLabel, info, platformTag, progressTick);
      await bot.editMessageText(text, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' });
    } catch (_) {}
  };

  const onFallback = async () => {
    currentServerLabel = 'سيرفر الطوارئ #1 🔴';
    progressTick = 0;
    console.log(`[WORKER] [DOWNLOAD] Fallback triggered — user:${userId}`);
    try {
      const text = formatProgressMessage(currentServerLabel, { percent: 0 }, platformTag, progressTick);
      await bot.editMessageText(text, { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' });
    } catch (_) {}
  };

  let filePath = null;
  let thumbnailPath = null;
  try {
    const result = await downloadWithRetry(url, quality, 3, onProgress, onFallback, onStageChange);
    filePath      = result.filePath;
    thumbnailPath = result.thumbnailPath || null;
    const sizeMB  = (result.size / 1024 / 1024).toFixed(1);

    const usedFallback = typeof result.stage === 'string' && result.stage.startsWith('fallback:');
    const stageLabel   = usedFallback
      ? `🔄 سيرفر الطوارئ (${result.stage.replace('fallback:', '')})`
      : `🔁 ${result.stage}`;

    console.log(`[WORKER] [DOWNLOAD] Downloaded ${sizeMB} MB via ${result.stage} — user:${userId}`);

    try {
      await bot.editMessageText(
        `📤 *جاري الرفع... ${sizeMB} MB*\n\n\`[${'█'.repeat(20)}]\` 100%\n\n📌 ${platformTag}`,
        { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' }
      );
    } catch (_) {}

    // [WORKER] Upload to channel → get cached file_id for instant future delivery
    const channelResult = await uploadToChannel(bot, filePath, quality, result.platform || platform);

    let fileId = null;
    let fileType = null;
    let sentMessage = null;

    if (channelResult) {
      fileId   = channelResult.fileId;
      fileType = channelResult.fileType;

      const caption =
        `✅ *تم التحميل بنجاح*\n` +
        `📌 ${result.platform || platform} | ${qualityLabel}\n` +
        `⚡ Cache: MISS  |  📡 قناة التخزين  |  ${stageLabel}`;

      try {
        if (fileType === 'audio') {
          sentMessage = await bot.sendAudio(chatId, fileId, { caption, parse_mode: 'Markdown' });
        } else {
          sentMessage = await bot.sendVideo(chatId, fileId, { caption, parse_mode: 'Markdown', supports_streaming: true });
        }
      } catch (sendErr) {
        console.warn(`[WORKER] [DOWNLOAD] Channel forward failed — sending directly: ${sendErr.message}`);
        channelResult.fileId = null;
      }
    }

    if (!sentMessage) {
      // Direct send (channel unavailable or forward failed)
      const caption =
        `✅ *تم التحميل بنجاح*\n` +
        `📌 ${result.platform || platform} | ${qualityLabel}\n` +
        `⚡ Cache: MISS  |  ${stageLabel}`;

      const thumbPath = (thumbnailPath && fs.existsSync(thumbnailPath)) ? thumbnailPath : undefined;

      if (quality === 'audio') {
        fileType    = 'audio';
        sentMessage = await bot.sendAudio(chatId, filePath, { caption, parse_mode: 'Markdown' });
      } else if (result.size > 50 * 1024 * 1024) {
        fileType    = 'document';
        sentMessage = await bot.sendDocument(chatId, filePath, {
          caption: caption + '\n📦 _تم الإرسال كملف (حجم كبير)_',
          parse_mode: 'Markdown',
        });
      } else {
        fileType    = 'video';
        sentMessage = await bot.sendVideo(chatId, filePath, {
          caption,
          parse_mode: 'Markdown',
          supports_streaming: true,
          ...(thumbPath ? { thumb: thumbPath } : {}),
        });
      }

      fileId = extractFileId(sentMessage, fileType);
    }

    if (fileId) {
      await db.saveCachedFile(url, quality, fileId, fileType, result.platform || platform).catch(() => {});
      memCache.set(url, quality, fileId, fileType);
      console.log(`[WORKER] [CACHE] Stored file_id (L1+L2) for url:${url.slice(0, 60)} quality:${quality}`);
    }

    await db.saveDownload(userId, username || 'unknown', url, result.platform || platform, quality, 'success').catch(() => {});
    await db.incrementDownloads().catch(() => {});
    metrics.recordSuccess(result.platform || platform, Date.now() - downloadStartTime);

    try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (_) {}
    retryState.delete(userId);

    const elapsed = ((Date.now() - downloadStartTime) / 1000).toFixed(1);
    console.log(`[WORKER] [DOWNLOAD] ✅ Done — user:${userId} platform:${result.platform} quality:${quality} time:${elapsed}s`);
    groupLogger.logSuccess(bot, userId, result.platform || platform, quality).catch(() => {});

  } catch (err) {
    console.error(`[WORKER] [DOWNLOAD] ❌ Failed — user:${userId}: ${err.message}`);
    metrics.recordFailure(platform, err.message);
    errorLog.logError('[DOWNLOAD]', err.message, `user:${userId} platform:${platform} quality:${quality}`);
    groupLogger.logError(bot, userId, platform, quality, err.message).catch(() => {});
    retryState.set(userId, { url, quality, timestamp: Date.now() });

    const errorText = `${err.message}\n\nهل تريد إعادة المحاولة؟`;
    const retryMarkup = { inline_keyboard: [[{ text: '🔄 إعادة المحاولة', callback_data: `retry:${userId}` }]] };

    try {
      await bot.editMessageText(errorText, {
        chat_id: chatId, message_id: statusMsg.message_id,
        parse_mode: 'Markdown', reply_markup: retryMarkup,
      });
    } catch (_) {
      try { await bot.sendMessage(chatId, errorText, { parse_mode: 'Markdown', reply_markup: retryMarkup }); } catch (__) {}
    }

    await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'failed').catch(() => {});
  } finally {
    if (filePath)      cleanup(filePath);
    if (thumbnailPath) cleanup(thumbnailPath);
  }
}

// ─────────────────────────────────────────
// [WORKER] Trim executor — download full → trim with ffmpeg → send
// ─────────────────────────────────────────
async function startTrimDownload(bot, chatId, userId, username, url, quality, startTime, endTime) {
  const qualityLabel = quality === 'audio' ? 'صوت MP3' : quality === 'best' ? 'أفضل جودة' : `${quality}p`;
  const platform = detectPlatform(url) || 'unknown';

  console.log(`[WORKER] [TRIM] Starting — user:${userId} quality:${quality} ${startTime}→${endTime}`);

  let statusMsg;
  try {
    statusMsg = await bot.sendMessage(chatId,
      `✂️ *تقطيع الفيديو...*\n` +
      `📥 جاري التحميل أولاً...\n` +
      `⏱ من: \`${startTime}\` إلى: \`${endTime}\``,
      { parse_mode: 'Markdown' }
    );
  } catch (e) { console.error(`[WORKER] [TRIM] Status msg error: ${e.message}`); return; }

  await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'started').catch(() => {});

  let lastEditTime = 0;
  let trimProgressTick = 0;
  const onProgress = async (info) => {
    const now = Date.now();
    if (now - lastEditTime < 3000) return;
    lastEditTime = now;
    trimProgressTick++;
    const pct = info.percent || 0;
    const bar = buildProgressBar(pct);
    const speedLine = info.speed ? `\n⚡ السرعة: ${info.speed}` : '';
    const etaLine   = info.eta   ? `\n⏳ المتبقي: ${info.eta}` : '';
    try {
      await bot.editMessageText(
        `✂️ *تقطيع — جاري التحميل...*\n\n\`[${bar}]\` ${pct.toFixed(0)}%${speedLine}${etaLine}\n\n⏱ \`${startTime}\` → \`${endTime}\``,
        { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' }
      );
    } catch (_) {}
  };

  let filePath = null;
  let trimmedPath = null;

  try {
    const result = await downloadWithRetry(url, quality, 3, onProgress);
    filePath = result.filePath;

    console.log(`[WORKER] [TRIM] Download done — trimming with ffmpeg`);
    try {
      await bot.editMessageText(
        `✂️ *جاري التقطيع بـ ffmpeg...*\n⏱ \`${startTime}\` → \`${endTime}\``,
        { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' }
      );
    } catch (_) {}

    trimmedPath = await trimVideo(filePath, startTime, endTime);

    try {
      await bot.editMessageText(
        `📤 *جاري الإرسال...*\n✂️ ${platform} | ${qualityLabel}`,
        { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' }
      );
    } catch (_) {}

    const caption =
      `✅ *تم التقطيع بنجاح*\n` +
      `📌 ${platform} | ${qualityLabel}\n` +
      `⏱ من \`${startTime}\` إلى \`${endTime}\``;

    if (quality === 'audio') {
      await bot.sendAudio(chatId, trimmedPath, { caption, parse_mode: 'Markdown' });
    } else {
      await bot.sendVideo(chatId, trimmedPath, { caption, parse_mode: 'Markdown', supports_streaming: true });
    }

    await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'success').catch(() => {});
    await db.incrementDownloads().catch(() => {});
    try { await bot.deleteMessage(chatId, statusMsg.message_id); } catch (_) {}
    console.log(`[WORKER] [TRIM] ✅ Done — user:${userId}`);

  } catch (err) {
    console.error(`[WORKER] [TRIM] ❌ Failed — user:${userId}: ${err.message}`);
    errorLog.logError('[TRIM]', err.message, `user:${userId} ${startTime}→${endTime}`);
    try {
      await bot.editMessageText(
        `❌ *فشل التقطيع*\n${err.message}`,
        { chat_id: chatId, message_id: statusMsg.message_id, parse_mode: 'Markdown' }
      );
    } catch (_) {}
    await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'failed').catch(() => {});
  } finally {
    if (filePath) cleanup(filePath);
    if (trimmedPath && trimmedPath !== filePath) cleanup(trimmedPath);
  }
}

// ─────────────────────────────────────────
// [WORKER] Platform auto-split executor
// Downloads at best quality, splits into equal clips per platform limits,
// then sends each clip as a numbered message.
// ─────────────────────────────────────────
async function startPlatformSplitDownload(bot, chatId, userId, username, url, cfg) {
  const platform = detectPlatform(url) || 'unknown';
  const jobId    = `split_${userId}_${Date.now()}`;
  let progressMsgId = null;
  let filePath   = null;

  console.log(`[WORKER] [SPLIT] Starting — user:${userId} platform:${platform} → ${cfg.label} maxSecs:${cfg.maxSecs}`);

  try {
    const m = await bot.sendMessage(chatId,
      `${cfg.emoji} *جاري التحميل للتقطيع...*\n` +
      `📌 المنصة: *${platform}* → *${cfg.label}*\n` +
      `⏳ يُرجى الانتظار...`,
      { parse_mode: 'Markdown' }
    );
    progressMsgId = m.message_id;
  } catch (_) {}

  // Download at best quality
  try {
    const updateProgress = async (text) => {
      if (!progressMsgId) return;
      try { await bot.editMessageText(text, { chat_id: chatId, message_id: progressMsgId, parse_mode: 'Markdown' }); } catch (_) {}
    };

    let splitTick = 0;
    let splitLastEdit = 0;
    const result = await downloadWithRetry(
      url, 'best', 3,
      async (info) => {
        const now = Date.now();
        if (now - splitLastEdit < 3000) return;
        splitLastEdit = now;
        splitTick++;
        const pct = info.percent || 0;
        const bar = buildProgressBar(pct);
        const speedLine = info.speed ? `\n⚡ السرعة: ${info.speed}` : '';
        const etaLine   = info.eta   ? `\n⏳ المتبقي: ${info.eta}` : '';
        await updateProgress(
          `${cfg.emoji} *تحميل للتقطيع...*\n\n\`[${bar}]\` ${pct.toFixed(0)}%${speedLine}${etaLine}\n\n📌 *${cfg.label}*`
        );
      },
      async () => {
        console.log(`[WORKER] [SPLIT] Fallback triggered — user:${userId}`);
        await updateProgress(`${cfg.emoji} *تحميل للتقطيع...*\n🌐 الخوادم الرئيسية تعذّرت — تجربة الخوادم الاحتياطية...`);
      },
      async (stageLabel) => {
        console.log(`[WORKER] [SPLIT] Stage → ${stageLabel} — user:${userId}`);
        await updateProgress(`${cfg.emoji} *تحميل للتقطيع...*\n🖥 الخادم: ${stageLabel}`);
      }
    );
    filePath = result.filePath;
    console.log(`[WORKER] [SPLIT] Download done — splitting into ≤${cfg.maxSecs}s clips`);
  } catch (err) {
    console.error(`[WORKER] [SPLIT] Download failed — user:${userId}: ${err.message}`);
    try {
      await bot.editMessageText(
        `❌ *فشل التحميل*\n\`${err.message.slice(0, 200)}\``,
        { chat_id: chatId, message_id: progressMsgId, parse_mode: 'Markdown' }
      );
    } catch (_) {}
    return;
  }

  // Splitting indicator
  try {
    await bot.editMessageText(
      `${cfg.emoji} *جاري التقطيع...*\n✂️ يتم تقطيع الفيديو إلى أجزاء بحد أقصى *${cfg.maxSecs} ثانية*`,
      { chat_id: chatId, message_id: progressMsgId, parse_mode: 'Markdown' }
    );
  } catch (_) {}

  let clips = [];
  try {
    clips = await splitVideoIntoClips(filePath, cfg.maxSecs, jobId);
    console.log(`[WORKER] [SPLIT] Created ${clips.length} clip(s) — user:${userId}`);
  } catch (err) {
    console.error(`[WORKER] [SPLIT] Split failed: ${err.message}`);
    try {
      await bot.editMessageText(
        `❌ *فشل التقطيع*\n\`${err.message.slice(0, 200)}\``,
        { chat_id: chatId, message_id: progressMsgId, parse_mode: 'Markdown' }
      );
    } catch (_) {}
    cleanup(filePath);
    return;
  }

  try { await bot.deleteMessage(chatId, progressMsgId); } catch (_) {}

  // Send each clip
  for (const clip of clips) {
    const caption = `🎬 الجزء ${clip.index} / ${clip.total} — ${cfg.emoji} ${cfg.label}`;
    try {
      await bot.sendVideo(chatId, clip.path, {
        caption,
        supports_streaming: true,
        reply_markup: {
          inline_keyboard: [[
            { text: `📥 الجزء ${clip.index} من ${clip.total}`, callback_data: 'platform_info' },
          ]],
        },
      });
      console.log(`[WORKER] [SPLIT] Sent clip ${clip.index}/${clip.total} — user:${userId}`);
    } catch (sendErr) {
      console.error(`[WORKER] [SPLIT] Failed to send clip ${clip.index}: ${sendErr.message}`);
      try { await bot.sendMessage(chatId, `⚠️ تعذر إرسال الجزء ${clip.index}.`); } catch (_) {}
    }
    cleanup(clip.path);
  }

  cleanup(filePath);

  try {
    await bot.sendMessage(chatId,
      `✅ *اكتمل التقطيع*\n📦 تم إرسال *${clips.length}* جزء — ${cfg.emoji} *${cfg.label}*`,
      { parse_mode: 'Markdown' }
    );
  } catch (_) {}

  console.log(`[WORKER] [SPLIT] ✅ Done — user:${userId} clips:${clips.length}`);
  groupLogger.logAdminAction(bot, `✂️ Split done — user:${userId} @${username || '?'} → ${cfg.label} (${clips.length} clips) | ${url}`).catch(() => {});
}

async function startFormatDownload(bot, chatId, userId, username, url, quality, formatKey) {
  const platform = detectPlatform(url) || 'unknown';
  const preset = FORMAT_PRESETS[formatKey];
  if (!preset) {
    try { await bot.sendMessage(chatId, '⚠️ تنسيق غير معروف.'); } catch (_) {}
    return;
  }
  const jobId = `fmt_${userId}_${Date.now()}`;
  let progressMsgId = null;
  let filePath = null;
  let formattedPath = null;

  console.log(`[WORKER] [FORMAT] Starting — user:${userId} platform:${platform} quality:${quality} → ${preset.label} (${preset.width}x${preset.height})`);
  const t0 = Date.now();
  await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'started').catch(() => {});

  try {
    const m = await bot.sendMessage(chatId,
      `${preset.emoji} *جاري التحميل للتنسيق...*\n` +
      `📌 المنصة: *${platform}* → *${preset.label}* (${preset.aspect})\n` +
      `⏳ يُرجى الانتظار...`,
      { parse_mode: 'Markdown' }
    );
    progressMsgId = m.message_id;
  } catch (_) {}

  const updateProgress = async (text) => {
    if (!progressMsgId) return;
    try { await bot.editMessageText(text, { chat_id: chatId, message_id: progressMsgId, parse_mode: 'Markdown' }); } catch (_) {}
  };

  try {
    let lastEdit = 0;
    const result = await downloadWithRetry(
      url, quality, 3,
      async (info) => {
        const now = Date.now();
        if (now - lastEdit < 3000) return;
        lastEdit = now;
        const pct = info.percent || 0;
        const bar = buildProgressBar(pct);
        const speedLine = info.speed ? `\n⚡ السرعة: ${info.speed}` : '';
        const etaLine   = info.eta   ? `\n⏳ المتبقي: ${info.eta}` : '';
        await updateProgress(
          `${preset.emoji} *تحميل للتنسيق...*\n\n\`[${bar}]\` ${pct.toFixed(0)}%${speedLine}${etaLine}\n\n📌 *${preset.label}* (${preset.aspect})`
        );
      },
      async () => {
        console.log(`[WORKER] [FORMAT] Fallback triggered — user:${userId}`);
        await updateProgress(`${preset.emoji} *تحميل للتنسيق...*\n🌐 تجربة الخوادم الاحتياطية...`);
      },
      async (stageLabel) => {
        console.log(`[WORKER] [FORMAT] Stage → ${stageLabel} — user:${userId}`);
        await updateProgress(`${preset.emoji} *تحميل للتنسيق...*\n🖥 الخادم: ${stageLabel}`);
      }
    );
    filePath = result.filePath;
    console.log(`[WORKER] [FORMAT] Download done — formatting to ${preset.width}x${preset.height}`);
  } catch (err) {
    console.error(`[WORKER] [FORMAT] Download failed — user:${userId}: ${err.message}`);
    metrics.recordFailure(platform);
    await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'failed').catch(() => {});
    try {
      await bot.editMessageText(
        `❌ *فشل التحميل*\n\`${err.message.slice(0, 200)}\``,
        { chat_id: chatId, message_id: progressMsgId, parse_mode: 'Markdown' }
      );
    } catch (_) {}
    return;
  }

  const _path = require('path');
  const expectedFormatPath = _path.join(__dirname, 'temp', `${jobId}_formatted.mp4`);
  try {
    await updateProgress(
      `${preset.emoji} *جاري التنسيق...*\n🎬 تحويل إلى *${preset.label}* (${preset.width}×${preset.height})` +
      (preset.maxSecs ? `\n⏱ الحد الأقصى: *${preset.maxSecs} ثانية*` : '')
    );
    formattedPath = await formatVideo(filePath, preset, jobId);
    console.log(`[WORKER] [FORMAT] Format done — user:${userId}`);
  } catch (err) {
    console.error(`[WORKER] [FORMAT] Format failed — user:${userId}: ${err.message}`);
    await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'failed').catch(() => {});
    try {
      await bot.editMessageText(
        `❌ *فشل التنسيق*\n\`${err.message.slice(0, 200)}\``,
        { chat_id: chatId, message_id: progressMsgId, parse_mode: 'Markdown' }
      );
    } catch (_) {}
    cleanup(filePath);
    cleanup(expectedFormatPath);
    return;
  }

  cleanup(filePath);

  try {
    await updateProgress(`${preset.emoji} *جاري الإرسال...*`);
  } catch (_) {}

  try {
    const caption = `${preset.emoji} *${preset.label}*\n📐 ${preset.aspect} (${preset.width}×${preset.height})` +
      (preset.maxSecs ? `\n⏱ ${preset.maxSecs}ث` : '');
    await bot.sendVideo(chatId, formattedPath, {
      caption,
      parse_mode: 'Markdown',
      supports_streaming: true,
    });
    const dur = ((Date.now() - t0) / 1000).toFixed(1);
    metrics.recordSuccess(platform, Date.now() - t0);
    await db.saveDownload(userId, username || 'unknown', url, platform, quality, 'success').catch(() => {});
    await db.incrementDownloads().catch(() => {});
    console.log(`[WORKER] [FORMAT] ✅ Sent — user:${userId} time:${dur}s`);
    try { await bot.deleteMessage(chatId, progressMsgId); } catch (_) {}
  } catch (sendErr) {
    console.error(`[WORKER] [FORMAT] Send failed — user:${userId}: ${sendErr.message}`);
    try {
      await bot.editMessageText(
        `❌ *فشل الإرسال*\n\`${sendErr.message.slice(0, 200)}\``,
        { chat_id: chatId, message_id: progressMsgId, parse_mode: 'Markdown' }
      );
    } catch (_) {}
  }

  cleanup(formattedPath);
  groupLogger.logAdminAction(bot, `🎬 Format done — user:${userId} @${username || '?'} → ${preset.label} (${preset.aspect}) | ${url}`).catch(() => {});
}

module.exports = {
  startDownload,
  startTrimDownload,
  startPlatformSplitDownload,
  startFormatDownload,
  uploadToChannel,
  extractFileId,
  retryState,
};
