/**
 * sysmon.js — System resource monitor
 * RAM, CPU, disk, uptime, temp-dir size
 * Pure Node.js (os module + df/du shell commands)
 */
const os   = require('os');
const path = require('path');
const { execSync } = require('child_process');

// ─────────────────────────────────────────
// CPU — two-snapshot method
// ─────────────────────────────────────────
function _cpuSnapshot() {
  let user = 0, nice = 0, sys = 0, idle = 0, irq = 0;
  for (const cpu of os.cpus()) {
    user += cpu.times.user;
    nice += cpu.times.nice;
    sys  += cpu.times.sys;
    idle += cpu.times.idle;
    irq  += cpu.times.irq;
  }
  return { idle, total: user + nice + sys + idle + irq };
}

let _prevSnapshot = _cpuSnapshot();
// Refresh snapshot every 5 s so the next call gets an accurate delta
setInterval(() => { _prevSnapshot = _cpuSnapshot(); }, 5000).unref();

/**
 * Returns estimated CPU usage % since last 5-second snapshot.
 */
function getCpuPercent() {
  const current  = _cpuSnapshot();
  const idleDiff = current.idle  - _prevSnapshot.idle;
  const totDiff  = current.total - _prevSnapshot.total;
  if (totDiff === 0) return 0;
  return Math.min(100, Math.max(0, 100 - (idleDiff / totDiff) * 100));
}

// ─────────────────────────────────────────
// RAM
// ─────────────────────────────────────────
function getRam() {
  const total = os.totalmem();
  const free  = os.freemem();
  const used  = total - free;
  return {
    usedMB:  Math.round(used  / 1024 / 1024),
    freeMB:  Math.round(free  / 1024 / 1024),
    totalMB: Math.round(total / 1024 / 1024),
    percent: (used / total * 100).toFixed(1),
  };
}

// ─────────────────────────────────────────
// Disk  (df -BM)
// ─────────────────────────────────────────
function getDisk(dir = process.cwd()) {
  try {
    const out   = execSync(`df -BM "${dir}" 2>/dev/null | tail -1`, { timeout: 4000 }).toString().trim();
    const parts = out.split(/\s+/);
    // Filesystem  SizeMB  UsedMB  AvailMB  Use%  Mountpoint
    return {
      totalMB: parseInt(parts[1]) || 0,
      usedMB:  parseInt(parts[2]) || 0,
      freeMB:  parseInt(parts[3]) || 0,
      percent: parts[4] || '?',
    };
  } catch (_) {
    return { totalMB: 0, usedMB: 0, freeMB: 0, percent: 'N/A' };
  }
}

// ─────────────────────────────────────────
// Temp dir size  (du -sm)
// ─────────────────────────────────────────
function getTempDirSize(tempDir) {
  try {
    const out = execSync(`du -sm "${tempDir}" 2>/dev/null`, { timeout: 4000 }).toString().trim();
    return parseInt(out.split(/\s+/)[0]) || 0;
  } catch (_) { return 0; }
}

// ─────────────────────────────────────────
// Process uptime  (hh h mm m)
// ─────────────────────────────────────────
function getUptime() {
  const s = Math.floor(process.uptime());
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return `${h}h ${m}m`;
}

// ─────────────────────────────────────────
// Mini progress bar for system stats  ████░░░░
// ─────────────────────────────────────────
function statBar(percent, width = 8) {
  const p      = Math.min(100, Math.max(0, parseFloat(percent) || 0));
  const filled = Math.round(p / 100 * width);
  return '█'.repeat(filled) + '░'.repeat(width - filled);
}

module.exports = { getCpuPercent, getRam, getDisk, getTempDirSize, getUptime, statBar };
