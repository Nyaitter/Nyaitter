'use strict';

// 放置された ID を回収する定期処理。既定では無効。
const { trustRank } = require('../utils/reputationPolicy');

const RECLAIMABLE_RANKS = new Set(['Neutral', 'Nuisance', 'Banned']);
const TOUCH_MIN_INTERVAL_MS = 60 * 60 * 1000;
const touchedAtByUser = new Map();

// 認証済みの要求や Realtime 接続で最終アクションを更新する。
// 1時間に1回までで、応答を待たせない。
async function touchUserActivity(dbAdapter, user, { minIntervalMs = TOUCH_MIN_INTERVAL_MS } = {}) {
  if (!dbAdapter || typeof dbAdapter.updateUserLastActiveAt !== 'function') return false;
  const userId = Number(user?.id);
  if (!Number.isSafeInteger(userId) || userId <= 0) return false;
  const now = Date.now();
  const lastTouched = touchedAtByUser.get(userId);
  if (lastTouched != null && now - lastTouched < minIntervalMs) return false;
  const lastActive = user?.last_active_at ? new Date(user.last_active_at).getTime() : NaN;
  if (Number.isFinite(lastActive) && now - lastActive < minIntervalMs) {
    touchedAtByUser.set(userId, now);
    return false;
  }
  touchedAtByUser.set(userId, now);
  if (touchedAtByUser.size > 10000) {
    for (const [id, at] of touchedAtByUser) {
      if (now - at >= minIntervalMs) touchedAtByUser.delete(id);
    }
  }
  try {
    await dbAdapter.updateUserLastActiveAt(userId);
    return true;
  } catch {
    return false;
  }
}

function startIdleIdReclamation(
  dbAdapter,
  {
    inactiveDays = 30,
    noEngagementDays = 15,
    batchSize = 20,
    intervalMs = 24 * 60 * 60 * 1000,
    reputationPolicy = null,
    logger = console,
    autoStart = true,
    initialDelayMs = 0,
  } = {},
) {
  let running = false;

  const run = async () => {
    if (running || !dbAdapter || typeof dbAdapter.findIdleAccountCandidates !== 'function') {
      return { reclaimed: [] };
    }
    if (!reputationPolicy || typeof dbAdapter.getTrustBasisProfile !== 'function') {
      logger.error?.('[idle-id] reputation policy is missing; skipping sweep');
      return { reclaimed: [] };
    }
    running = true;
    try {
      const now = Date.now();
      const inactiveBefore = new Date(now - inactiveDays * 24 * 60 * 60 * 1000).toISOString();
      const noEngagementBefore = new Date(now - noEngagementDays * 24 * 60 * 60 * 1000).toISOString();
      const candidates = await dbAdapter.findIdleAccountCandidates({
        inactiveBefore, noEngagementBefore, batchSize,
      });
      const reclaimed = [];
      for (const candidate of candidates || []) {
        const userId = Number(candidate?.id);
        if (!Number.isSafeInteger(userId) || userId <= 0) continue;
        const profile = await dbAdapter.getTrustBasisProfile(userId);
        if (!RECLAIMABLE_RANKS.has(trustRank(profile || {}, reputationPolicy))) continue;
        const begun = await dbAdapter.beginAccountOperation(userId, 'deleting');
        if (!begun) continue;
        const deleted = await dbAdapter.deleteAccount(userId);
        if (deleted) {
          reclaimed.push(userId);
          logger.log?.(`[idle-id] reclaimed ${userId}`);
        } else {
          await dbAdapter.finishAccountOperation?.(userId, 'deleting');
        }
      }
      return { reclaimed };
    } catch (error) {
      logger.error?.('[idle-id] sweep failed:', error.message);
      return { reclaimed: [] };
    } finally {
      running = false;
    }
  };

  let initialTimer = null;
  if (autoStart) {
    if (initialDelayMs > 0) {
      initialTimer = setTimeout(() => void run(), initialDelayMs);
      initialTimer.unref?.();
    } else {
      void run();
    }
  }
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();

  return {
    run,
    stop: () => {
      if (initialTimer) clearTimeout(initialTimer);
      clearInterval(timer);
    },
  };
}

module.exports = { startIdleIdReclamation, touchUserActivity, RECLAIMABLE_RANKS };
