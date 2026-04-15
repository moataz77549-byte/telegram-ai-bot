/**
 * admin/panel.js
 *
 * Extended admin-panel handlers that complement the inline handlers
 * already defined in bot.js. Each function receives the `bot` instance
 * so it can send messages independently of the main callback flow.
 *
 * Handlers provided here (referenced by bot.js callback router):
 *   handleSettings   — feature-toggle menu
 *   handleToggle     — toggle a specific feature flag
 *   handleUsers      — paginated user list with per-user deep links
 *   handleUser       — single user detail + VIP/ban action buttons
 *   handleUserOp     — apply VIP / ban / unban to a user
 *   handleSearch     — prompt admin to enter a user ID for lookup
 */

'use strict';

const db       = require('../db');
const features = require('../utils/features');

const PAGE_SIZE = 10; // users per page

// ─────────────────────────────────────────
// Feature labels for the settings menu
// ─────────────────────────────────────────
const FEATURE_FLAGS = [
  { key: 'downloads_enabled', label: '📥 التحميلات'   },
  { key: 'trimming_enabled',  label: '✂️ التقطيع'     },
  { key: 'cache_enabled',     label: '⚡ الكاش'        },
  { key: 'proxy_enabled',     label: '🌐 البروكسي'    },
  { key: 'vip_enabled',       label: '👑 نظام VIP'    },
];

// ─────────────────────────────────────────
// handleSettings — show feature toggles
// ─────────────────────────────────────────
async function handleSettings(bot, chatId) {
  const rows = await Promise.all(
    FEATURE_FLAGS.map(async (f) => {
      const val = await db.getSetting(f.key).catch(() => null);
      const on  = val !== '0' && val !== 'false';
      const icon = on ? '✅' : '❌';
      return [{
        text: `${icon} ${f.label}`,
        callback_data: `admin:toggle:${f.key}`,
      }];
    })
  );

  rows.push([{ text: '🔙 رجوع', callback_data: 'admin:refresh' }]);

  try {
    await bot.sendMessage(chatId,
      `⚙️ *إعدادات المميزات*\n\nاضغط على أي ميزة لتفعيلها أو تعطيلها:`,
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: rows },
      }
    );
  } catch (_) {}
}

// ─────────────────────────────────────────
// handleToggle — toggle a feature flag
// ─────────────────────────────────────────
async function handleToggle(bot, chatId, flag) {
  const key  = features.normaliseKey(flag);
  const newOn = await features.toggleFeature(key);
  const label = FEATURE_FLAGS.find(f => f.key === key)?.label || key;
  const icon  = newOn ? '✅ مفعّل' : '❌ معطّل';

  try {
    await bot.sendMessage(chatId,
      `⚙️ *تم التحديث*\n\n${label}: ${icon}`,
      { parse_mode: 'Markdown' }
    );
  } catch (_) {}

  // Refresh settings menu
  await handleSettings(bot, chatId);
}

// ─────────────────────────────────────────
// handleUsers — paginated user list
// ─────────────────────────────────────────
async function handleUsers(bot, chatId, page = 0) {
  const allUsers = await db.getAllUserIds().catch(() => []);
  const total    = allUsers.length;
  const start    = page * PAGE_SIZE;
  const slice    = allUsers.slice(start, start + PAGE_SIZE);

  if (total === 0) {
    try { await bot.sendMessage(chatId, '👥 لا يوجد مستخدمون مسجّلون.'); } catch (_) {}
    return;
  }

  const lines = slice.map((u, i) =>
    `${start + i + 1}. \`${u.user_id}\` — ${u.username ? '@' + u.username : 'بدون اسم'}`
  );

  const navButtons = [];
  if (page > 0)                           navButtons.push({ text: '◀️ السابق', callback_data: `admin:users:${page - 1}` });
  if (start + PAGE_SIZE < total)          navButtons.push({ text: 'التالي ▶️', callback_data: `admin:users:${page + 1}` });

  const keyboard = [
    ...slice.map(u => [{ text: `👤 ${u.username || u.user_id}`, callback_data: `admin:user:${u.user_id}` }]),
    ...(navButtons.length ? [navButtons] : []),
    [{ text: '🔙 رجوع', callback_data: 'admin:refresh' }],
  ];

  try {
    await bot.sendMessage(chatId,
      `👥 *المستخدمون (${total})*\n` +
      `الصفحة ${page + 1}/${Math.ceil(total / PAGE_SIZE)}\n\n` +
      lines.join('\n'),
      {
        parse_mode: 'Markdown',
        reply_markup: { inline_keyboard: keyboard },
      }
    );
  } catch (_) {}
}

// ─────────────────────────────────────────
// handleUser — single user detail
// ─────────────────────────────────────────
async function handleUser(bot, chatId, userId) {
  const uid  = Number(userId);
  const user = await db.getUserById(uid).catch(() => null);

  if (!user) {
    try { await bot.sendMessage(chatId, `⚠️ المستخدم \`${uid}\` غير موجود.`, { parse_mode: 'Markdown' }); } catch (_) {}
    return;
  }

  const vipLabel    = user.is_vip    ? '👑 نعم' : '✖️ لا';
  const bannedLabel = user.is_banned ? '🚫 نعم' : '✅ لا';

  const vipToggleText    = user.is_vip    ? '👑 إزالة VIP'   : '👑 منح VIP';
  const banToggleText    = user.is_banned ? '✅ رفع الحظر'   : '🚫 حظر';
  const vipNewVal        = user.is_vip    ? '0' : '1';
  const banNewVal        = user.is_banned ? '0' : '1';

  try {
    await bot.sendMessage(chatId,
      `👤 *معلومات المستخدم*\n\n` +
      `🆔 ID: \`${user.user_id}\`\n` +
      `👤 اسم المستخدم: ${user.username ? '@' + user.username : 'بدون اسم'}\n` +
      `👑 VIP: ${vipLabel}\n` +
      `🚫 محظور: ${bannedLabel}\n` +
      `📅 الانضمام: ${user.joined_at || 'غير معروف'}`,
      {
        parse_mode: 'Markdown',
        reply_markup: {
          inline_keyboard: [
            [
              { text: vipToggleText, callback_data: `admin:set:vip:${uid}:${vipNewVal}`  },
              { text: banToggleText, callback_data: `admin:set:ban:${uid}:${banNewVal}` },
            ],
            [{ text: '🔙 رجوع للقائمة', callback_data: 'admin:users:0' }],
          ],
        },
      }
    );
  } catch (_) {}
}

// ─────────────────────────────────────────
// handleUserOp — set VIP or ban on a user
// ─────────────────────────────────────────
async function handleUserOp(bot, chatId, field, userId, value) {
  const uid  = Number(userId);
  const on   = value === '1';

  try {
    if (field === 'vip') {
      await db.setVip(uid, on);
      const msg = on ? `👑 تم منح VIP للمستخدم \`${uid}\`` : `👑 تم إلغاء VIP للمستخدم \`${uid}\``;
      await bot.sendMessage(chatId, msg, { parse_mode: 'Markdown' });
    } else if (field === 'banned') {
      await db.setBanned(uid, on);
      const msg = on ? `🚫 تم حظر المستخدم \`${uid}\`` : `✅ تم رفع الحظر عن المستخدم \`${uid}\``;
      await bot.sendMessage(chatId, msg, { parse_mode: 'Markdown' });
    } else {
      await bot.sendMessage(chatId, `⚠️ عملية غير معروفة: ${field}`);
    }
  } catch (e) {
    try { await bot.sendMessage(chatId, `❌ خطأ: ${e.message}`); } catch (_) {}
  }

  // Refresh user card
  await handleUser(bot, chatId, userId);
}

// ─────────────────────────────────────────
// handleSearch — prompt admin to find user by ID
// ─────────────────────────────────────────
async function handleSearch(bot, chatId) {
  try {
    await bot.sendMessage(chatId,
      `🔍 *بحث عن مستخدم*\n\n` +
      `أرسل رقم ID المستخدم الذي تريد البحث عنه.\n` +
      `_مثال: \`123456789\`_`,
      { parse_mode: 'Markdown' }
    );
  } catch (_) {}
}

module.exports = {
  handleSettings,
  handleToggle,
  handleUsers,
  handleUser,
  handleUserOp,
  handleSearch,
};
