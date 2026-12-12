'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
	recordPostImpressions,
	recordRawImpressions,
	flushRawImpressions,
	setImpressionViewSampler,
	resetImpressionViewSampler,
} = require('./ImpressionService');

test('同じ利用者・経路・投稿の記録は繰り返しても1回だけ問い合わせる', async () => {
	setImpressionViewSampler(() => true);
	try {
	const calls = [];
	const db = {
		recordImpressions: async (userId, ids, kind) => { calls.push([userId, ids, kind]); return ids; },
	};
	const targets = [{ id: 910001, userId: 2 }, { id: 910002, userId: 2 }];
	await recordPostImpressions(db, 910100, 'view', targets);
	await recordPostImpressions(db, 910100, 'view', targets);
	assert.deepEqual(calls, [[910100, [910001, 910002], 'view']]);
	// 経路が違えば別に数える。
	await recordPostImpressions(db, 910100, 'detail', targets);
	assert.equal(calls.length, 2);
	} finally {
		resetImpressionViewSampler();
	}
});

test('view はサンプリングで外れた分は数えず、直近閲覧には残す', async () => {
	setImpressionViewSampler(() => false);
	try {
		const calls = [];
		const recent = [];
		const db = {
			recordImpressions: async (userId, ids, kind) => { calls.push([userId, ids, kind]); return ids; },
			recordRecentViews: async (userId, ids) => { recent.push([userId, ids]); return ids; },
		};
		await recordPostImpressions(db, 910110, 'view', [{ id: 910011, userId: 2 }]);
		assert.deepEqual(calls, []);
		assert.deepEqual(recent, [[910110, [910011]]]);
	} finally {
		resetImpressionViewSampler();
	}
});

test('view はサンプリングで選ばれた分だけ数える', async () => {
	let calls = 0;
	setImpressionViewSampler(() => {
		calls += 1;
		return calls % 2 === 0;
	});
	try {
		const recorded = [];
		const db = {
			recordImpressions: async (userId, ids, kind) => { recorded.push([userId, ids, kind]); return ids; },
			recordRecentViews: async () => [],
		};
		const targets = [{ id: 910021, userId: 2 }, { id: 910022, userId: 2 }, { id: 910023, userId: 2 }, { id: 910024, userId: 2 }];
		await recordPostImpressions(db, 910111, 'view', targets);
		assert.deepEqual(recorded, [[910111, [910022, 910024], 'view']]);
	} finally {
		resetImpressionViewSampler();
	}
});

test('記録に失敗した分は次回に再試行できる', async () => {
	setImpressionViewSampler(() => true);
	try {
	let attempts = 0;
	const db = {
		recordImpressions: async () => { attempts += 1; throw new Error('down'); },
	};
	const targets = [{ id: 910003, userId: 2 }];
	await recordPostImpressions(db, 910101, 'view', targets);
	await recordPostImpressions(db, 910101, 'view', targets);
	assert.equal(attempts, 2);
	} finally {
		resetImpressionViewSampler();
	}
});

test('生の表示回数は短時間分をまとめて件数付きで加算する', async () => {
	const calls = [];
	const db = {
		addRawImpressions: async (ids, counts) => { calls.push([ids, counts]); },
	};
	await recordRawImpressions(db, [{ id: 910004 }, { id: 910005 }]);
	await recordRawImpressions(db, [{ id: 910004 }]);
	assert.equal(calls.length, 0);
	await flushRawImpressions(db);
	assert.deepEqual(calls, [[[910004, 910005], [2, 1]]]);
});
