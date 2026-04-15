/**
 * groupLogger.js
 *
 * Sends formatted HTML log messages to a private admin group.
 * All functions are fire-and-forget — failures are caught silently
 * so a missing group or permission error never crashes the bot.
 *
 * Configured by:  ADMIN_GROUP_ID  env var (default: -1003759098246)
 */

const ADMIN_GROUP_ID = process.env.ADMIN_GROUP_ID || '-1003759098246';

// ─────────────────────────────────────────
// Escape HTML special chars (Telegram HTML parse mode)
// ─────────────────────────────────────────
function esc(str) {
  if (typeof str !== 'string') return String(str ?? '');
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

// ─────────────────────────────────────────
// Core send — all other functions call this
// ─────────────────────────────────────────
async function send(bot, html) {
  if (!bot || !ADMIN_GROUP_ID) return;
  try {
    await bot.sendMessage(ADMIN_GROUP_ID, html, {
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  } catch (e) {
    // Log silently — never propagate so main bot loop is unaffected
    console.error('[GroupLog] ⚠️  Failed to send to admin group:', e.message);
  }
}

// ─────────────────────────────────────────
// #New_User
// Fired when a user runs /start for the FIRST TIME
// ─────────────────────────────────────────
async function logNewUser(bot, user) {
  const firstName = esc(user.first_name || '');
  const lastName  = esc(user.last_name  || '');
  const fullName  = [firstName, lastName].filter(Boolean).join(' ') || 'بدون اسم';
  const uname     = user.username ? `@${esc(user.username)}` : '—';

  await send(bot,
    `#New_User\n` +
    `👤 <b>الاسم:</b> ${fullName}\n` +
    `🆔 <b>ID:</b> <code>${user.id}</code>\n` +
    `📌 <b>Username:</b> ${uname}`
  );
}

// ─────────────────────────────────────────
// #Download_Request
// Fired when a user submits a URL for download
// ─────────────────────────────────────────
async function logDownloadRequest(bot, user, url, platform) {
  const name     = esc(user.first_name || 'مجهول');
  const uname    = user.username ? ` (@${esc(user.username)})` : '';
  const shortUrl = url.length > 70 ? url.slice(0, 70) + '…' : url;

  await send(bot,
    `#Download_Request\n` +
    `👤 <b>المستخدم:</b> ${name}${uname} — <code>${user.id}</code>\n` +
    `🌐 <b>المنصة:</b> ${esc(platform || 'غير معروف')}\n` +
    `🔗 <b>الرابط:</b> <a href="${esc(url)}">${esc(shortUrl)}</a>`
  );
}

// ─────────────────────────────────────────
// #Success
// Fired after a file is successfully delivered
// ─────────────────────────────────────────
async function logSuccess(bot, userId, platform, quality) {
  await send(bot,
    `#Success\n` +
    `✅ <b>تم التوصيل</b> → <code>${userId}</code>\n` +
    `📌 ${esc(platform || '?')} | ${esc(quality || '?')}`
  );
}

// ─────────────────────────────────────────
// #Error
// Fired when a download task fails
// ─────────────────────────────────────────
async function logError(bot, userId, platform, quality, errMsg) {
  const short = esc((errMsg || 'خطأ غير معروف').slice(0, 150));
  await send(bot,
    `#Error\n` +
    `❌ <b>فشل التحميل</b> → <code>${userId}</code>\n` +
    `📌 ${esc(platform || '?')} | ${esc(quality || '?')}\n` +
    `⚠️ <code>${short}</code>`
  );
}

// ─────────────────────────────────────────
// #User_Message
// Fired when a user sends plain text that is NOT a URL or command
// Allows admins to read user queries and feedback in real-time
// ─────────────────────────────────────────
async function logUserMessage(bot, user, text) {
  const name   = esc(user.first_name || 'مجهول');
  const uname  = user.username ? ` (@${esc(user.username)})` : '';
  const preview = esc(text.length > 300 ? text.slice(0, 300) + '…' : text);

  await send(bot,
    `#User_Message\n` +
    `👤 <b>${name}</b>${uname} — <code>${user.id}</code>\n` +
    `💬 ${preview}`
  );
}

module.exports = { send, logNewUser, logDownloadRequest, logSuccess, logError, logUserMessage };
