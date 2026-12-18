'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const RefreshAheadCache = require('./RefreshAheadCache');

function clock(t, now = 1000) {
	t.mock.method(Date, 'now', () => now);
	return (next) => { now = next; };
}

function countPruneVisits(cache) {
	let visits = 0;
	const entries = cache.entries;
	entries[Symbol.iterator] = function* () {
		for (const row of this.entries()) {
			visits++;
			yield row;
		}
	};
	return () => visits;
}

function deferred() {
	let resolve;
	const promise = new Promise((done) => { resolve = done; });
	return { promise, resolve };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

test('does not scan any of 1,000 unexpired entries during cold misses', async (t) => {
	clock(t);
	const cache = new RefreshAheadCache();
	const visits = countPruneVisits(cache);
	let loads = 0;

	for (let key = 0; key < 1000; key++) {
		assert.equal(await cache.get(key, () => ++loads), key + 1);
	}

	assert.equal(loads, 1000);
	assert.equal(cache.entries.size, 1000);
	assert.equal(visits(), 0);
});

test('prunes at the exact stale deadline, preserves pending entries and updates the next deadline', async (t) => {
	const setNow = clock(t);
	const cache = new RefreshAheadCache({ freshMs: 10, staleMs: 50, maxEntries: 4 });
	const visits = countPruneVisits(cache);
	const pending = deferred();
	const getPending = cache.get('pending', () => pending.promise);
	await cache.get('old', () => 'old');
	setNow(1020);
	await cache.get('newer', () => 'newer');
	setNow(1049);
	await cache.get('before', () => 'before');
	assert.equal(visits(), 0);
	assert.equal(cache.entries.has('old'), true);

	setNow(1050);
	await cache.get('due', () => 'due');
	assert.equal(visits(), 4);
	assert.deepEqual([...cache.entries.keys()], ['pending', 'newer', 'before', 'due']);
	assert.equal(cache.get('pending', () => assert.fail('pending load must be reused')), getPending);
	pending.resolve('pending');
	assert.equal(await getPending, 'pending');

	setNow(1069);
	await cache.get('before-next', () => 'before-next');
	assert.equal(visits(), 4);
	assert.equal(cache.entries.has('pending'), false, 'capacity still evicts the FIFO entry');
	assert.equal(cache.entries.has('newer'), true);
	setNow(1070);
	await cache.get('next-due', () => 'next-due');
	assert.equal(visits(), 8);
	assert.deepEqual([...cache.entries.keys()], ['before', 'due', 'before-next', 'next-due']);
});

test('serves stale values while refreshing, then prunes the old entry even during refresh', async (t) => {
	const setNow = clock(t);
	const cache = new RefreshAheadCache({ freshMs: 10, staleMs: 50 });
	const refresh = deferred();
	await cache.get('key', () => 'old');
	setNow(1010);
	assert.equal(await cache.get('key', () => refresh.promise), 'old');
	assert.equal(await cache.get('key', () => assert.fail('refresh must be single-flight')), 'old');
	setNow(1050);
	assert.equal(await cache.get('key', () => 'replacement'), 'replacement');
	refresh.resolve('late result');
	await flush();
	assert.equal(await cache.get('key', () => assert.fail('replacement is fresh')), 'replacement');
});

test('at capacity FIFO eviction still removes an in-flight oldest entry', async (t) => {
	clock(t);
	const cache = new RefreshAheadCache({ maxEntries: 2 });
	const evicted = deferred();
	const first = cache.get('first', () => evicted.promise);
	await cache.get('second', () => 'second');
	await cache.get('second', () => assert.fail('second is fresh'));
	await cache.get('third', () => 'third');
	assert.deepEqual([...cache.entries.keys()], ['second', 'third']);
	assert.equal(await cache.get('first', () => 'replacement'), 'replacement');
	evicted.resolve('late');
	assert.equal(await first, 'late');
	assert.equal(await cache.get('first', () => assert.fail('replacement is fresh')), 'replacement');
	assert.deepEqual([...cache.entries.keys()], ['third', 'first']);
});

test('a successful refresh can lower the expiry hint when the clock moves back', async (t) => {
	const setNow = clock(t);
	const cache = new RefreshAheadCache({ freshMs: 10, staleMs: 50 });
	const refresh = deferred();
	await cache.get('key', () => 'old');
	setNow(1010);
	assert.equal(await cache.get('key', () => refresh.promise), 'old');
	setNow(990);
	refresh.resolve('refreshed');
	await flush();
	assert.equal(cache.entries.get('key').value, 'refreshed');
	setNow(1040);
	await cache.get('miss', () => 'miss');
	assert.equal(cache.entries.has('key'), false);
});

test('clear discards old deadlines and prevents pending results from being stored', async (t) => {
	const setNow = clock(t);
	const cache = new RefreshAheadCache({ freshMs: 10, staleMs: 50 });
	const visits = countPruneVisits(cache);
	const old = deferred();
	await cache.get('settled', () => 'settled');
	const previous = cache.get('key', () => old.promise);
	cache.clear();
	setNow(1040);
	assert.equal(await cache.get('key', () => 'replacement'), 'replacement');
	old.resolve('late');
	assert.equal(await previous, 'late');
	setNow(1050);
	await cache.get('miss', () => 'miss');
	assert.equal(visits(), 0);
	assert.deepEqual([...cache.entries.keys()], ['key', 'miss']);
	assert.equal(cache.entries.get('key').value, 'replacement');
});

test('loader failures and invalidation still allow retrying the same key', async (t) => {
	const setNow = clock(t);
	const cache = new RefreshAheadCache({ freshMs: 10, staleMs: 50 });
	await assert.rejects(cache.get('key', () => { throw Error('cold failure'); }), /cold failure/);
	assert.equal(cache.entries.has('key'), false);
	assert.equal(await cache.get('key', () => 'old'), 'old');
	setNow(1010);
	assert.equal(await cache.get('key', () => { throw Error('refresh failure'); }), 'old');
	await flush();
	setNow(1019);
	assert.equal(await cache.get('key', () => assert.fail('refresh backoff must be respected')), 'old');
	assert.equal(cache.entries.get('key').refreshing, false);
	cache.invalidate('key');
	assert.equal(await cache.get('key', () => 'replacement'), 'replacement');
	setNow(1050);
	await cache.get('miss', () => 'miss');
	assert.equal(cache.entries.get('key').value, 'replacement');
});
