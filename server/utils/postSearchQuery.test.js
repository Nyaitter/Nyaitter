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
	assert.throws(() => parsePostSearchQuery('has:video'), /has:/);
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
