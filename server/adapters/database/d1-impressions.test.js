'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

// D1 プロキシのインプレッション記録が 3 経路とも bitmap で正確に数えることを、
// 実物の Worker を SQLite スタブで実行して固定する。
function d1Binding(sqlite) {
	return {
		prepare(sql) {
			let args = [];
			return {
				bind(...values) { args = values; return this; },
				async run() {
					const info = sqlite.prepare(sql).run(...args);
					return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
				},
				async all() { return { results: sqlite.prepare(sql).all(...args) }; },
				async first() { return sqlite.prepare(sql).get(...args) || null; },
			};
		},
		async batch(statements) {
			const results = [];
			for (const statement of statements) results.push(await statement.run());
			return results;
		},
	};
}

async function setup() {
	const sqlite = new DatabaseSync(':memory:');
	sqlite.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, scid TEXT, name TEXT, handle TEXT, handle_id TEXT, nyaitter_address TEXT,
      auth_provider TEXT DEFAULT 'local', provider_domain TEXT, external_id TEXT, external_profile TEXT,
      uuid TEXT, settings TEXT DEFAULT '{}', bio TEXT DEFAULT '', header_image TEXT, icon_data TEXT,
      verify INTEGER DEFAULT 0, admin INTEGER DEFAULT 0, admin_request_excluded INTEGER DEFAULT 0,
      freeze TEXT, shadow INTEGER DEFAULT 0, block TEXT DEFAULT '[]', account_operation TEXT,
      age_estimate INTEGER, age_source TEXT, age_estimated_at TEXT, age_samples INTEGER DEFAULT 0,
      created_at TEXT
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, content TEXT, attachments TEXT,
      mask INTEGER DEFAULT 0, mask_reason TEXT, lock INTEGER DEFAULT 0, announcement INTEGER DEFAULT 0,
      reply_to INTEGER, repost_to INTEGER, tags TEXT, tags_generated_at TEXT, group_id TEXT,
      group_announcement INTEGER DEFAULT 0, created_at TEXT, scheduled_at TEXT, language TEXT,
      genres TEXT, extraction_version INTEGER DEFAULT 0, age_rating INTEGER DEFAULT 0,
      scheduled_origin TEXT
    );
    CREATE TABLE likes (post_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (post_id, user_id));
    CREATE TABLE stars (post_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (post_id, user_id));
    CREATE TABLE reposts (post_id INTEGER NOT NULL, user_id INTEGER NOT NULL, PRIMARY KEY (post_id, user_id));
  `);
	sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0050_add_post_reply_control.sql'), 'utf8'));
	sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0075_post_options.sql'), 'utf8'));
	sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0041_post_impressions.sql'), 'utf8'));
	sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0055_impression_sketches.sql'), 'utf8'));
	sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0057_all_bitmap_impressions.sql'), 'utf8'));

	const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
	const worker = (await import(workerUrl)).default;
	const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
	async function call(method, requestPath, body) {
		const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
			method,
			headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
			body: body ? JSON.stringify(body) : undefined,
		}), env, {});
		return { status: response.status, body: await response.json() };
	}
	return { sqlite, call };
}

async function createPost(call, userId, content) {
	const created = await call('POST', '/posts', { userId, content });
	assert.equal(created.status, 200);
	return created.body.id;
}

test('view は 5 人でちょうど 5 になり、重複は数えない', async () => {
	const { sqlite, call } = await setup();
	const postId = await createPost(call, 1, 'hello');
	for (let userId = 2; userId <= 6; userId += 1) {
		const recorded = await call('POST', '/posts/impressions/record', { userId, postIds: [postId], kind: 'view' });
		assert.deepEqual(recorded.body.recorded, [postId]);
	}
	await call('POST', '/posts/impressions/record', { userId: 2, postIds: [postId], kind: 'view' });
	const metrics = await call('POST', '/posts/metrics/batch', { ids: [postId] });
	assert.equal(metrics.body[0].impression_view_count, 5);
	assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM post_impression_sketches').get().n, 1);
});

test('reaction は同じ利用者の重複を数えない', async () => {
	const { call } = await setup();
	const postId = await createPost(call, 1, 'hello');
	await call('POST', '/posts/impressions/record', { userId: 2, postIds: [postId], kind: 'reaction' });
	await call('POST', '/posts/impressions/record', { userId: 2, postIds: [postId], kind: 'reaction' });
	await call('POST', '/posts/impressions/record', { userId: 3, postIds: [postId], kind: 'reaction' });
	const metrics = await call('POST', '/posts/metrics/batch', { ids: [postId] });
	assert.equal(metrics.body[0].impression_reaction_count, 2);
});

test('detail は 100 人をちょうど 100 と数える', async () => {
	const { call } = await setup();
	const postId = await createPost(call, 1, 'hello');
	for (let userId = 2; userId <= 101; userId += 1) {
		const recorded = await call('POST', '/posts/impressions/record', { userId, postIds: [postId], kind: 'detail' });
		assert.deepEqual(recorded.body.recorded, [postId]);
	}
	await call('POST', '/posts/impressions/record', { userId: 2, postIds: [postId], kind: 'detail' });
	const metrics = await call('POST', '/posts/metrics/batch', { ids: [postId] });
	assert.equal(metrics.body[0].impression_detail_count, 100);
});

test('直近閲覧は上限 1000 件で古い分が刈られる', async () => {
	const { sqlite, call } = await setup();
	const ids = Array.from({ length: 1001 }, (_, i) => 10000 + i);
	const recorded = await call('POST', '/posts/recent-views/record', { userId: 2, postIds: ids });
	assert.equal(recorded.body.recorded.length, 1001);
	const count = sqlite.prepare('SELECT COUNT(*) AS n FROM user_recent_views WHERE user_id = 2').get().n;
	assert.equal(count, 1000);
	const oldest = sqlite.prepare('SELECT COUNT(*) AS n FROM user_recent_views WHERE user_id = 2 AND post_id = 10000').get().n;
	assert.equal(oldest, 0);
});

test('人気順の返信一覧は posts の関与カウンタで並ぶ', async () => {
	const { sqlite, call } = await setup();
	const parentId = await createPost(call, 1, 'parent');
	const lowId = await createPost(call, 1, 'low');
	const highId = await createPost(call, 1, 'high');
	sqlite.prepare('UPDATE posts SET reply_to = ? WHERE id = ?').run(parentId, lowId);
	sqlite.prepare('UPDATE posts SET reply_to = ? WHERE id = ?').run(parentId, highId);
	sqlite.prepare('UPDATE posts SET impression_view_count = 100, impression_reaction_count = 1 WHERE id = ?').run(lowId);
	sqlite.prepare('UPDATE posts SET impression_view_count = 500, impression_reaction_count = 5 WHERE id = ?').run(highId);
	const listed = await call('GET', `/posts/${parentId}/reply-ids?order=popular`);
	assert.equal(listed.status, 200);
	assert.deepEqual(listed.body.ids, [highId, lowId]);
});

test('D1 batch viewer repost state follows published post rows, not legacy reactions', async () => {
	const { sqlite, call } = await setup();
	sqlite.exec(`INSERT INTO posts(id,user_id,content,repost_to,scheduled_at) VALUES
		(1,1,'root',NULL,NULL),(2,2,'',1,NULL),(3,2,'quote',1,NULL),
		(4,2,'scheduled',1,'2099-01-01'),(5,3,'other',1,NULL),
		(6,1,'other original',NULL,NULL);
		INSERT INTO reposts(post_id,user_id) VALUES(6,2);`);
	async function check(viewer, expected) {
		for (const endpoint of ['/posts/metrics/batch', '/posts/reactions/batch']) {
			const result = await call('POST', endpoint, { ids: [1,6], currentUserId: viewer });
			assert.equal(result.status, 200, JSON.stringify(result.body));
			assert.deepEqual(result.body.map(row => Boolean(row.reposted_by_me)), [expected,false]);
		}
	}
	await check(2,true);
	await check(3,true);
	await check(1,false);
	sqlite.exec('DELETE FROM posts WHERE id=2');
	await check(2,true);
	sqlite.exec('DELETE FROM posts WHERE id=3');
	await check(2,false);
	sqlite.exec('UPDATE posts SET scheduled_at=NULL WHERE id=4');
	await check(2,true);
	sqlite.exec('DELETE FROM posts WHERE id=4');
	await check(2,false);
	await check(3,true);
});
