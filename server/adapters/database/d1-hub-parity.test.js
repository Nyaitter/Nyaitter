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
	sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0051_hub_pocket_sets.sql'), 'utf8'));
	sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0072_hub_emoji_sets_and_themes.sql'), 'utf8'));

	const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
	const worker = (await import(workerUrl)).default;
	const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };

	const adapter = new D1Adapter({ workerUrl: 'https://d1-proxy.test', authToken: 'test-token' });
	adapter.fetchImpl = async (url, init) => worker.fetch(new Request(url, init), env);
	return adapter;
}

test('D1 Hub emoji sets, themes CRUD, and pocket emoji sets parity', async () => {
	const db = await setup();
	const now = Date.now();

	const s1 = await db.createHubEmojiSet({
		id: 'set-1', ownerId: 1, ownerName: 'Alice', name: 'Cats', summary: 'cute cats', likedBy: [2, 3], createdAt: now - 1000,
	});
	await db.createHubEmojiSet({
		id: 'set-2', ownerId: 2, ownerName: 'Bob', name: 'Dogs', summary: 'happy dogs', likedBy: [1], createdAt: now,
	});

	assert.deepEqual(await db.getHubEmojiSet('set-1'), s1);
	assert.equal(await db.getHubEmojiSet('missing'), null);
	assert.deepEqual((await db.getHubEmojiSetsByIds(['set-1', 'set-2', 'missing'])).map((x) => x.id).sort(), ['set-1', 'set-2']);

	const latest = await db.getHubEmojiSets({ sort: 'latest', limit: 1 });
	assert.equal(latest.hasMore, true);
	assert.deepEqual(latest.items.map((x) => x.id), ['set-2']);

	const popular = await db.getHubEmojiSets({ sort: 'popular' });
	assert.deepEqual(popular.items.map((x) => x.id), ['set-1', 'set-2']);

	const liked = await db.getHubEmojiSets({ likedById: 3 });
	assert.deepEqual(liked.items.map((x) => x.id), ['set-1']);

	const searched = await db.getHubEmojiSets({ query: 'HAPPY' });
	assert.deepEqual(searched.items.map((x) => x.id), ['set-2']);

	const updated = await db.updateHubEmojiSet({ ...s1, name: 'Super Cats' });
	assert.equal(updated.name, 'Super Cats');
	assert.equal((await db.getHubEmojiSet('set-1')).name, 'Super Cats');

	// Pocket join
	await db.addHubPocketSets(10, ['set-1', 'set-2']);
	const pocket = await db.getHubPocketEmojiSets(10, { sort: 'popular', query: 'super' });
	assert.deepEqual(pocket.items.map((x) => x.id), ['set-1']);
	assert.equal(pocket.hasMore, false);

	assert.equal(await db.deleteHubEmojiSet('set-2'), true);
	assert.equal(await db.deleteHubEmojiSet('set-2'), false);

	// Themes CRUD
	const t1 = await db.createHubTheme({
		id: 'theme-1', ownerId: 1, ownerName: 'Alice', name: 'Midnight', summary: 'dark theme', likedBy: [2], createdAt: now,
	});
	assert.deepEqual(await db.getHubTheme('theme-1'), t1);
	assert.equal((await db.updateHubTheme({ ...t1, name: 'Deep Midnight' })).name, 'Deep Midnight');
	const themes = await db.getHubThemes({ ownerId: 1 });
	assert.deepEqual(themes.items.map((x) => x.name), ['Deep Midnight']);
	assert.equal(await db.deleteHubTheme('theme-1'), true);
	assert.equal(await db.getHubTheme('theme-1'), null);
});
