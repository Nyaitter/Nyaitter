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
// view は 1/100 の確率でだけ数え、数えた分は 100 倍する。
const VIEW_SAMPLE_RATE = 100;
const VIEW_SAMPLE_SCALE = 100;
let viewSampler = () => Math.random() < 1 / VIEW_SAMPLE_RATE;

function setImpressionViewSampler(sampler) {
	viewSampler = typeof sampler === 'function' ? sampler : () => Math.random() < 1 / VIEW_SAMPLE_RATE;
}

function resetImpressionViewSampler() {
	viewSampler = () => Math.random() < 1 / VIEW_SAMPLE_RATE;
}
// 生の表示回数は参考値のため、短時間分をまとめて1回の加算にする。
const RAW_FLUSH_MS = 5000;
const RAW_FLUSH_MAX_POSTS = 1000;
const RAW_FLUSH_MAX_TOTAL = 5000;
const rawPendingByDb = new WeakMap();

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
		// view は重複弾き後の新鮮な分を直近閲覧へ残し、数えるのは
		// サンプリングで選ばれた分だけにする。
		let idsToRecord = freshIds;
		if (kind === 'view') {
			if (db && typeof db.recordRecentViews === 'function') {
				try {
					await db.recordRecentViews(viewerId, freshIds);
				} catch (_) {
					// 直近閲覧の失敗で表示を止めない。
				}
			}
			idsToRecord = freshIds.filter(() => viewSampler());
			if (idsToRecord.length === 0) return;
		}
		try {
			await db.recordImpressions(viewerId, idsToRecord, kind);
		} catch (error) {
			for (const id of idsToRecord) recordedUntilByKey.delete(`${viewerId}:${kind}:${id}`);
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
	}
}

// 生の表示回数は識別も重複排除もせず、表示のたびに数える。
// 加算は短時間分をまとめるため、反映は最大で RAW_FLUSH_MS 遅れる。
async function recordRawImpressions(db, targets) {
	try {
		if (!db || typeof db.addRawImpressions !== 'function') return;
		const ids = normalizeRawTargetIds(targets);
		if (ids.length === 0) return;
		let pending = rawPendingByDb.get(db);
		if (!pending) {
			pending = { counts: new Map(), total: 0, timer: null };
			rawPendingByDb.set(db, pending);
		}
		for (const id of ids) {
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

function recordRawImpressionsInBackground(db, targets) {
	void recordRawImpressions(db, targets);
}

module.exports = {
	IMPRESSION_KINDS,
	VIEW_SAMPLE_RATE,
	VIEW_SAMPLE_SCALE,
	averageEngagementCount,
	recordPostImpressions,
	recordPostImpressionsInBackground,
	recordRawImpressions,
	recordRawImpressionsInBackground,
	flushRawImpressions,
	setImpressionViewSampler,
	resetImpressionViewSampler,
};
