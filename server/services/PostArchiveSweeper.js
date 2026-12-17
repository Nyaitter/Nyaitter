'use strict';

const { startFixedSweep } = require('./periodicSweep');

// 期限を過ぎたポストの本文系を圧縮アーカイブへ複製する定期処理。
// PostgreSQL 側の本文系は消さない。読み取りの切り替えは設定側で別に行う。
function startPostArchiveSweeper(
	dbAdapter,
	{ intervalMs = 6 * 60 * 60 * 1000, logger = console, autoStart = true, initialDelayMs = 0 } = {},
) {
	return startFixedSweep(async () => {
		try {
			let total = 0;
			for (let i = 0; i < 100; i += 1) {
				const { archived } = await dbAdapter.archiveColdPostBodies({});
				total += Number(archived) || 0;
				if (!archived) break;
			}
			if (total > 0) {
				logger.log?.(`[post-archive] archived ${total} post body(ies)`);
			}
			return { archived: total };
		} catch (error) {
			logger.error?.('[post-archive] sweep failed:', error.message);
			return { archived: 0 };
		}
	}, {
		intervalMs, initialDelayMs, autoStart,
		canRun: () => typeof dbAdapter?.archiveColdPostBodies === 'function',
		onSkip: () => ({ archived: 0 }),
	});
}

module.exports = { startPostArchiveSweeper };
