'use strict';

// インプレッション集計の回帰テスト。
// 実 DB の代わりにクエリを記録するクライアントで、3経路とも Roaring bitmap で
// 正確に数えること、直近閲覧の維持、監査での bitmap からの数え直しが
// 想定した形で発行されることを固定する。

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
	let sketch = null;
	return {
		get() { return sketch; },
		handler(sql, params) {
			if (sql.startsWith('SELECT 1 FROM posts')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
			if (sql.includes('FROM post_impression_sketches WHERE post_id')) {
				return sketch
					? { rows: [{ view_bitmap: sketch.view, reaction_bitmap: sketch.reaction, detail_bitmap: sketch.detail }], rowCount: 1 }
					: { rows: [], rowCount: 0 };
			}
			if (sql.includes('INSERT INTO post_impression_sketches')) {
				sketch = { view: params[1], reaction: params[2], detail: params[3] };
				return { rows: [], rowCount: 1 };
			}
			if (sql.includes('UPDATE posts')) return { rows: [], rowCount: 1 };
			return null;
		},
	};
}

test('view は同じ利用者の重複を数えず、人数ちょうどになる', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	await adapter.recordImpressions(7, [11, 12], 'view');
	await adapter.recordImpressions(7, [11, 12], 'view');
	await adapter.recordImpressions(8, [11], 'view');
	const updates = calls.filter((c) => c.sql.includes('UPDATE posts'));
	const lastFor11 = updates.filter((c) => c.params[0] === 11).pop();
	assert.deepEqual(lastFor11.params, [11, 2, 0, 0]);
	const lastFor12 = updates.filter((c) => c.params[0] === 12).pop();
	assert.deepEqual(lastFor12.params, [12, 1, 0, 0]);
	assert.equal(RoaringBitmap.deserialize(store.get().view).cardinality(), 2);
});

test('reaction は同じ利用者の重複を数えず、スケッチに残す', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	await adapter.recordImpressions(7, [21], 'reaction');
	await adapter.recordImpressions(7, [21], 'reaction');
	await adapter.recordImpressions(8, [21], 'reaction');
	const bitmap = RoaringBitmap.deserialize(store.get().reaction);
	assert.equal(bitmap.cardinality(), 2);
	assert.equal(bitmap.has(7), true);
	assert.equal(bitmap.has(8), true);
	const update = calls.filter((c) => c.sql.includes('UPDATE posts')).pop();
	assert.deepEqual(update.params, [21, 0, 2, 0]);
});

test('detail は 100 人をちょうど 100 と数える', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	for (let userId = 1; userId <= 100; userId += 1) {
		await adapter.recordImpressions(userId, [31], 'detail');
	}
	await adapter.recordImpressions(1, [31], 'detail');
	assert.equal(RoaringBitmap.deserialize(store.get().detail).cardinality(), 100);
	const update = calls.filter((c) => c.sql.includes('UPDATE posts')).pop();
	assert.deepEqual(update.params, [31, 0, 0, 100]);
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
