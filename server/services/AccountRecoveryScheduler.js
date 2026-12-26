'use strict';

const { startBackoffSweep } = require('./periodicSweep');

/**
 * 待機期間を過ぎた復旧依頼を承認し、保留中の依頼について
 * 1日おきの通知を送る定期処理。
 * 処理するものが無い周期が続く間は間隔を伸ばし、処理したら
 * 基本間隔に戻す。失敗時も間隔を伸ばす。
 */
function startAccountRecoveryScheduler(
  dbAdapter,
  accountRecoveryService,
  options = {},
) {
  const { logger = console } = options;
  return startBackoffSweep(async (markActive) => {
    try {
      const result = await accountRecoveryService.runCycle(new Date());
      if ((Number(result?.approved) || 0) + (Number(result?.notified) || 0) > 0) markActive();
    } catch (error) {
      logger.error?.('[account-recovery] scheduler sweep failed:', error.message);
    }
  }, options, {
    defaultIntervalMs: 60 * 1000,
    defaultMaxIntervalMs: 15 * 60 * 1000,
    canRun: () => !!dbAdapter && !!accountRecoveryService,
  });
}

module.exports = { startAccountRecoveryScheduler };
