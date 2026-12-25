'use strict';

const { startBackoffSweep } = require('./periodicSweep');
const trustFactors = require('./TrustFactorService');

// 期限切れ・寄与が十分に小さくなった TrustRank v2 影響因子をアーカイブし、
// まだ寄与が残るものは期限を延長する定期処理（§4.5）。PostgreSQL / InMemory の両方で動く。
function startTrustFactorArchiveSweeper(dbAdapter, options = {}) {
  const { logger = console } = options;
  return startBackoffSweep(async (markActive) => {
    try {
      let archived = 0; let extended = 0;
      for (let i = 0; i < 200; i += 1) {
        const result = await trustFactors.archiveExpired(dbAdapter, { limit: 1000 });
        const batchArchived = Number(result?.archived) || 0;
        const batchExtended = Number(result?.extended) || 0;
        archived += batchArchived; extended += batchExtended;
        if (batchArchived + batchExtended === 0) break;
        markActive();
      }
      if (archived > 0) logger.log?.(`[trust-archive] archived ${archived} factor(s), extended ${extended}`);
      return { archived, extended };
    } catch (error) {
      logger.error?.('[trust-archive] sweep failed:', error.message);
      return { archived: 0, extended: 0 };
    }
  }, options, {
    defaultIntervalMs: 60 * 60 * 1000,
    defaultMaxIntervalMs: 6 * 60 * 60 * 1000,
    initialDelayMs: 10 * 60 * 1000,
    canRun: () => typeof dbAdapter?.archiveTrustV2Expired === 'function',
  });
}

module.exports = { startTrustFactorArchiveSweeper };
