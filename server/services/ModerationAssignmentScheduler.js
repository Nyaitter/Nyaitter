'use strict';

// 割り当てる報告が無い周期が続く間は間隔を伸ばし、割り当てたら基本間隔に戻す。失敗時も間隔を伸ばす。
function startModerationAssignmentScheduler(
  moderationReportService,
  {
    intervalMs = 5 * 60 * 1000,
    maxIntervalMs = 20 * 60 * 1000,
    logger = console,
    autoStart = true,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {},
) {
  const baseIntervalMs = Math.max(1, Number(intervalMs) || 5 * 60 * 1000);
  const maxMs = Math.max(baseIntervalMs, Number(maxIntervalMs) || 20 * 60 * 1000);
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
    if (running) return;
    running = true;
    let active = false;
    try {
      const assigned = await moderationReportService.runAssignmentSweep();
      active = Array.isArray(assigned) && assigned.length > 0;
      if (active) {
        logger.info?.(`[moderation] Assigned or reassigned ${assigned.length} report(s).`);
      }
    } catch (error) {
      logger.error?.('[moderation] Assignment sweep failed:', error);
    } finally {
      running = false;
      currentIntervalMs = active
        ? baseIntervalMs
        : Math.min(maxMs, currentIntervalMs * 2);
      schedule();
    }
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

module.exports = { startModerationAssignmentScheduler };
