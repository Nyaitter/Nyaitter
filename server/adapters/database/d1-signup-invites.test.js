'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const D1Adapter = require('./d1/D1Adapter');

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
			reward_badges TEXT DEFAULT '[]', created_at TEXT
		);
		CREATE TABLE retired_user_ids (id INTEGER PRIMARY KEY);
	`);
	sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0073_signup_invites.sql'), 'utf8'));

	const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
	const worker = (await import(workerUrl)).default;
	const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };

	const adapter = new D1Adapter({ workerUrl: 'https://d1-proxy.test', authToken: 'test-token' });
	adapter.fetchImpl = async (url, init) => worker.fetch(new Request(url, init), env);
	return { sqlite, adapter };
}

const hashOf = (char) => char.repeat(64);

test('D1 signup invites enforce permissions, limits, conflicts, and atomic redeem/release', async () => {
	const { sqlite, adapter } = await setup();
	sqlite.prepare(`INSERT INTO users (id, name, admin, verify, created_at) VALUES (1, 'Admin', 1, 0, '2026-01-01T00:00:00Z'), (2, 'Verified', 0, 1, '2026-01-01T00:00:00Z'), (3, 'Regular', 0, 0, '2026-01-01T00:00:00Z')`).run();

	// Forbidden regular user
	await assert.rejects(
		() => adapter.issueSignupInvite({ codeHash: hashOf('a'), issuerUserId: 3, expiresInSeconds: 3600 }),
		(err) => err.code === 'invite_issue_forbidden',
	);

	// Verified user limit=1
	const issued = await adapter.issueSignupInvite({ codeHash: hashOf('b'), issuerUserId: 2, expiresInSeconds: 3600, verifiedLimit: 1 });
	assert.ok(Date.parse(issued.expiresAt) > Date.now());
	await assert.rejects(
		() => adapter.issueSignupInvite({ codeHash: hashOf('c'), issuerUserId: 2, expiresInSeconds: 3600, verifiedLimit: 1 }),
		(err) => err.code === 'invite_issue_limit' && err.retryAfterSeconds >= 1,
	);

	// Duplicate hash conflict
	await assert.rejects(
		() => adapter.issueSignupInvite({ codeHash: hashOf('b'), issuerUserId: 1, expiresInSeconds: 3600 }),
		(err) => err.code === 'invite_code_conflict',
	);

	// Release on failed createUser
	const origCreateUser = adapter.createUser.bind(adapter);
	adapter.createUser = async () => { throw new Error('boom'); };
	await assert.rejects(() => adapter.createUserWithSignupInvite({ name: 'New' }, hashOf('b')), /boom/);
	adapter.createUser = origCreateUser;

	// Redeem succeeds after release, second redeem returns null
	const created = await adapter.createUserWithSignupInvite({ name: 'Newbie' }, hashOf('b'));
	assert.equal(created.name, 'Newbie');
	assert.equal(await adapter.createUserWithSignupInvite({ name: 'Dup' }, hashOf('b')), null);
	assert.equal(await adapter.createUserWithSignupInvite({ name: 'Bad' }, 'short'), null);
});
