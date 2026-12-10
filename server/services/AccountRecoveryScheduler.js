'use strict';

/**
 * 待機期間を過ぎた復旧依頼を承認し、保留中の依頼について
 * 1日おきの通知を送る定期処理。
 * 処理するものが無い周期が続く間は間隔を伸ばし、処理したら
 * 基本間隔に戻す。失敗時も間隔を伸ばす。
 */
function startAccountRecoveryScheduler(
  dbAdapter,
  accountRecoveryService,
  {
    intervalMs = 60 * 1000,
    maxIntervalMs = 15 * 60 * 1000,
    logger = console,
    autoStart = true,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {},
) {
  const baseIntervalMs = Math.max(1, Number(intervalMs) || 60 * 1000);
  const maxMs = Math.max(baseIntervalMs, Number(maxIntervalMs) || 15 * 60 * 1000);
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
    if (running || !dbAdapter || !accountRecoveryService) return;
    running = true;
    let active = false;
    try {
      const result = await accountRecoveryService.runCycle(new Date());
      active = (Number(result?.approved) || 0) + (Number(result?.notified) || 0) > 0;
    } catch (error) {
      logger.error?.('[account-recovery] scheduler sweep failed:', error.message);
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

module.exports = { startAccountRecoveryScheduler };
