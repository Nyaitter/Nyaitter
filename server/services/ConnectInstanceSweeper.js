'use strict';

// 人のいないインスタンスを、空になってから一定時間で自動削除する。
function startConnectInstanceSweeper(
  dbAdapter,
  { ttlMs = 60 * 60 * 1000, intervalMs = 60 * 1000, logger = console, autoStart = true } = {},
) {
  let running = false;

  const run = async () => {
    if (running || !dbAdapter || typeof dbAdapter.deleteEmptyConnectInstancesBefore !== 'function') return;
    running = true;
    try {
      const cutoff = new Date(Date.now() - Math.max(0, Number(ttlMs) || 0)).toISOString();
      const deleted = await dbAdapter.deleteEmptyConnectInstancesBefore(cutoff);
      if (Number(deleted) > 0) {
        logger.log?.(`[connect] deleted ${deleted} empty instance(s)`);
      }
    } catch (error) {
      logger.error?.('[connect] empty instance sweep failed:', error.message);
    } finally {
      running = false;
    }
  };

  if (autoStart) void run();
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();

  return {
    run,
    stop: () => clearInterval(timer),
  };
}

module.exports = { startConnectInstanceSweeper };
