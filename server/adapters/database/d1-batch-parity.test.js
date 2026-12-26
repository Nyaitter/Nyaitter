'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const D1Adapter = require('./d1/D1Adapter');
const InMemoryAdapter = require('./InMemoryAdapter');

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
			reward_badges TEXT DEFAULT '[]', created_at TEXT
		);
		CREATE TABLE user_recent_views (
			user_id INTEGER NOT NULL,
			post_id INTEGER NOT NULL,
			viewed_at TEXT NOT NULL,
			PRIMARY KEY (user_id, post_id)
		);
		CREATE TABLE notifications (
			id INTEGER PRIMARY KEY AUTOINCREMENT,
			user_id INTEGER NOT NULL,
			from_user_id INTEGER,
			type TEXT NOT NULL,
			post_id INTEGER,
			target TEXT,
			actors TEXT,
			actor_count INTEGER,
			message TEXT,
			read INTEGER DEFAULT 0,
			clicked INTEGER DEFAULT 0,
			created_at TEXT
		);
		CREATE TABLE user_mutes (
			user_id INTEGER NOT NULL,
			muted_user_id INTEGER NOT NULL,
			PRIMARY KEY (user_id, muted_user_id)
		);
		CREATE TABLE follows (
			follower_id INTEGER NOT NULL,
			following_id INTEGER NOT NULL,
			created_at TEXT,
			PRIMARY KEY (follower_id, following_id)
		);
		CREATE TABLE user_keyword_affinities (
			user_id INTEGER NOT NULL,
			keyword TEXT NOT NULL,
			score REAL DEFAULT 0,
			updated_at TEXT,
			PRIMARY KEY (user_id, keyword)
		);
		CREATE TABLE user_genre_affinities (
			user_id INTEGER NOT NULL,
			genre TEXT NOT NULL,
			score REAL DEFAULT 0,
			updated_at TEXT,
			PRIMARY KEY (user_id, genre)
		);
		CREATE TABLE group_dms (
			id TEXT PRIMARY KEY,
			host_id INTEGER NOT NULL,
			member TEXT DEFAULT '[]',
			unread TEXT DEFAULT '{}',
			post TEXT DEFAULT '[]',
			title TEXT DEFAULT '',
			time TEXT
		);
	`);

	const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
	const worker = (await import(workerUrl)).default;
	const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };

	const adapter = new D1Adapter({ workerUrl: 'https://d1-proxy.test', authToken: 'test-token' });
	adapter.fetchImpl = async (url, init) => worker.fetch(new Request(url, init), env);
	return {
		sqlite,
		adapter,
		restore() {},
	};
}

test('D1 batch user/view/notification parity matches Postgres/InMemory semantics', async (t) => {
	const { sqlite, adapter, restore } = await setup();
	t.after(restore);

	const insertUser = sqlite.prepare(`
		INSERT INTO users (id, name, handle_id, settings, block, created_at)
		VALUES (?, ?, ?, ?, ?, '2026-01-01T00:00:00.000Z')
	`);
	insertUser.run(1, 'Alice', 'Alice_One', JSON.stringify({ lock: true, presence_status: 'online', presence_text: 'hi' }), JSON.stringify([2, 1, 'bad']));
	insertUser.run(2, 'Bob', 'bob_two', JSON.stringify({ imposter: { parent_id: 1, members: [{ user_id: 3 }] } }), JSON.stringify([]));
	insertUser.run(3, 'Charlie', 'charlie_three', JSON.stringify({}), JSON.stringify([]));

	// 1. getUsersByHandleIds (case-insensitive + dedup)
	const byHandles = await adapter.getUsersByHandleIds(['ALICE_ONE', 'alice_one', 'bob_two', 'missing']);
	assert.deepEqual(byHandles.map((u) => u.id).sort((a, b) => a - b), [1, 2]);

	// 2. getUsersPresenceByIds (preserves input order + lightweight projection)
	const presence = await adapter.getUsersPresenceByIds([2, 999, 1]);
	assert.deepEqual(presence, [
		{ id: 2, lock: false, settings: { presence_status: undefined, presence_text: undefined } },
		{ id: 1, lock: true, settings: { presence_status: 'online', presence_text: 'hi' } },
	]);

	// 3. getUsersBlockListsByIds (normalizes block list excluding self + imposter metadata)
	const blocks = await adapter.getUsersBlockListsByIds([1, 2, 999]);
	assert.deepEqual(blocks, [
		{ id: 1, block: [2], imposter_parent_id: null, imposter_member_ids: [] },
		{ id: 2, block: [], imposter_parent_id: 1, imposter_member_ids: [3] },
	]);

	// 4. getViewedPostIds (returns Set<number> from user_recent_views)
	sqlite.prepare(`INSERT INTO user_recent_views (user_id, post_id, viewed_at) VALUES (1, 10, '2026-01-01T00:00:00Z'), (1, 30, '2026-01-01T00:01:00Z')`).run();
	const viewed = await adapter.getViewedPostIds(1, [10, 20, 30, 40]);
	assert.ok(viewed instanceof Set);
	assert.deepEqual([...viewed].sort((a, b) => a - b), [10, 30]);
	assert.deepEqual(await adapter.getViewedPostIds(0, [10]), new Set());

	// 5. getUnreadNotificationCounts (excludes muted senders + zeros for users with no unread)
	sqlite.prepare(`INSERT INTO user_mutes (user_id, muted_user_id) VALUES (1, 3)`).run();
	const insertNotif = sqlite.prepare(`
		INSERT INTO notifications (user_id, from_user_id, type, read, clicked, created_at)
		VALUES (?, ?, 'like', ?, 0, '2026-01-01T00:00:00Z')
	`);
	insertNotif.run(1, 2, 0); // counted
	insertNotif.run(1, 3, 0); // muted -> excluded
	insertNotif.run(1, 2, 1); // already read -> excluded
	insertNotif.run(2, 1, 0); // counted for user 2
	const counts = await adapter.getUnreadNotificationCounts([1, 2, 3]);
	assert.ok(counts instanceof Map);
	assert.equal(counts.get(1), 1);
	assert.equal(counts.get(2), 1);
	assert.equal(counts.get(3), 0);

	// 6. listGroupDmsForUser
	sqlite.prepare(`INSERT INTO group_dms (id, host_id, member) VALUES ('dm-a', 1, '[1,2]'), ('dm-b', 2, '[2,3]')`).run();
	assert.deepEqual(await adapter.listGroupDmsForUser(1), ['dm-a']);
	assert.deepEqual((await adapter.listGroupDmsForUser(2)).sort(), ['dm-a', 'dm-b']);
	assert.deepEqual(await adapter.listGroupDmsForUser(3), ['dm-b']);

	// 7. getForyouRelevanceProfile
	sqlite.prepare(`INSERT INTO follows (follower_id, following_id) VALUES (1, 2), (1, 3)`).run();
	sqlite.prepare(`INSERT INTO user_keyword_affinities (user_id, keyword, score, updated_at) VALUES (1, 'rust', 3.5, '2026-01-01T00:00:00Z'), (1, 'sql', 5.0, '2026-01-01T00:00:00Z')`).run();
	sqlite.prepare(`INSERT INTO user_genre_affinities (user_id, genre, score, updated_at) VALUES (1, 'tech', 2.0, '2026-01-01T00:00:00Z')`).run();
	const profile = await adapter.getForyouRelevanceProfile(1);
	assert.deepEqual(profile.follows.sort((a, b) => a - b), [2, 3]);
	assert.deepEqual(profile.affinities.map((a) => a.keyword), ['sql', 'rust']);
	assert.deepEqual(profile.genreAffinities.map((g) => g.genre), ['tech']);
	assert.deepEqual(profile.blockedAuthors, [2]);
	assert.deepEqual(await adapter.getForyouRelevanceProfile(0), { follows: [], affinities: [], genreAffinities: [], blockedAuthors: [] });
});

test('InMemoryAdapter markNotificationAsReadAndClicked updates atomically without double-counting', async () => {
	const db = new InMemoryAdapter();
	const user = await db.createUser({ name: 'viewer' });
	const n1 = await db.createNotification({ userId: user.id, type: 'admin_notice' });
	await db.createNotification({ userId: user.id, type: 'admin_notice' });

	assert.equal(await db.getUnreadNotificationCount(user.id), 2);
	await db.markNotificationAsReadAndClicked(n1.id);
	await db.markNotificationAsReadAndClicked(n1.id);

	const updated = await db.getNotificationById(n1.id);
	assert.equal(updated.read, true);
	assert.equal(updated.clicked, true);
	assert.equal(await db.getUnreadNotificationCount(user.id), 1);
});
