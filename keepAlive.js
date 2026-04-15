/**
 * keepAlive.js
 *
 * Adds lightweight health-check routes to the existing Express app.
 * Compatible with UptimeRobot, BetterUptime, and any HTTP monitor.
 *
 * Routes added:
 *   GET /         → "Bot is alive" (already in server.js — upgraded below)
 *   GET /ping     → plain-text "pong"
 *   GET /health   → JSON { status, uptime, memory, timestamp }
 */

const startTime = Date.now();

function keepAlive(app) {
  if (!app) {
    console.error('[KeepAlive] No Express app provided — skipping');
    return;
  }

  let downloadQueue, memCacheMod, metricsMod;
  try { downloadQueue = require('./queue'); } catch (_) {}
  try { memCacheMod   = require('./utils/memCache'); } catch (_) {}
  try { metricsMod    = require('./utils/metrics'); } catch (_) {}

  app.get('/ping', (req, res) => {
    res.status(200).send('pong');
  });

  app.get('/health', (req, res) => {
    const uptimeSec = Math.floor((Date.now() - startTime) / 1000);
    const memMB     = (process.memoryUsage().rss / 1024 / 1024).toFixed(1);

    const data = {
      status:    'ok',
      uptime:    `${Math.floor(uptimeSec / 3600)}h ${Math.floor((uptimeSec % 3600) / 60)}m`,
      uptimeSec,
      memoryMB:  parseFloat(memMB),
      timestamp: new Date().toISOString(),
    };

    if (downloadQueue) {
      data.queue = {
        active:  downloadQueue.activeCount,
        waiting: downloadQueue.waitingCount,
        dedupe:  downloadQueue.dedupeCount,
      };
    }

    if (memCacheMod) data.l1Cache = memCacheMod.stats;
    if (metricsMod)  data.performance = metricsMod.getGlobalStats();

    res.status(200).json(data);
  });

  const port = process.env.PORT || 5000;
  console.log(`[KeepAlive] Health endpoints registered on port ${port}`);
  console.log(`[KeepAlive]   GET /ping   → pong`);
  console.log(`[KeepAlive]   GET /health → JSON status`);
}

module.exports = keepAlive;
