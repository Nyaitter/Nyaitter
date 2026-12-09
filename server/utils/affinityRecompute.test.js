'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');

const GENRES = [{ id: 'daily', score: 1, minis: [{ id: 'family', score: 1 }] }];

function snapshot(db) {
	const conv = (store) => {
		const out = {};
		for (const [userId, per] of store.entries()) {
			out[userId] = {};
			for (const [key, entry] of per.entries()) out[userId][key] = Number(entry.score);
		}
		return out;
	};
	return { keyword: conv(db.userKeywordAffinityByUser), genre: conv(db.userGenreAffinityByUser) };
}

// 再導出は通常経路の増分結果と一致し、壊れた値を現在状態から立て直せる。
test('親和度の再導出が増分結果と一致し、汚染を除去できる', async () => {
	const db = new InMemoryAdapter();
	const a = await db.createUser({ name: 'a' });
	const b = await db.createUser({ name: 'b' });
	const c = await db.createUser({ name: 'c' });
	const d = await db.createUser({ name: 'd' });

	const p1 = await db.createPost({ userId: a.id, content: 'p1', tags: ['music', 'rock'], genres: GENRES });
	const p2 = await db.createPost({ userId: a.id, content: 'p2', tags: ['music'], genres: [] });
	await db.updatePost(p1.id, { content: 'p1', tags: ['music', 'jazz'], genres: GENRES });
	await db.toggleLike(b.id, p1.id);
	await db.toggleStar(c.id, p1.id);
	await db.dislikePost(d.id, p2.id);

	const expected = {
		keyword: {
			[a.id]: { music: 2, jazz: 1 },
			[b.id]: { music: 1, jazz: 1 },
			[c.id]: { music: 3, jazz: 3 },
		},
		genre: {
			[a.id]: { daily: 1, 'daily/family': 1 },
			[b.id]: { daily: 1, 'daily/family': 1 },
			[c.id]: { daily: 3, 'daily/family': 3 },
		},
	};
	assert.deepEqual(snapshot(db), expected);

	// 値を膨らませても再導出で現在状態どおりに戻る。
	for (const per of db.userKeywordAffinityByUser.values()) {
		for (const [key, entry] of per.entries()) per.set(key, { ...entry, score: entry.score * 1000 + 7 });
	}
	const dry = await db.recomputeUserAffinities({ dryRun: true });
	assert.ok(dry.keyword.changed > 0);
	assert.notDeepEqual(snapshot(db), expected);
	await db.recomputeUserAffinities({});
	assert.deepEqual(snapshot(db), expected);

	// 削除した投稿の分は再導出に残らない。
	await db.deletePost(p2.id, a.id);
	await db.recomputeUserAffinities({});
	assert.equal(snapshot(db).keyword[a.id].music, 1);
});
