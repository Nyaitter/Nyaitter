'use strict';

const { startBackoffSweep } = require('./periodicSweep');

// 人のいないインスタンスを、空になってから一定時間で自動削除する。
// 削除対象が無い周期が続く間は間隔を伸ばし、削除したら基本間隔に戻す。
// 失敗時も間隔を伸ばす。
function startConnectInstanceSweeper(
  dbAdapter,
  options = {},
) {
  const { ttlMs = 60 * 60 * 1000, logger = console } = options;
  return startBackoffSweep(async (markActive) => {
    try {
      const cutoff = new Date(Date.now() - Math.max(0, Number(ttlMs) || 0)).toISOString();
      const deleted = await dbAdapter.deleteEmptyConnectInstancesBefore(cutoff);
      if (Number(deleted) > 0) {
        markActive();
        logger.log?.(`[connect] deleted ${deleted} empty instance(s)`);
      }
    } catch (error) {
      logger.error?.('[connect] empty instance sweep failed:', error.message);
    }
  }, options, {
    defaultIntervalMs: 60 * 1000,
    defaultMaxIntervalMs: 10 * 60 * 1000,
    canRun: () => typeof dbAdapter?.deleteEmptyConnectInstancesBefore === 'function',
  });
}

module.exports = { startConnectInstanceSweeper };
