'use strict';

// searchHashtags は直近の投稿本文から、入力の前方に一致する
// ハッシュタグだけを件数付きで返す。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');

function buildAdapter() {
	const adapter = new InMemoryAdapter({});
	const now = Date.now();
	let id = 0;
	const add = (userId, content, extra = {}) => {
		id += 1;
		adapter.posts.set(id, {
			id,
			userId,
			content,
			viewContent: content,
			tags: [],
			createdAt: new Date(now - id * 1000).toISOString(),
			...extra,
		});
		adapter.postIdsNewest.push(id);
	};
	add(1, '見て #ニコニコ20周年 すごい');
	add(2, '見て #ニコニコ20周年 すごい');
	add(3, '見て #ニコニコ20周年 すごい');
	add(4, '#ニコニコ漫画 を読んだ');
	add(5, '#ニコニコ漫画 を読んだ');
	add(6, '#ニコニコ だけ');
	add(7, '#ニコニコニコイチ もある');
	add(8, '#NicoLive tonight');
	add(9, '#nicolive again');
	add(10, '関係ない #猫 の話');
	add(11, '#1234 はユーザーIDへの言及');
	add(12, '#ニコニコ20周年 だけど鍵付き', { lock: true });
	add(13, '#ニコニコ20周年 だけど隠し', { mask: true });
	add(14, '#ニコニコ20周年 だけどグループ', { groupId: 9 });
	add(15, '#ニコニコ20周年 だけど古い', { createdAt: new Date(now - 40 * 24 * 60 * 60 * 1000).toISOString() });
	return adapter;
}

test('前方一致で絞り込み、利用者の多い順に返す', async () => {
	const adapter = buildAdapter();
	const hashtags = await adapter.searchHashtags('ニコニコ', 10);
	assert.deepEqual(hashtags, [
		{ tag_name: '#ニコニコ20周年', occurrence_count: 3 },
		{ tag_name: '#ニコニコ漫画', occurrence_count: 2 },
		{ tag_name: '#ニコニコ', occurrence_count: 1 },
		{ tag_name: '#ニコニコニコイチ', occurrence_count: 1 },
	]);
});

test('英字の前方一致は大文字小文字を区別しない', async () => {
	const adapter = buildAdapter();
	const hashtags = await adapter.searchHashtags('nico', 10);
	assert.deepEqual(hashtags, [
		{ tag_name: '#NicoLive', occurrence_count: 2 },
	]);
});

test('件数上限を守る', async () => {
	const adapter = buildAdapter();
	const hashtags = await adapter.searchHashtags('ニコニコ', 2);
	assert.equal(hashtags.length, 2);
	assert.equal(hashtags[0].tag_name, '#ニコニコ20周年');
});

test('一致なしと不正な入力は空を返す', async () => {
	const adapter = buildAdapter();
	assert.deepEqual(await adapter.searchHashtags('存在しないタグ', 10), []);
	assert.deepEqual(await adapter.searchHashtags('', 10), []);
	assert.deepEqual(await adapter.searchHashtags('a b', 10), []);
	assert.deepEqual(await adapter.searchHashtags('123', 10), []);
});

test('先頭の # が付いた入力も受け付ける', async () => {
	const adapter = buildAdapter();
	const hashtags = await adapter.searchHashtags('#猫', 10);
	assert.deepEqual(hashtags, [{ tag_name: '#猫', occurrence_count: 1 }]);
});

const pgEngine = process.env.NYAITTER_TEST_PGLITE_MODULE;
test('PostgreSQLのタグ候補は取り直したブロック一覧で現在の双方のブロックを反映する', { skip: !pgEngine }, async (t) => {
	const { PGlite } = require(pgEngine);
	const PostgresAdapter = require('./postgres/PostgresAdapter');
	const pg = new PGlite();
	await pg.waitReady;
	t.after(() => pg.close());
	await pg.exec(`
		CREATE TABLE users (id int PRIMARY KEY, "block" jsonb DEFAULT '[]', shadow bool DEFAULT false,
			settings jsonb DEFAULT '{}', created_at timestamptz DEFAULT now());
		CREATE TABLE posts (id int PRIMARY KEY, user_id int, content text, view_content text,
			group_id uuid, lock bool, mask bool, scheduled_at timestamptz, created_at timestamptz DEFAULT now());
		INSERT INTO users (id) VALUES (2), (3), (4);
		INSERT INTO posts (id, user_id, content, view_content)
			VALUES (1, 2, '#sharedtag', '#sharedtag'), (2, 4, '#sharedtag', '#sharedtag'),
			       (3, 2, '#differenttag', '#differenttag');
	`);
	const { readFileSync } = require('node:fs');
	const { join } = require('node:path');
	await pg.exec(readFileSync(join(__dirname, '../../migrations/121_post_options.sql'), 'utf8'));
	await pg.exec(`INSERT INTO posts (id, user_id, content, view_content, post_options)
		VALUES (4, 3, '#sharedtag', '#sharedtag', '{"visibility":"private"}')`);
	let queries = 0;
	const db = Object.create(PostgresAdapter.prototype);
	db.pool = { query: (...args) => { queries++; return pg.query(...args); } };
	// The authenticated hashtag query must not rely on the timeline helper.
	db._getViewerBlockIds = () => assert.fail('unexpected cached relationship lookup');
	assert.deepEqual(await db.searchHashtags('shared', 10, 3), [{ tag_name: '#sharedtag', occurrence_count: 2 }]);
	for (const [id, block] of [[3, [2]], [3, ['2']], [2, [3]], [2, ['3']]]) {
		await pg.exec("UPDATE users SET \"block\" = '[]'");
		await pg.query('UPDATE users SET "block" = $2::jsonb WHERE id = $1', [id, JSON.stringify(block)]);
		assert.deepEqual(await db.searchHashtags('shared', 10, 3), [{ tag_name: '#sharedtag', occurrence_count: 1 }]);
	}
	assert.deepEqual(await db.searchHashtags('shared', 10), [{ tag_name: '#sharedtag', occurrence_count: 2 }]);
	await pg.exec("UPDATE users SET \"block\" = '[]'");
	assert.deepEqual(await db.searchHashtags('shared', 10, 3), [{ tag_name: '#sharedtag', occurrence_count: 2 }]);
	assert.equal(queries, 13);
});
