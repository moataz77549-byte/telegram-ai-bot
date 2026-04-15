'use strict';

const WINDOW_SIZE = 100;

class PlatformMetrics {
  constructor() {
    this._platforms = new Map();
    this._global = this._emptyBucket();
  }

  _emptyBucket() {
    return {
      total: 0,
      success: 0,
      fail: 0,
      durations: [],
      lastErrors: [],
      recentErrorTimestamps: [],
    };
  }

  _getBucket(platform) {
    if (!this._platforms.has(platform)) {
      this._platforms.set(platform, this._emptyBucket());
    }
    return this._platforms.get(platform);
  }

  recordSuccess(platform, durationMs) {
    const b = this._getBucket(platform || 'unknown');
    b.total++;
    b.success++;
    b.durations.push(durationMs);
    if (b.durations.length > WINDOW_SIZE) b.durations.shift();

    this._global.total++;
    this._global.success++;
    this._global.durations.push(durationMs);
    if (this._global.durations.length > WINDOW_SIZE) this._global.durations.shift();
  }

  recordFailure(platform, errorMsg) {
    const b = this._getBucket(platform || 'unknown');
    b.total++;
    b.fail++;
    b.lastErrors.push({ msg: (errorMsg || '').substring(0, 120), ts: Date.now() });
    if (b.lastErrors.length > 10) b.lastErrors.shift();
    b.recentErrorTimestamps.push(Date.now());
    if (b.recentErrorTimestamps.length > 50) b.recentErrorTimestamps.shift();

    this._global.total++;
    this._global.fail++;
    this._global.recentErrorTimestamps.push(Date.now());
    if (this._global.recentErrorTimestamps.length > 50) this._global.recentErrorTimestamps.shift();
  }

  getRecentErrorCount(platform, windowMs = 5 * 60 * 1000) {
    const b = platform ? this._getBucket(platform) : this._global;
    const cutoff = Date.now() - windowMs;
    return b.recentErrorTimestamps.filter(ts => ts > cutoff).length;
  }

  getPlatformStats(platform) {
    const b = this._getBucket(platform);
    const avgMs = b.durations.length > 0
      ? Math.round(b.durations.reduce((a, c) => a + c, 0) / b.durations.length)
      : 0;
    const rate = b.total > 0 ? ((b.success / b.total) * 100).toFixed(1) : '0.0';
    return {
      total: b.total,
      success: b.success,
      fail: b.fail,
      successRate: rate + '%',
      avgDurationMs: avgMs,
      avgDurationSec: (avgMs / 1000).toFixed(1),
      lastErrors: b.lastErrors.slice(-3),
    };
  }

  getAllStats() {
    const result = {};
    for (const [platform] of this._platforms) {
      result[platform] = this.getPlatformStats(platform);
    }
    return result;
  }

  getGlobalStats() {
    const avgMs = this._global.durations.length > 0
      ? Math.round(this._global.durations.reduce((a, c) => a + c, 0) / this._global.durations.length)
      : 0;
    const rate = this._global.total > 0
      ? ((this._global.success / this._global.total) * 100).toFixed(1) : '0.0';
    return {
      total: this._global.total,
      success: this._global.success,
      fail: this._global.fail,
      successRate: rate + '%',
      avgDurationMs: avgMs,
      avgDurationSec: (avgMs / 1000).toFixed(1),
    };
  }

  getSummaryText() {
    const g = this.getGlobalStats();
    let text = `📊 *أداء التحميل*\n`;
    text += `إجمالي: ${g.total} | نجاح: ${g.successRate} | متوسط: ${g.avgDurationSec}s\n`;

    for (const [platform] of this._platforms) {
      const s = this.getPlatformStats(platform);
      text += `\n▸ *${platform}*: ${s.total} تحميل | ${s.successRate} نجاح | ${s.avgDurationSec}s`;
    }
    return text;
  }
}

module.exports = new PlatformMetrics();
