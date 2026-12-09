'use strict';

// 期限を過ぎたポストの本文系を圧縮アーカイブへ複製する定期処理。
// PostgreSQL 側の本文系は消さない。読み取りの切り替えは設定側で別に行う。
function startPostArchiveSweeper(
	dbAdapter,
	{ intervalMs = 6 * 60 * 60 * 1000, logger = console, autoStart = true, initialDelayMs = 0 } = {},
) {
	let running = false;

	const run = async () => {
		if (running || !dbAdapter || typeof dbAdapter.archiveColdPostBodies !== 'function') {
			return { archived: 0 };
		}
		running = true;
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
		} finally {
			running = false;
		}
	};

	// 滞留量に比例して重くなるため、初回だけ起動直後の混雑を避けて遅らせる。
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

module.exports = { startPostArchiveSweeper };
