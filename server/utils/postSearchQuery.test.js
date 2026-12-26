'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { parsePostSearchQuery, resolvePostSearchQuery, matchesPostSearch, buildPostSearchSql } = require('./postSearchQuery');

const makePost = (overrides = {}) => ({
	content: '',
	tags: [],
	userId: 1,
	createdAt: '2026-01-15T12:00:00.000Z',
	attachments: [],
	...overrides,
});

test('1語だけの検索はあいまい検索のまま', () => {
	assert.equal(parsePostSearchQuery('猫').advanced, false);
	assert.equal(parsePostSearchQuery('').advanced, false);
});

test('複数語は AND になる', () => {
	const search = parsePostSearchQuery('猫 写真');
	assert.equal(search.advanced, true);
	assert.equal(matchesPostSearch(makePost({ content: '猫の写真' }), search), true);
	assert.equal(matchesPostSearch(makePost({ content: '猫' }), search), false);
	assert.equal(matchesPostSearch(makePost({ content: '写真' }), search), false);
	// 語が本文とタグに分かれていてもよい
	assert.equal(matchesPostSearch(makePost({ content: '猫', tags: ['写真'] }), search), true);
});

test('OR はどちらか一方でよい', () => {
	const search = parsePostSearchQuery('猫 OR 犬');
	assert.equal(search.advanced, true);
	assert.equal(matchesPostSearch(makePost({ content: '猫' }), search), true);
	assert.equal(matchesPostSearch(makePost({ content: '犬' }), search), true);
	assert.equal(matchesPostSearch(makePost({ content: '鳥' }), search), false);
});

test('OR は最も弱い結合', () => {
	const search = parsePostSearchQuery('猫 写真 OR 犬');
	// (猫 AND 写真) OR 犬 として解釈する
	assert.equal(matchesPostSearch(makePost({ content: '猫' }), search), false);
	assert.equal(matchesPostSearch(makePost({ content: '写真' }), search), false);
	assert.equal(matchesPostSearch(makePost({ content: '猫の写真' }), search), true);
	assert.equal(matchesPostSearch(makePost({ content: '犬' }), search), true);
});

test('OR と演算子を併用できる', () => {
	const search = parsePostSearchQuery('猫 has:media OR 犬');
	assert.equal(matchesPostSearch(makePost({ content: '猫' }), search), false);
	assert.equal(matchesPostSearch(makePost({ content: '猫', attachments: [{ key: 'a' }] }), search), true);
	assert.equal(matchesPostSearch(makePost({ content: '犬' }), search), true);
});

test('否定と組み合わせられる', () => {
	const search = parsePostSearchQuery('猫 -has:media');
	assert.equal(matchesPostSearch(makePost({ content: '猫' }), search), true);
	assert.equal(matchesPostSearch(makePost({ content: '猫', attachments: [{ key: 'a' }] }), search), false);
});

test('引用符フレーズと OR を組み合わせられる', () => {
	const search = parsePostSearchQuery('"猫 写真" OR 犬');
	assert.equal(matchesPostSearch(makePost({ content: '今日の猫 写真です' }), search), true);
	assert.equal(matchesPostSearch(makePost({ content: '猫の写真' }), search), false);
	assert.equal(matchesPostSearch(makePost({ content: '犬' }), search), true);
});

test('端や連続の OR は落とす', () => {
	const trailing = parsePostSearchQuery('猫 OR');
	assert.equal(trailing.advanced, true);
	assert.deepEqual(trailing.tokens.map((token) => token.type), ['text']);
	assert.equal(matchesPostSearch(makePost({ content: '猫' }), trailing), true);
	assert.equal(parsePostSearchQuery('OR').advanced, false);
	const doubled = parsePostSearchQuery('猫 OR OR 犬');
	assert.equal(matchesPostSearch(makePost({ content: '犬' }), doubled), true);
	assert.equal(matchesPostSearch(makePost({ content: '鳥' }), doubled), false);
});

test('小文字の or は通常の語として扱う', () => {
	const search = parsePostSearchQuery('cat or dog');
	assert.equal(search.tokens.every((token) => token.type === 'text'), true);
	assert.equal(matchesPostSearch(makePost({ content: 'cat or dog' }), search), true);
	assert.equal(matchesPostSearch(makePost({ content: 'cat dog' }), search), false);
});

test('from: は OR のグループごとに解決される', async () => {
	const db = {
		getUserById: async () => null,
		getUserByScid: async (scid) => (scid === 'alice' ? { id: 7 } : null),
	};
	const search = await resolvePostSearchQuery(db, 'from:alice OR 猫');
	assert.equal(search.tokens.find((token) => token.type === 'from').userId, 7);
	assert.equal(matchesPostSearch(makePost({ userId: 7, content: '何か' }), search), true);
	assert.equal(matchesPostSearch(makePost({ userId: 8, content: '猫' }), search), true);
	assert.equal(matchesPostSearch(makePost({ userId: 8, content: '犬' }), search), false);
});

test('既存の演算子は従来どおり使える', () => {
	const since = parsePostSearchQuery('猫 since:2026-01-01 until:2026-02-01');
	assert.equal(matchesPostSearch(makePost({ content: '猫' }), since), true);
	const reply = parsePostSearchQuery('is:reply');
	assert.equal(matchesPostSearch(makePost({ replyTo: 42 }), reply), true);
	assert.equal(matchesPostSearch(makePost({}), reply), false);
	assert.throws(() => parsePostSearchQuery('has:unknown'), /has:/);
});

test('SQL は AND を別々の絞り込み条件にする', () => {
	const search = parsePostSearchQuery('猫 写真');
	const pg = buildPostSearchSql(search);
	assert.equal(pg.clauses.length, 2);
	assert.deepEqual(pg.values, ['%猫%', '%写真%']);
	assert.deepEqual(pg.clauses.map(clause => clause.match(/\$\d+/g)), [['$1', '$1'], ['$2', '$2']]);

	const sqlite = buildPostSearchSql(search, { dialect: 'sqlite' });
	assert.equal(sqlite.clauses.length, 2);
	assert.deepEqual(sqlite.values, ['%猫%', '%猫%', '%写真%', '%写真%']);
});

test('SQL は OR を1つの条件にまとめる', () => {
	for (const dialect of ['postgres', 'sqlite']) {
		const values = [];
		const { clauses } = buildPostSearchSql(parsePostSearchQuery('猫 写真 OR 犬'), { dialect, values });
		assert.equal(clauses.length, 1);
		assert.match(clauses[0], /\) OR \(/);
		assert.deepEqual(values, dialect === 'postgres'
			? ['%猫%', '%写真%', '%犬%']
			: ['%猫%', '%猫%', '%写真%', '%写真%', '%犬%', '%犬%']);
	}
});

test('Postgres は表示本文とタグに同じ引数を使い、OR の両側にエイリアスを付ける', () => {
	const search = parsePostSearchQuery('NEKO OR cat_100%');
	const pattern = buildPostSearchSql(search, { values: [7], alias: 'p' });
	assert.equal(pattern.clauses.length, 1);
	assert.deepEqual(pattern.values, [7, '%neko%', '%cat\\_100\\%%']);
	assert.deepEqual(pattern.clauses[0].match(/p\.\w+ ILIKE \$\d+/g), [
		'p.view_content ILIKE $2', 'p.tags_search_text ILIKE $2',
		'p.view_content ILIKE $3', 'p.tags_search_text ILIKE $3',
	]);

	const position = buildPostSearchSql(search, { values: [7], alias: 'p', textForm: 'position' });
	assert.equal(position.clauses.length, 1);
	assert.deepEqual(position.values, [7, 'neko', 'cat_100%']);
	assert.deepEqual(position.clauses[0].match(/\$\d+ in p\.\w+/g), [
		'$2 in p.view_content_lower', '$2 in p.tags_search_text_lower',
		'$3 in p.view_content_lower', '$3 in p.tags_search_text_lower',
	]);
});

test('SQLite は表示本文とタグをまたぐ AND を OR より先に判定する', t => {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec(`
		CREATE TABLE posts (id INTEGER, content TEXT, view_content TEXT, tags TEXT);
		INSERT INTO posts VALUES
			(1, '猫', '猫', '["写真"]'),
			(2, '猫', '猫', '[]'),
			(3, '写真', '写真', '[]'),
			(4, '犬', '犬', '[]'),
			(5, '', NULL, '["犬"]'),
			(6, '犬', '鳥', '[]');
	`);

	const ids = query => {
		const { clauses, values } = buildPostSearchSql(parsePostSearchQuery(query), { dialect: 'sqlite', alias: 'p' });
		return db.prepare(`SELECT p.id FROM posts p WHERE ${clauses.join(' AND ')} ORDER BY p.id`)
			.all(...values).map(row => row.id);
	};
	assert.deepEqual(ids('猫 写真'), [1]);
	assert.deepEqual(ids('猫 写真 OR 犬'), [1, 4, 5]);
});

test('演算子と除外語を組み合わせ、未対応の演算子は検索語として扱う', () => {
	const { tokens } = parsePostSearchQuery('to:@bob has:image lang:ja -exclude "exact phrase" invented:value -"two words"');
	assert.deepEqual(tokens.map(({ type, value, negative }) => [type, value, Boolean(negative)]), [
		['to', '@bob', false],
		['has', 'image', false],
		['lang', 'ja', false],
		['text', 'exclude', true],
		['text', 'exact phrase', false],
		['text', 'invented:value', false],
		['text', 'two words', true],
	]);
	assert.equal(parsePostSearchQuery('-exclude').advanced, true);
	for (const query of ['since:2026-02-29', 'until:2026-01-01x', 'has:', 'lang:ja%']) {
		assert.throws(() => parsePostSearchQuery(query), { statusCode: 400 });
	}
});

test('SQLite とメモリは返信先・言語・添付種別・除外を同じ条件で検索する', async t => {
	const db = new DatabaseSync(':memory:');
	t.after(() => db.close());
	db.exec(`CREATE TABLE posts (
		id INTEGER, user_id INTEGER, content TEXT, view_content TEXT, tags TEXT,
		created_at TEXT, attachments TEXT, reply_to INTEGER, language TEXT
	)`);
	const parent = makePost({ id: 1, userId: 7 });
	const reply = makePost({ id: 2, replyTo: 1, content: 'exact phrase https://example.test', language: 'ja', attachments: [{ type: 'image' }] });
	const posts = [
		parent, reply,
		{ ...reply, id: 3, tags: ['exclude'] },
		{ ...reply, id: 4, attachments: [{ type: 'video' }] },
		{ ...reply, id: 5, language: null },
		{ ...reply, id: 6, replyTo: null },
		{ ...reply, id: 7, createdAt: '2026-02-01T00:00:00Z' },
		{ ...reply, id: 8, attachments: ['legacy-key'] },
	];
	const insert = db.prepare('INSERT INTO posts VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)');
	for (const post of posts) {
		insert.run(post.id, post.userId, post.content, post.content, JSON.stringify(post.tags),
			post.createdAt, JSON.stringify(post.attachments), post.replyTo ?? null, post.language ?? null);
	}
	const users = {
		getUserByScid: async () => null,
		getUserByHandleId: async name => name === 'bob' ? { id: 7 } : null,
		getUserById: async id => ({ id }),
	};
	for (const [query, expected] of [
		['from:1 to:@bob since:2026-01-01 until:2026-02-01 has:image has:link lang:ja -exclude "exact phrase"', [2]],
		['to:bob has:video', [4]],
		['to:missing', []],
		['"x\' OR 1=1 -- %_"', []],
	]) {
		const search = await resolvePostSearchQuery(users, query);
		const { clauses, values } = buildPostSearchSql(search, { dialect: 'sqlite', alias: 'p' });
		assert.deepEqual(db.prepare(`SELECT id FROM posts p WHERE ${clauses.join(' AND ')} ORDER BY id`)
			.all(...values).map(row => row.id), expected);
		assert.deepEqual(posts.filter(post => matchesPostSearch(post, search, id => posts.find(row => row.id === id)?.userId))
			.map(post => post.id), expected);
		const pg = buildPostSearchSql(search, { alias: 'p', textForm: 'position' });
		assert.ok(!pg.clauses.join(' ').includes("x' OR 1=1"));
	}
});

const pgPort = Number(process.env.NYAITTER_TEST_PG_PORT);
test('PostgreSQL の順序検索で高度な演算子を実行できる', { skip: !pgPort }, async t => {
	const { Client } = require('pg');
	const { orderedSearchSql, classifySearchWindow } = require('./orderedSearchWindow');
	const db = new Client({ host: '127.0.0.1', port: pgPort, user: 'test', database: 'postgres' });
	await db.connect();
	t.after(() => db.end());
	await db.query(`CREATE TEMP TABLE posts (
		id BIGINT PRIMARY KEY, user_id BIGINT, content TEXT, view_content TEXT, tags JSONB DEFAULT '[]',
		tags_search_text TEXT DEFAULT '', created_at TIMESTAMPTZ, attachments JSONB DEFAULT '[]',
		reply_to BIGINT, repost_to BIGINT, group_id TEXT, language TEXT
	);
	INSERT INTO posts (id, user_id, reply_to, language, content, view_content, attachments, created_at) VALUES
		(1, 7, NULL, 'ja', 'parent', 'parent', '[]', '2026-01-01'),
		(2, 8, 1, 'ja', 'exact phrase', 'exact phrase', '[{"type":"video"}]', '2026-01-02'),
		(3, 8, 1, 'ja', 'exact phrase exclude', 'exact phrase exclude', '[{"type":"video"}]', '2026-01-03'),
		(4, 8, 1, 'en', 'exact phrase', 'exact phrase', '[{"type":"video"}]', '2026-01-04')`);
	const query = 'to:7 lang:ja has:video "exact phrase" -exclude';
	const filters = await resolvePostSearchQuery({ getUserById: async id => ({ id }) }, query);
	const options = { query, filters, limit: 10 };
	const { sql, values } = orderedSearchSql(options, 'postgres');
	const { rows } = await db.query(sql, values);
	assert.deepEqual(rows.map(row => Number(row.id)), [2]);
	assert.deepEqual(classifySearchWindow(rows, options).points.map(point => point.match), [true]);
});
