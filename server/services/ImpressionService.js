// 関与は経路ごとに数える。同じユーザーは同じ経路では1回まで。
// - view: 一覧取得のレスポンスに含まれていた（リーチ）
// - reaction: いいね・お気に入り・返信・リポスト・引用をした（反応ユーザー数）
// - detail: 投稿の詳細を取得した（詳細閲覧ユーザー数）
// ポストの値として扱うのは3経路の平均（平均関与ユーザー数）。
// これとは別に、ユーザーを識別しない生の表示回数（インプレッション）を
// 参考値として数える。正確性より軽さを優先し、記録は表示を止めない。
const IMPRESSION_KINDS = Object.freeze(['view', 'reaction', 'detail']);
// 同じ利用者の同じ経路の記録は DB でも1回までしか数えないため、
// 直近に記録済みの分は問い合わせ自体を省く。
const RECORDED_TTL_MS = 10 * 60 * 1000;
const RECORDED_MAX = 100000;
const recordedUntilByKey = new Map();
// 生の表示回数は参考値のため、短時間分をまとめて1回の加算にする。
const RAW_FLUSH_MS = 5000;
const RAW_FLUSH_MAX_POSTS = 1000;
const RAW_FLUSH_MAX_TOTAL = 5000;
const rawPendingByDb = new WeakMap();
// 生の表示回数の加算が終わったときに呼ぶ。閲覧での変化を購読中へ送るため。
let rawFlushListener = null;
function setRawImpressionsFlushedListener(listener) {
	rawFlushListener = typeof listener === 'function' ? listener : null;
}
// view の関与は読み取りページの返却ごとに書き込まず、短い窓でまとめる。
const VIEW_FLUSH_MS = 5000;
const VIEW_FLUSH_MAX_ENTRIES = 5000;
const viewPendingByDb = new WeakMap();

function flushViewImpressions(db) {
	const pending = viewPendingByDb.get(db);
	if (!pending || pending.viewers.size === 0) return Promise.resolve();
	if (pending.timer) {
		clearTimeout(pending.timer);
		pending.timer = null;
	}
	const batches = [...pending.viewers.entries()].map(([viewerId, ids]) => [viewerId, [...ids]]);
	pending.viewers.clear();
	pending.total = 0;
	return (async () => {
		for (const [viewerId, ids] of batches) {
			try {
				await db.recordImpressions(viewerId, ids, 'view');
			} catch (_) {
				for (const id of ids) recordedUntilByKey.delete(`${viewerId}:view:${id}`);
			}
		}
	})();
}

function enqueueViewImpressions(db, viewerId, ids) {
	let pending = viewPendingByDb.get(db);
	if (!pending) {
		pending = { viewers: new Map(), total: 0, timer: null };
		viewPendingByDb.set(db, pending);
	}
	let viewerIds = pending.viewers.get(viewerId);
	if (!viewerIds) {
		viewerIds = new Set();
		pending.viewers.set(viewerId, viewerIds);
	}
	for (const id of ids) {
		if (viewerIds.has(id)) continue;
		viewerIds.add(id);
		pending.total += 1;
	}
	if (pending.total >= VIEW_FLUSH_MAX_ENTRIES) {
		void flushViewImpressions(db);
		return;
	}
	if (!pending.timer) {
		pending.timer = setTimeout(() => { void flushViewImpressions(db); }, VIEW_FLUSH_MS);
		pending.timer.unref?.();
	}
}

// 反応の配信に生の値を載せないための抜き出し。いいねでは生の値は変わらない。
function withoutRawImpressionCount(metrics) {
	if (!metrics || typeof metrics !== 'object') return metrics;
	const copy = { ...metrics };
	delete copy.impression_raw_count;
	return copy;
}

function averageEngagementCount(view, reaction, detail) {
	const average = ((Number(view) || 0) + (Number(reaction) || 0) + (Number(detail) || 0)) / 3;
	return Math.round(average * 100) / 100;
}

function normalizeTargetIds(targets, viewerId) {
	const ids = new Set();
	for (const target of targets || []) {
		if (!target || typeof target !== 'object') continue;
		const postId = Number(target.id);
		if (!Number.isSafeInteger(postId) || postId <= 0) continue;
		const authorId = Number(target.userId ?? target.user_id ?? target.userid ?? target.author?.id ?? target.user?.id);
		// 自分の投稿への関与は自分では数えない。
		if (Number.isSafeInteger(authorId) && authorId === viewerId) continue;
		ids.add(postId);
	}
	return [...ids];
}

function normalizeRawTargetIds(targets) {
	const ids = new Set();
	for (const target of targets || []) {
		if (!target || typeof target !== 'object') continue;
		const postId = Number(target.id);
		if (!Number.isSafeInteger(postId) || postId <= 0) continue;
		ids.add(postId);
	}
	return [...ids];
}

// 記録は表示のついでに行う軽い処理で、失敗しても呼び出し側に影響させない。
async function recordPostImpressions(db, userId, kind, targets) {
	try {
		const viewerId = Number(userId);
		if (!db || typeof db.recordImpressions !== 'function') return;
		if (!Number.isSafeInteger(viewerId) || viewerId <= 0) return;
		if (!IMPRESSION_KINDS.includes(kind)) return;
		const ids = normalizeTargetIds(targets, viewerId);
		if (ids.length === 0) return;
		const now = Date.now();
		const freshIds = [];
		for (const id of ids) {
			const key = `${viewerId}:${kind}:${id}`;
			const until = recordedUntilByKey.get(key);
			if (until && until > now) continue;
			if (recordedUntilByKey.size >= RECORDED_MAX) {
				const oldestKey = recordedUntilByKey.keys().next().value;
				if (oldestKey !== undefined) recordedUntilByKey.delete(oldestKey);
			}
			recordedUntilByKey.set(key, now + RECORDED_TTL_MS);
			freshIds.push(id);
		}
		if (freshIds.length === 0) return;
		// view は重複弾き後の新鮮な分を直近閲覧へ残す。
		if (kind === 'view') {
			if (db && typeof db.recordRecentViews === 'function') {
				try {
					await db.recordRecentViews(viewerId, freshIds);
				} catch (_) {
					// 直近閲覧の失敗で表示を止めない。
				}
			}
			enqueueViewImpressions(db, viewerId, freshIds);
			return;
		}
		try {
			await db.recordImpressions(viewerId, freshIds, kind);
		} catch (error) {
			for (const id of freshIds) recordedUntilByKey.delete(`${viewerId}:${kind}:${id}`);
			throw error;
		}
	} catch (_) {
		// 記録の失敗で表示や反応を止めない。
	}
}

function recordPostImpressionsInBackground(db, userId, kind, targets) {
	void recordPostImpressions(db, userId, kind, targets);
}

async function flushRawImpressions(db) {
	const pending = rawPendingByDb.get(db);
	if (!pending || pending.counts.size === 0) return;
	if (pending.timer) {
		clearTimeout(pending.timer);
		pending.timer = null;
	}
	const ids = [...pending.counts.keys()];
	const counts = ids.map((id) => pending.counts.get(id));
	pending.counts.clear();
	pending.total = 0;
	try {
		await db.addRawImpressions(ids, counts);
	} catch (_) {
		// 記録の失敗で表示を止めない。
		return;
	}
	if (rawFlushListener) {
		try {
			await rawFlushListener(db, ids);
		} catch (_) {
			// 配信の失敗で記録を止めない。
		}
	}
}

// 生の表示回数は識別しない参考値のため、同じ表示の繰り返しは
// まとめて1回の加算にする。呼び出し側が viewerKey を渡した場合は、
// その鍵と投稿ごとに RECORDED_TTL_MS の間は1回だけ数える。
const rawRecordedUntilByKey = new Map();
async function recordRawImpressions(db, targets, viewerKey = null) {
	try {
		if (!db || typeof db.addRawImpressions !== 'function') return;
		const ids = normalizeRawTargetIds(targets);
		if (ids.length === 0) return;
		let freshIds = ids;
		if (viewerKey != null && String(viewerKey)) {
			const now = Date.now();
			freshIds = [];
			for (const id of ids) {
				const key = `raw:${viewerKey}:${id}`;
				const until = rawRecordedUntilByKey.get(key);
				if (until && until > now) continue;
				if (rawRecordedUntilByKey.size >= RECORDED_MAX) {
					const oldestKey = rawRecordedUntilByKey.keys().next().value;
					if (oldestKey !== undefined) rawRecordedUntilByKey.delete(oldestKey);
				}
				rawRecordedUntilByKey.set(key, now + RECORDED_TTL_MS);
				freshIds.push(id);
			}
			if (freshIds.length === 0) return;
		}
		let pending = rawPendingByDb.get(db);
		if (!pending) {
			pending = { counts: new Map(), total: 0, timer: null };
			rawPendingByDb.set(db, pending);
		}
		for (const id of freshIds) {
			pending.counts.set(id, (pending.counts.get(id) || 0) + 1);
			pending.total += 1;
		}
		if (pending.counts.size >= RAW_FLUSH_MAX_POSTS || pending.total >= RAW_FLUSH_MAX_TOTAL) {
			await flushRawImpressions(db);
			return;
		}
		if (!pending.timer) {
			pending.timer = setTimeout(() => { void flushRawImpressions(db); }, RAW_FLUSH_MS);
			pending.timer.unref?.();
		}
	} catch (_) {
		// 記録の失敗で表示を止めない。
	}
}

function recordRawImpressionsInBackground(db, targets, viewerKey = null) {
	void recordRawImpressions(db, targets, viewerKey);
}

// post_metrics へ載せるインプレッション値。取得できない項目は省く。
async function getImpressionMetrics(db, postId) {
	const metrics = {};
	try {
		if (!db || typeof db.getImpressionCounts !== 'function') return metrics;
		const counts = await db.getImpressionCounts(postId);
		metrics.impression_count = averageEngagementCount(counts.view, counts.reaction, counts.detail);
		metrics.impression_view_count = Math.max(0, Number(counts.view) || 0);
		metrics.impression_reaction_count = Math.max(0, Number(counts.reaction) || 0);
		metrics.impression_detail_count = Math.max(0, Number(counts.detail) || 0);
		metrics.impression_raw_count = Math.max(0, Number(counts.raw) || 0);
	} catch (_) {
		return {};
	}
	try {
		if (typeof db.getQuoteCount === 'function') {
			metrics.quote_count = Math.max(0, Number(await db.getQuoteCount(postId)) || 0);
		}
	} catch (_) {
		// 引用数は載せない。
	}
	return metrics;
}

module.exports = {
	IMPRESSION_KINDS,
	averageEngagementCount,
	getImpressionMetrics,
	recordPostImpressions,
	recordPostImpressionsInBackground,
	recordRawImpressions,
	recordRawImpressionsInBackground,
	flushRawImpressions,
	flushViewImpressions,
	setRawImpressionsFlushedListener,
	withoutRawImpressionCount,
};
