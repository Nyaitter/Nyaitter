'use strict';

// インプレッション集計の回帰テスト。
// 実 DB の代わりにクエリを記録するクライアントで、3経路とも Roaring bitmap で
// 正確に数えること、直近閲覧の維持、監査での bitmap からの数え直しが
// 想定した形で発行されることを固定する。
// 表示記録は投稿ごとではなく一度の呼び出しでまとめ、取得・件数更新・
// スケッチ upsert を各1文にする。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const RoaringBitmap = require('../../utils/roaringBitmap');

function recordingAdapter(handler) {
	const adapter = new PostgresAdapter({});
	const calls = [];
	const client = {
		async query(sql, params) {
			calls.push({ sql: String(sql), params });
			return handler(String(sql), params, calls) || { rows: [], rowCount: 0 };
		},
		release() {},
	};
	adapter.pool = {
		async connect() { return client; },
		async query(sql, params) {
			calls.push({ sql: String(sql), params });
			return handler(String(sql), params, calls) || { rows: [], rowCount: 0 };
		},
	};
	return { adapter, calls };
}

function sketchStore() {
	const sketches = new Map();
	return {
		get(postId) {
			const s = sketches.get(postId);
			return s ? { view: s.view, reaction: s.reaction, detail: s.detail } : null;
		},
		handler(sql, params) {
			if (sql.includes('INSERT INTO post_impression_sketches')) {
				(params[0] || []).forEach((id, i) => {
					sketches.set(id, { view: params[1][i], reaction: params[2][i], detail: params[3][i] });
				});
				return { rows: [], rowCount: (params[0] || []).length };
			}
			if (sql.includes('FROM unnest(') && sql.includes('post_impression_sketches')) {
				return {
					rows: (params[0] || []).map((id) => {
						const s = sketches.get(id);
						return {
							id,
							view_bitmap: s ? s.view : null,
							reaction_bitmap: s ? s.reaction : null,
							detail_bitmap: s ? s.detail : null,
						};
					}),
					rowCount: (params[0] || []).length,
				};
			}
			if (sql.includes('UPDATE posts')) return { rows: [], rowCount: 1 };
			return null;
		},
	};
}

// まとめた件数更新のうち、指定した投稿の最後の値を返す。
// 種別は view=1、reaction=2、detail=3。
function lastCountFor(calls, postId, kindIndex) {
	const updates = calls.filter((c) => c.sql.includes('UPDATE posts')
		&& Array.isArray(c.params[0]) && c.params[0].includes(postId));
	const last = updates.pop();
	if (!last) return undefined;
	return last.params[kindIndex][last.params[0].indexOf(postId)];
}

test('view は同じ利用者の重複を数えず、人数ちょうどになる', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	await adapter.recordImpressions(7, [11, 12], 'view');
	await adapter.recordImpressions(7, [11, 12], 'view');
	await adapter.recordImpressions(8, [11], 'view');
	assert.equal(lastCountFor(calls, 11, 1), 2);
	assert.equal(lastCountFor(calls, 12, 1), 1);
	assert.equal(RoaringBitmap.deserialize(store.get(11).view).cardinality(), 2);
	assert.equal(RoaringBitmap.deserialize(store.get(12).view).cardinality(), 1);
	// 3回の呼び出しで件数更新は3文だけ（投稿ごとではない）。
	assert.equal(calls.filter((c) => c.sql.includes('UPDATE posts')).length, 3);
});

test('reaction は同じ利用者の重複を数えず、スケッチに残す', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	await adapter.recordImpressions(7, [21], 'reaction');
	await adapter.recordImpressions(7, [21], 'reaction');
	await adapter.recordImpressions(8, [21], 'reaction');
	const bitmap = RoaringBitmap.deserialize(store.get(21).reaction);
	assert.equal(bitmap.cardinality(), 2);
	assert.equal(bitmap.has(7), true);
	assert.equal(bitmap.has(8), true);
	assert.equal(lastCountFor(calls, 21, 2), 2);
});

test('detail は 100 人をちょうど 100 と数える', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	for (let userId = 1; userId <= 100; userId += 1) {
		await adapter.recordImpressions(userId, [31], 'detail');
	}
	await adapter.recordImpressions(1, [31], 'detail');
	assert.equal(RoaringBitmap.deserialize(store.get(31).detail).cardinality(), 100);
	assert.equal(lastCountFor(calls, 31, 3), 100);
});

test('直近閲覧は upsert し、上限 1000 件で刈る', async () => {
	const { adapter, calls } = recordingAdapter(() => ({ rows: [], rowCount: 0 }));
	await adapter.recordRecentViews(7, [41, 42]);
	const upsert = calls.find((c) => c.sql.includes('user_recent_views'));
	assert.ok(upsert, '直近閲覧へ upsert する');
	assert.deepEqual(upsert.params, [7, [41, 42], 1000]);
	assert.ok(upsert.sql.includes('LIMIT $3'), '刈り込みは上限付き');
});

test('直近閲覧の取得は user_recent_views から引く', async () => {
	const { adapter, calls } = recordingAdapter((sql) => {
		if (sql.includes('FROM user_recent_views')) return { rows: [{ post_id: 51 }], rowCount: 1 };
		return null;
	});
	const viewed = await adapter.getViewedPostIds(7, [51, 52]);
	assert.deepEqual([...viewed], [51]);
	assert.ok(calls[0].sql.includes('FROM user_recent_views'));
	assert.ok(!calls[0].sql.includes('post_impressions'));
});

test('監査は 3 経路とも bitmap から数え直す', async () => {
	const view = new RoaringBitmap();
	view.add(7);
	view.add(8);
	const reaction = new RoaringBitmap();
	reaction.add(7);
	reaction.add(8);
	const detail = new RoaringBitmap();
	for (let userId = 1; userId <= 10; userId += 1) detail.add(userId);
	const { adapter, calls } = recordingAdapter((sql, params) => {
		if (sql.includes('FROM post_impression_sketches')) {
			return { rows: [{ view_bitmap: view.serialize(), reaction_bitmap: reaction.serialize(), detail_bitmap: detail.serialize() }], rowCount: 1 };
		}
		if (sql.includes('UPDATE posts')) {
			return { rows: [{ id: 61, impression_view_count: 2 }], rowCount: 1 };
		}
		return null;
	});
	await adapter.auditAndHealPostCounters(61);
	const update = calls.find((c) => c.sql.includes('UPDATE posts'));
	assert.deepEqual(update.params, [61, 2, 2, 10]);
});

test('recordImpressions 完了時はキャッシュを消さずカウンタだけを更新する', async () => {
	const store = sketchStore();
	const { adapter } = recordingAdapter((sql, params) => store.handler(sql, params));
	const postCache = adapter._getPostCache();
	const metricsCache = adapter._getPostMetricsCache();
	postCache.set(11, { id: 11, like_count: 5, likeCount: 5, impression_view_count: 0, impressionViewCount: 0 });
	metricsCache.set(11, { post_id: 11, like_count: 5, countersReady: true, impression_view_count: 0 });
	await adapter.recordImpressions(7, [11], 'view');
	const cachedPost = postCache.get(11);
	assert.equal(cachedPost.impression_view_count, 1);
	assert.equal(cachedPost.impressionViewCount, 1);
	assert.equal(cachedPost.like_count, 5);
	const cachedMetrics = metricsCache.get(11);
	assert.equal(cachedMetrics.impression_view_count, 1);
	assert.equal(cachedMetrics.like_count, 5);
});
