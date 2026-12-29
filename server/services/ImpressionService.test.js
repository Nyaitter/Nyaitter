'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
	getImpressionMetrics,
	recordPostImpressions,
	recordRawImpressions,
	flushImpressions,
	setRawImpressionsFlushedListener,
	withoutRawImpressionCount,
} = require('./ImpressionService');

test('同じ利用者・経路・投稿の記録は繰り返しても1回だけ問い合わせる', async () => {
	const calls = [];
	const db = {
		recordImpressions: async (userId, ids, kind) => { calls.push([userId, ids, kind]); return ids; },
	};
	const targets = [{ id: 910001, userId: 2 }, { id: 910002, userId: 2 }];
	await recordPostImpressions(db, 910100, 'view', targets);
	await recordPostImpressions(db, 910100, 'view', targets);
	await flushImpressions(db);
	assert.deepEqual(calls, [[910100, [910001, 910002], 'view']]);
	// 経路が違えば別に数える。
	await recordPostImpressions(db, 910100, 'detail', targets);
	assert.equal(calls.length, 2);
});

test('view は flush までまとめて書き込み、複数ページ分を1回に集約する', async () => {
	const calls = [];
	const db = {
		recordImpressions: async (userId, ids, kind) => { calls.push([userId, ids, kind]); return ids; },
	};
	await recordPostImpressions(db, 910120, 'view', [{ id: 910021, userId: 2 }, { id: 910022, userId: 2 }]);
	await recordPostImpressions(db, 910120, 'view', [{ id: 910022, userId: 2 }, { id: 910023, userId: 2 }]);
	await recordPostImpressions(db, 910121, 'view', [{ id: 910024, userId: 2 }]);
	assert.equal(calls.length, 0, '読み取りページの返却では書き込まない');
	await flushImpressions(db);
	assert.deepEqual(calls, [
		[910120, [910021, 910022, 910023], 'view'],
		[910121, [910024], 'view'],
	]);
});

test('view は全員分を数え、直近閲覧にも残す', async () => {
	const calls = [];
	const recent = [];
	const db = {
		recordImpressions: async (userId, ids, kind) => { calls.push([userId, ids, kind]); return ids; },
		recordRecentViews: async (userId, ids) => { recent.push([userId, ids]); return ids; },
	};
	await recordPostImpressions(db, 910110, 'view', [{ id: 910011, userId: 2 }]);
	assert.deepEqual(recent, [[910110, [910011]]]);
	await flushImpressions(db);
	assert.deepEqual(calls, [[910110, [910011], 'view']]);
});

test('記録に失敗した分は次回に再試行できる', async () => {
	let attempts = 0;
	const db = {
		recordImpressions: async () => { attempts += 1; throw new Error('down'); },
	};
	const targets = [{ id: 910003, userId: 2 }];
	await recordPostImpressions(db, 910101, 'view', targets);
	await flushImpressions(db);
	await recordPostImpressions(db, 910101, 'view', targets);
	await flushImpressions(db);
	assert.equal(attempts, 2);
});

test('生の表示回数は短時間分をまとめて件数付きで加算する', async () => {
	const calls = [];
	const db = {
		addRawImpressions: async (ids, counts) => { calls.push([ids, counts]); },
	};
	await recordRawImpressions(db, [{ id: 910004 }, { id: 910005 }]);
	await recordRawImpressions(db, [{ id: 910004 }]);
	assert.equal(calls.length, 0);
	await flushImpressions(db);
	assert.deepEqual(calls, [[[910004, 910005], [2, 1]]]);
});

test('生の表示回数の加算が終わると購読への送り先へ投稿を渡す', async () => {
	const flushed = [];
	const db = {
		addRawImpressions: async () => {},
	};
	setRawImpressionsFlushedListener(async (flushedDb, ids) => { flushed.push([flushedDb === db, ids]); });
	try {
		await recordRawImpressions(db, [{ id: 910006 }]);
		await flushImpressions(db);
		assert.deepEqual(flushed, [[true, [910006]]]);
	} finally {
		setRawImpressionsFlushedListener(null);
	}
});

test('withoutRawImpressionCount は生の値だけを抜く', () => {
	assert.deepEqual(withoutRawImpressionCount({
		impression_count: 3.33,
		impression_view_count: 5,
		impression_reaction_count: 3,
		impression_detail_count: 2,
		impression_raw_count: 12,
		quote_count: 1,
	}), {
		impression_count: 3.33,
		impression_view_count: 5,
		impression_reaction_count: 3,
		impression_detail_count: 2,
		quote_count: 1,
	});
	assert.equal(withoutRawImpressionCount(null), null);
});

test('getImpressionMetrics は平均と内訳と引用数を返す', async () => {
	const db = {
		getImpressionCounts: async () => ({ view: 5, reaction: 3, detail: 2, raw: 12 }),
		getQuoteCount: async () => 1,
	};
	assert.deepEqual(await getImpressionMetrics(db, 910001), {
		impression_count: 3.33,
		impression_view_count: 5,
		impression_reaction_count: 3,
		impression_detail_count: 2,
		impression_raw_count: 12,
		quote_count: 1,
	});
});

test('getImpressionMetrics は取得できない項目を省く', async () => {
	const db = {
		getImpressionCounts: async () => { throw new Error('down'); },
	};
	assert.deepEqual(await getImpressionMetrics(db, 910001), {});
});

test('同じ窓の複数閲覧者と生表示は一つのDBバッチに統合する', async () => {
 const calls = [], notices = [];
 const db = {
   recordImpressions: async () => { throw Error('separate view write'); },
   addRawImpressions: async () => { throw Error('separate raw write'); },
   recordImpressionBatch: async (events, ids, counts) => { calls.push([events, ids, counts]); return {rawRecorded: ids}; },
 };
 setRawImpressionsFlushedListener(async (_, ids) => notices.push(ids));
 try {
   await recordPostImpressions(db, 910220, 'view', [{id:910221,userId:2},{id:910222,userId:2}]);
   await recordPostImpressions(db, 910223, 'view', [{id:910221,userId:2}]);
   await recordRawImpressions(db, [{id:910221},{id:910224}]);
   await recordRawImpressions(db, [{id:910221}]);
   await flushImpressions(db);
   assert.deepEqual(calls, [[[
     {userId:910220,postIds:[910221,910222],kind:'view'},
     {userId:910223,postIds:[910221],kind:'view'}
   ],[910221,910224],[2,1]]]);
   assert.deepEqual(notices,[[910221,910224]]);
 } finally { setRawImpressionsFlushedListener(null); }
});

test('DB書込中の追加flushは並行せず、後続記録を一度ずつ処理する', async () => {
 const calls = []; let release, entered;
 const start = new Promise(resolve => { entered = resolve; });
 const gate = new Promise(resolve => { release = resolve; });
 const db = {
   addRawImpressions: async () => { throw Error('separate raw write'); },
   recordImpressionBatch: async (events, ids, counts) => {
     calls.push([ids,counts]);
     if (calls.length===1) { entered(); await gate; }
     return {rawRecorded:ids};
   },
 };
 await recordRawImpressions(db,[{id:910231}]);
 const first = flushImpressions(db);
 await start;
 await recordRawImpressions(db,[{id:910231},{id:910232}]);
 const second=flushImpressions(db), third=flushImpressions(db);
 assert.equal(calls.length,1);
 release(); await Promise.all([first,second,third]);
 assert.deepEqual(calls,[[[910231],[1]],[[910231,910232],[1,1]]]);
});
