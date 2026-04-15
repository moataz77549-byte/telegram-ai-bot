/**
 * queue.js — In-memory priority download queue with job deduplication
 *
 * VIP users are inserted at the front of the pending list (fast lane).
 * Regular users are appended at the back (FIFO within their tier).
 *
 * Max concurrent yt-dlp processes : 5
 * Max pending (waiting) tasks      : 10 (enforced by caller in bot.js)
 *
 * Deduplication:
 *   addDeduped(key, fn, isVip) — if a job with the same key is already
 *   queued or running, it returns null instead of adding a duplicate.
 *   This prevents two users requesting the same URL+quality from
 *   triggering two parallel yt-dlp downloads.
 *
 * Logging tags emitted here: [QUEUE]
 */

'use strict';

const crypto = require('crypto');

/** SHA-1 hash of a string — used as a stable job key */
function jobKey(str) {
  return crypto.createHash('sha1').update(str).digest('hex');
}

let _jobSeq = 0;

class DownloadQueue {
  constructor(maxConcurrent = 5) {
    this.maxConcurrent = maxConcurrent;
    this.running       = 0;
    this.pending       = [];
    this._dedupeMap    = new Map(); // key → { promise, subscribers: [fn] }
  }

  /**
   * Add a task to the queue (no deduplication).
   * @param {Function} fn    - Async function to execute
   * @param {boolean} isVip  - If true, task is front-queued (VIP fast lane)
   * @returns {Promise}      - Resolves/rejects when the task finishes
   */
  add(fn, isVip = false) {
    return new Promise((resolve, reject) => {
      const jobId = ++_jobSeq;
      const item  = { fn, resolve, reject, jobId, isVip, queuedAt: Date.now() };

      if (isVip) {
        this.pending.unshift(item);
        console.log(`[QUEUE] Job #${jobId} enqueued (VIP) — waiting:${this.pending.length} running:${this.running}`);
      } else {
        this.pending.push(item);
        console.log(`[QUEUE] Job #${jobId} enqueued — waiting:${this.pending.length} running:${this.running}`);
      }

      this._next();
    });
  }

  /**
   * Add a task with deduplication and multi-user fan-out.
   *
   * If the same key is already queued or running:
   *   - Returns { duplicate: true, promise } — the promise resolves when
   *     the original job finishes, so the caller can deliver the cached result.
   *   - An optional subscriber callback is registered and will be called
   *     when the original job completes.
   *
   * If the key is new:
   *   - Returns { duplicate: false, promise } — the promise is the new job.
   *
   * @param {string}   key        - Stable identifier (e.g. sha1 of url+quality)
   * @param {Function} fn         - Async function to execute
   * @param {boolean}  isVip      - VIP fast lane
   * @param {Function} [onDone]   - Optional subscriber called when the original finishes
   * @returns {{ duplicate: boolean, promise: Promise }}
   */
  addDeduped(key, fn, isVip = false, onDone = null) {
    if (this._dedupeMap.has(key)) {
      const entry = this._dedupeMap.get(key);
      if (onDone) entry.subscribers.push(onDone);
      const subCount = entry.subscribers.length;
      console.log(`[QUEUE] Dedupe — key:${key.slice(0, 12)}… already in-flight, subscriber #${subCount} added`);
      return { duplicate: true, promise: entry.promise };
    }

    const promise = this.add(fn, isVip);
    const entry   = { promise, subscribers: [] };
    this._dedupeMap.set(key, entry);

    promise.then(
      () => {
        const e = this._dedupeMap.get(key);
        if (e) {
          for (const cb of e.subscribers) {
            try { cb(null); } catch (_) {}
          }
          console.log(`[QUEUE] Dedupe — key:${key.slice(0, 12)}… released OK (${e.subscribers.length} subscribers notified)`);
        }
        this._dedupeMap.delete(key);
      },
      (err) => {
        const e = this._dedupeMap.get(key);
        if (e) {
          for (const cb of e.subscribers) {
            try { cb(err); } catch (_) {}
          }
          console.log(`[QUEUE] Dedupe — key:${key.slice(0, 12)}… released FAIL (${e.subscribers.length} subscribers notified)`);
        }
        this._dedupeMap.delete(key);
      }
    ).catch(() => {});

    return { duplicate: false, promise };
  }

  /** Compute the dedupe key for a url+quality pair */
  static keyFor(url, quality) {
    return jobKey(`${url}:${quality}`);
  }

  _next() {
    while (this.running < this.maxConcurrent && this.pending.length > 0) {
      const { fn, resolve, reject, jobId, queuedAt } = this.pending.shift();
      this.running++;

      const waitMs = Date.now() - queuedAt;
      console.log(`[QUEUE] Job #${jobId} started — waited:${waitMs}ms running:${this.running} remaining:${this.pending.length}`);

      fn()
        .then((result) => {
          console.log(`[QUEUE] Job #${jobId} completed — running:${this.running - 1} remaining:${this.pending.length}`);
          resolve(result);
        })
        .catch((err) => {
          console.error(`[QUEUE] Job #${jobId} failed — ${err.message}`);
          reject(err);
        })
        .finally(() => {
          this.running--;
          this._next();
        });
    }
  }

  /** Number of tasks waiting (not yet started) */
  get waitingCount() { return this.pending.length; }

  /** Number of tasks currently running */
  get activeCount()  { return this.running; }

  /** Total tasks in system (running + waiting) */
  get totalCount()   { return this.running + this.pending.length; }

  /** Number of unique in-flight dedupe keys */
  get dedupeCount()  { return this._dedupeMap.size; }
}

module.exports = new DownloadQueue(5);
