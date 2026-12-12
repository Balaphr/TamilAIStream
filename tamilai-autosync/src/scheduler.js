// ============================================================================
// scheduler.js — interval scheduler with overlap protection
// Runs sync() every SYNC_INTERVAL_MINUTES. Guards against overlapping runs.
// ============================================================================

import { config } from './config.js';

let timer = null;
let running = false;
let lastResult = null;
let lastError = null;

export function createScheduler(sync) {
  async function tick() {
    if (running) {
      console.log('[autosync][scheduler] sync already running, skipping this tick.');
      return;
    }
    running = true;
    try {
      lastError = null;
      lastResult = await sync.run();
    } catch (error) {
      lastError = error;
      console.error('[autosync][scheduler] sync failed:', error.message);
    } finally {
      running = false;
    }
  }

  return {
    start(intervalMinutes) {
      const minutes = Number(intervalMinutes || config.SYNC_INTERVAL_MINUTES || 360);
      const ms = minutes * 60 * 1000;
      if (timer) clearInterval(timer);
      tick(); // kick off first sync immediately
      timer = setInterval(tick, ms);
      console.log('[autosync][scheduler] started. Interval:', minutes, 'min');
      return { started: true, intervalMinutes: minutes };
    },
    stop() {
      if (timer) { clearInterval(timer); timer = null; }
      console.log('[autosync][scheduler] stopped.');
      return { stopped: true };
    },
    status() {
      return {
        running: timer != null,
        syncRunning: running,
        lastResult,
        lastError: lastError ? lastError.message : null,
        intervalMinutes: config.SYNC_INTERVAL_MINUTES,
      };
    },
    async runNow() {
      await tick();
      return { ...lastResult };
    },
  };
}
