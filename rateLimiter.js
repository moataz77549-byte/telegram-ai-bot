const userRequests = new Map();

/**
 * نظام Rate Limit داخلي بسيط
 * يمنع المستخدم من إرسال أكثر من عدد معين من الرسائل في دقيقة واحدة
 */
function isRateLimited(userId, limit = 10, windowMs = 60000) {
  const now = Date.now();
  const userStats = userRequests.get(userId) || { count: 0, startTime: now };

  if (now - userStats.startTime > windowMs) {
    // إعادة تعيين النافذة الزمنية
    userStats.count = 1;
    userStats.startTime = now;
    userRequests.set(userId, userStats);
    return false;
  }

  userStats.count++;
  userRequests.set(userId, userStats);

  return userStats.count > limit;
}

module.exports = { isRateLimited };
