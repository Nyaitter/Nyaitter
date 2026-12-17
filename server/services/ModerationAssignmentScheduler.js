'use strict';

const { startBackoffSweep } = require('./periodicSweep');

// 割り当てる報告が無い周期が続く間は間隔を伸ばし、割り当てたら基本間隔に戻す。失敗時も間隔を伸ばす。
function startModerationAssignmentScheduler(
  moderationReportService,
  options = {},
) {
  const { logger = console } = options;
  return startBackoffSweep(async (markActive) => {
    try {
      const assigned = await moderationReportService.runAssignmentSweep();
      if (Array.isArray(assigned) && assigned.length > 0) {
        markActive();
        logger.info?.(`[moderation] Assigned or reassigned ${assigned.length} report(s).`);
      }
    } catch (error) {
      logger.error?.('[moderation] Assignment sweep failed:', error);
    }
  }, options, {
    defaultIntervalMs: 5 * 60 * 1000,
    defaultMaxIntervalMs: 20 * 60 * 1000,
    rescheduleOnError: true,
  });
}

module.exports = { startModerationAssignmentScheduler };
