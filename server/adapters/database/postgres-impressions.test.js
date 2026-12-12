'use strict';

// インプレッション集計の新方式の回帰テスト。
// 実 DB の代わりにクエリを記録するクライアントで、view の 100 倍加算、
// reaction の Roaring bitmap、detail の HyperLogLog、直近閲覧の維持、
// 監査でのスケッチからの数え直しが想定した形で発行されることを固定する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const RoaringBitmap = require('../../utils/roaringBitmap');
const HyperLogLog = require('../../utils/hyperLogLog');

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

test('view は投稿ごとに 100 だけカウンタを進める', async () => {
	const { adapter, calls } = recordingAdapter((sql) => {
		if (sql.includes('UPDATE posts SET impression_view_count')) {
			return { rows: [{ id: 11 }, { id: 12 }], rowCount: 2 };
		}
		return null;
	});
	const recorded = await adapter.recordImpressions(7, [11, 12, 11], 'view');
	assert.deepEqual(recorded, [11, 12]);
	const update = calls.find((c) => c.sql.includes('impression_view_count'));
	assert.deepEqual(update.params, [[11, 12], 100]);
});

test('reaction は同じ利用者の重複を数えず、スケッチに残す', async () => {
	let sketch = null;
	const { adapter, calls } = recordingAdapter((sql, params) => {
		if (sql.startsWith('SELECT 1 FROM posts')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
		if (sql.includes('FROM post_impression_sketches WHERE post_id')) {
			return sketch ? { rows: [{ reaction_bitmap: sketch.reaction, detail_hll: sketch.detail }], rowCount: 1 } : { rows: [], rowCount: 0 };
		}
		if (sql.includes('INSERT INTO post_impression_sketches')) {
			sketch = { reaction: params[1], detail: params[2] };
			return { rows: [], rowCount: 1 };
		}
		if (sql.includes('UPDATE posts')) return { rows: [], rowCount: 1 };
		return null;
	});
	await adapter.recordImpressions(7, [21], 'reaction');
	await adapter.recordImpressions(7, [21], 'reaction');
	await adapter.recordImpressions(8, [21], 'reaction');
	const bitmap = RoaringBitmap.deserialize(sketch.reaction);
	assert.equal(bitmap.cardinality(), 2);
	assert.equal(bitmap.has(7), true);
	assert.equal(bitmap.has(8), true);
	const update = calls.filter((c) => c.sql.includes('UPDATE posts')).pop();
	assert.deepEqual(update.params, [21, 2, 0]);
});

test('detail は 100 人の推定値が誤差の範囲に収まる', async () => {
	let sketch = null;
	const { adapter } = recordingAdapter((sql, params) => {
		if (sql.startsWith('SELECT 1 FROM posts')) return { rows: [{ '?column?': 1 }], rowCount: 1 };
		if (sql.includes('FROM post_impression_sketches WHERE post_id')) {
			return sketch ? { rows: [{ reaction_bitmap: sketch.reaction, detail_hll: sketch.detail }], rowCount: 1 } : { rows: [], rowCount: 0 };
		}
		if (sql.includes('INSERT INTO post_impression_sketches')) {
			sketch = { reaction: params[1], detail: params[2] };
			return { rows: [], rowCount: 1 };
		}
		if (sql.includes('UPDATE posts')) return { rows: [], rowCount: 1 };
		return null;
	});
	for (let userId = 1; userId <= 100; userId += 1) {
		await adapter.recordImpressions(userId, [31], 'detail');
	}
	const estimate = HyperLogLog.deserialize(sketch.detail).estimate();
	assert.ok(Math.abs(estimate - 100) / 100 < 0.12, `estimate ${estimate}`);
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

test('監査は view を維持し、reaction と detail はスケッチから合わせる', async () => {
	const bitmap = new RoaringBitmap();
	bitmap.add(7);
	bitmap.add(8);
	const hll = new HyperLogLog();
	for (let userId = 1; userId <= 10; userId += 1) hll.add(userId);
	const { adapter, calls } = recordingAdapter((sql, params) => {
		if (sql.includes('FROM post_impression_sketches')) {
			return { rows: [{ reaction_bitmap: bitmap.serialize(), detail_hll: hll.serialize() }], rowCount: 1 };
		}
		if (sql.includes('UPDATE posts')) {
			return { rows: [{ id: 61, impression_view_count: 300 }], rowCount: 1 };
		}
		return null;
	});
	await adapter.auditAndHealPostCounters(61);
	const update = calls.find((c) => c.sql.includes('UPDATE posts'));
	assert.ok(!update.sql.includes('impression_view_count'), 'view は保存値を維持する');
	assert.equal(update.params[1], 2);
	assert.ok(Math.abs(update.params[2] - 10) <= 2, `detail ${update.params[2]}`);
});
