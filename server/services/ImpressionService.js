// 関与は経路ごとに数える。同じユーザーは同じ経路では1回まで。
// - view: 一覧取得のレスポンスに含まれていた（リーチ）
// - reaction: いいね・お気に入り・返信・リポスト・引用をした（反応ユーザー数）
// - detail: 投稿の詳細を取得した（詳細閲覧ユーザー数）
// ポストの値として扱うのは3経路の平均（平均関与ユーザー数）。
// これとは別に、ユーザーを識別しない生の表示回数（インプレッション）を
// 参考値として数える。正確性より軽さを優先し、記録は表示を止めない。
const IMPRESSION_KINDS = Object.freeze(['view', 'reaction', 'detail']);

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
		await db.recordImpressions(viewerId, ids, kind);
	} catch (_) {
		// 記録の失敗で表示や反応を止めない。
	}
}

function recordPostImpressionsInBackground(db, userId, kind, targets) {
	void recordPostImpressions(db, userId, kind, targets);
}

// 生の表示回数は識別も重複排除もせず、表示のたびにまとめて加算するだけにする。
async function recordRawImpressions(db, targets) {
	try {
		if (!db || typeof db.addRawImpressions !== 'function') return;
		const ids = normalizeRawTargetIds(targets);
		if (ids.length === 0) return;
		await db.addRawImpressions(ids);
	} catch (_) {
		// 記録の失敗で表示を止めない。
	}
}

function recordRawImpressionsInBackground(db, targets) {
	void recordRawImpressions(db, targets);
}

module.exports = {
	IMPRESSION_KINDS,
	averageEngagementCount,
	recordPostImpressions,
	recordPostImpressionsInBackground,
	recordRawImpressions,
	recordRawImpressionsInBackground,
};
