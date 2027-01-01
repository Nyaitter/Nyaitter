'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const keywords = require('../../services/PostKeywordService');
let extract;
keywords.extractPostKeywords = (body) => extract(body);
const PostgresAdapter = require('./postgres/PostgresAdapter');

const pgModule = process.env.NYAITTER_TEST_PGLITE_MODULE;
async function fixture(t) {
	const { PGlite } = require(pgModule);
	const pg = new PGlite();
	t.after(() => pg.close());
	await pg.exec(`
		CREATE TABLE posts (id int PRIMARY KEY, user_id int DEFAULT 1, content text, view_content text,
			tags jsonb, genres jsonb, created_at timestamptz DEFAULT now());
		CREATE TABLE post_feedback (user_id int, post_id int REFERENCES posts ON DELETE CASCADE,
			kind text, created_at timestamptz, PRIMARY KEY (user_id,post_id,kind));
		CREATE TABLE likes (post_id int, user_id int, created_at timestamptz);
		CREATE TABLE stars (LIKE likes);
		CREATE TABLE user_keyword_affinities (user_id int, keyword text, score numeric, updated_at timestamptz, PRIMARY KEY(user_id,keyword));
		CREATE TABLE user_genre_affinities (user_id int, genre text, score numeric, updated_at timestamptz, PRIMARY KEY(user_id,genre));
	`);
	const db = new PostgresAdapter({});
	let held = 0, queries = 0;
	const query = (sql, args) => { queries++; return pg.query(sql, args); };
	let available = Promise.resolve();
	db.pool = { query, async connect() {
		const previous = available;
		let release;
		available = new Promise((resolve) => {release = resolve;});
		await previous;
		held++;
		return { query, release() { held--; release(); } };
	} };
	return { pg, db, held: () => held, queries: () => queries };
}

test('rebuild: tagless feedback debits genre once; fallback is per post and only affects feedback', { skip: !pgModule }, async (t) => {
	const { pg, db, queries } = await fixture(t);
	await pg.exec(`
		INSERT INTO posts (id,tags,genres) SELECT i, '["猫"]','[{"id":"daily","minis":[{"id":"pets"}]}]' FROM generate_series(1,35) i;
		INSERT INTO posts (id,user_id,tags,genres,content,view_content) VALUES
			(36,2,'[]','[{"id":"daily","minis":[{"id":"pets"}]}]','raw','visible');
		INSERT INTO post_feedback SELECT i,36,'not_interested','2027-01-01' FROM generate_series(1,32) i;
		INSERT INTO likes VALUES(36,1,now());
		INSERT INTO stars VALUES(36,1,now());
	`);
	let calls = 0;
	extract = async (body) => { assert.equal(body, 'visible'); calls++; return ['猫','猫']; };
	const start = performance.now();
	const dry = await db.recomputeUserAffinities({ dryRun:true });
	t.diagnostic(JSON.stringify({ fixture: '35 authored / 32 tagless feedbacks / 1 post', calls, queries: queries(), elapsedMs: +(performance.now()-start).toFixed(1), genreMax: dry.genre.maxScoreAfter }));
	assert.equal(calls, 1);
	assert.equal(dry.genre.maxScoreAfter, 24); // 35 authored + 1 like + 3 star - 15 feedback
	assert.equal((await pg.query('SELECT * FROM user_genre_affinities')).rows.length, 0);
	await db.recomputeUserAffinities();
	const scores = async (table, key) => (await pg.query(`SELECT ${key},score::int FROM ${table} WHERE user_id=1 ORDER BY 1`)).rows;
	assert.deepEqual(await scores('user_genre_affinities','genre'), [{genre:'daily',score:24},{genre:'daily/pets',score:24}]);
	assert.deepEqual(await scores('user_keyword_affinities','keyword'), [{keyword:'猫',score:20}]);
	assert.equal((await pg.query('SELECT * FROM user_keyword_affinities WHERE user_id=2')).rows.length,0);
	const again = await db.recomputeUserAffinities({dryRun:true});
	assert.equal(again.genre.changed + again.keyword.changed,0);
});

test('dislike: release pool before cold extraction; honor concurrent edits, deletes and claims', { skip: !pgModule }, async (t) => {
	const { pg, db, held } = await fixture(t);
	for (const id of [1,2,3,4,5]) {
		await pg.query("INSERT INTO posts (id,content,tags,genres) VALUES ($1,'original','[]','[]')",[id]);
	}
	const debits = [];
	db._adjustUserKeywordAffinitiesForTags = async (_,u,tags,delta) => debits.push([u,tags,delta]);
	db._adjustUserGenreAffinitiesForGenres = async () => {};
	let calls = 0;
	extract = async (body) => {calls++; assert.equal(held(),0); return [body];};
	assert.equal(await db.dislikePost(1,1),true);
	assert.equal(await db.dislikePost(1,1),true);
	assert.equal(calls,1);
	extract = async (body) => {
		if (body === 'original') {
			assert.equal(held(),0);
			await pg.exec("UPDATE posts SET content='edited' WHERE id=2");
		}
		return [body];
	};
	assert.equal(await db.dislikePost(2,2),true);
	extract = async () => {
		assert.equal(held(),0);
		await pg.exec("UPDATE posts SET tags='[\"stored\"]' WHERE id=3");
		return ['stale'];
	};
	assert.equal(await db.dislikePost(3,3),true);
	extract = async () => { await pg.exec('DELETE FROM posts WHERE id=4'); return ['deleted']; };
	assert.equal(await db.dislikePost(4,4),false);
	extract = async () => { await pg.exec("INSERT INTO post_feedback VALUES(5,5,'not_interested',now())"); return ['duplicate']; };
	assert.equal(await db.dislikePost(5,5),true);
	assert.deepEqual(debits, [[1,['original'],-15],[2,['edited'],-15],[3,['stored'],-15]]);
});

test('dislike: concurrent identical content shares extraction; failed extraction leaves no receipt', { skip: !pgModule }, async (t) => {
	const { pg, db, held } = await fixture(t);
	await pg.exec("INSERT INTO posts (id,content,tags,genres) VALUES (1,'first','[]','[]'),(2,'first','[]','[]')");
	let failedCalls = 0;
	extract = async () => { failedCalls++; throw new Error('tokenizer unavailable'); };
	await assert.rejects(db.dislikePost(2,1), /tokenizer unavailable/);
	assert.equal(failedCalls,1);
	assert.equal((await pg.query('SELECT COUNT(*)::int AS n FROM post_feedback')).rows[0].n,0);
	let start, finish, secondReady;
	const started = new Promise(r=>{start=r;});
	const gate = new Promise(r=>{finish=r;});
	const second = new Promise(r=>{secondReady=r;});
	const apply = db._withTransaction.bind(db);
	db._withTransaction = async operation => {
		const result = await apply(operation);
		if (result && typeof result === 'object' && calls > 0) secondReady();
		return result;
	};
	let calls=0, debits=0;
	extract = async () => {calls++; assert.equal(held(),0); start(); await gate; return ['猫'];};
	db._adjustUserKeywordAffinitiesForTags = async () => {debits++;};
	db._adjustUserGenreAffinitiesForGenres = async () => {};
	const first = db.dislikePost(1,1);
	await started;
	const repeat = db.dislikePost(1,1);
	await second;
	// Let the second optimistic reader enter the shared in-flight extraction.
	await new Promise(resolve => setImmediate(resolve));
	finish();
	assert.deepEqual(await Promise.all([first,repeat]),[true,true]);
	assert.equal(calls,1);
	assert.equal(debits,1);
});

test('retry backoff yields the database connection to other work', async () => {
	const db = new PostgresAdapter({});
	let held = false, attempts = 0;
	const commands = [];
	db.pool = { async connect() {
		assert.equal(held,false);
		held = true;
		return { query: async (sql) => commands.push(sql), release() { assert.equal(held,true); held=false; } };
	} };
	db._waitForTransactionRetry = async () => {
		assert.equal(held,false);
		const neighbor = await db.pool.connect();
		await neighbor.query('SELECT 1');
		neighbor.release();
	};
	const output = await db._withTransaction(() => {
		if (++attempts === 1) throw Object.assign(new Error('retry'),{code:'40001'});
		return 'done';
	});
	assert.equal(output,'done');
	assert.deepEqual(commands,['BEGIN','ROLLBACK','SELECT 1','BEGIN','COMMIT']);
});
