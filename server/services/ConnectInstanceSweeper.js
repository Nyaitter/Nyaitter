'use strict';

// 人のいないインスタンスを、空になってから一定時間で自動削除する。
// 削除対象が無い周期が続く間は間隔を伸ばし、削除したら基本間隔に戻す。
// 失敗時も間隔を伸ばす。
function startConnectInstanceSweeper(
  dbAdapter,
  {
    ttlMs = 60 * 60 * 1000,
    intervalMs = 60 * 1000,
    maxIntervalMs = 10 * 60 * 1000,
    logger = console,
    autoStart = true,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {},
) {
  const baseIntervalMs = Math.max(1, Number(intervalMs) || 60 * 1000);
  const maxMs = Math.max(baseIntervalMs, Number(maxIntervalMs) || 10 * 60 * 1000);
  let currentIntervalMs = baseIntervalMs;
  let running = false;
  let stopped = false;
  let timer = null;

  const schedule = () => {
    if (stopped || !autoStart) return;
    if (timer) clearTimer(timer);
    timer = setTimer(() => void run(), currentIntervalMs);
    timer.unref?.();
  };

  const run = async () => {
    if (running || !dbAdapter || typeof dbAdapter.deleteEmptyConnectInstancesBefore !== 'function') return;
    running = true;
    let active = false;
    try {
      const cutoff = new Date(Date.now() - Math.max(0, Number(ttlMs) || 0)).toISOString();
      const deleted = await dbAdapter.deleteEmptyConnectInstancesBefore(cutoff);
      active = Number(deleted) > 0;
      if (active) {
        logger.log?.(`[connect] deleted ${deleted} empty instance(s)`);
      }
    } catch (error) {
      logger.error?.('[connect] empty instance sweep failed:', error.message);
    } finally {
      running = false;
    }
    currentIntervalMs = active
      ? baseIntervalMs
      : Math.min(maxMs, currentIntervalMs * 2);
    schedule();
  };

  if (autoStart) void run();

  return {
    run,
    stop: () => {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = { startConnectInstanceSweeper };
