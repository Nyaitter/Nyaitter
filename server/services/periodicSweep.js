'use strict';

function serialSweep(sweep, { canRun, onSkip, afterRun }) {
  let running = false;
  return async () => {
    if (running || (canRun && !canRun())) return onSkip?.();
    running = true;
    let completed = false;
    try {
      const result = await sweep();
      completed = true;
      return result;
    } finally {
      running = false;
      afterRun?.(completed);
    }
  };
}

function startFixedSweep(sweep, { intervalMs, autoStart, initialDelayMs = 0, canRun, onSkip }) {
  const run = serialSweep(sweep, { canRun, onSkip });
  const tick = () => void run();
  let initialTimer = null;
  if (autoStart) {
    if (initialDelayMs > 0) {
      initialTimer = setTimeout(tick, initialDelayMs);
      initialTimer.unref?.();
    } else {
      tick();
    }
  }

  // autoStart は初回だけを制御し、定期実行は続ける。
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  return {
    run,
    stop() {
      if (initialTimer) clearTimeout(initialTimer);
      clearInterval(timer);
    },
  };
}

function startBackoffSweep(sweep, options, {
  defaultIntervalMs,
  defaultMaxIntervalMs,
  initialDelayMs = 0,
  canRun,
  rescheduleOnError = false,
}) {
  const {
    intervalMs, maxIntervalMs, autoStart = true,
    setTimer = setTimeout, clearTimer = clearTimeout,
  } = options;
  const baseMs = Math.max(1, Number(intervalMs) || defaultIntervalMs);
  const maxMs = Math.max(baseMs, Number(maxIntervalMs) || defaultMaxIntervalMs);
  let delayMs = baseMs;
  let stopped = false;
  let timer = null;
  let active = false;

  const schedule = (delay) => {
    if (stopped || !autoStart) return;
    if (timer) clearTimer(timer);
    timer = setTimer(() => void run(), delay);
    timer.unref?.();
  };

  const run = serialSweep(async () => {
    active = false;
    await sweep(() => { active = true; });
  }, {
    canRun,
    afterRun(completed) {
      if (!completed && !rescheduleOnError) return;
      delayMs = active ? baseMs : Math.min(maxMs, delayMs * 2);
      schedule(delayMs);
    },
  });

  if (autoStart) {
    const delay = Math.max(0, Number(initialDelayMs) || 0);
    if (delay > 0) schedule(delay);
    else void run();
  }
  return {
    run,
    stop() {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = { startFixedSweep, startBackoffSweep };
