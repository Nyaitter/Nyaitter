'use strict';
const assert = require('node:assert/strict');
const { test } = require('node:test');
const ConnectionManager = require('./ConnectionManager');
const PostgresAdapter = require('../../adapters/database/postgres/PostgresAdapter');

function fixture({ counts = new Map(), batchError = () => false, beforeRead = async () => {}, keywordError = new Set(), genreError = new Set(), blockError = new Set(), authorLock = false } = {}) {
  const db = new PostgresAdapter({});
  const calls = [];
  const date = new Date('2026-01-01T12:00:00Z');
  const allFollows = (id) => Array.from({ length: counts.get(id) ?? 2 }, (_, offset) => (
    offset === 0 ? 1 : 100000 - offset
  ));
  const block = (id) => id === 3 ? ['1', id, '1'] : id === 5 ? null : [];
  db.getUserById = async (id) => ({ id, settings: { lock: authorLock } });
  db.pool = {
    async query(sql, [id, limit, offset]) {
      const isBatch = sql.includes('FROM unnest($1::integer[])');
      let kind;
      let rows;
      if (isBatch) {
        calls.push(['batch', id]);
        assert.match(sql, /ORDER BY created_at DESC, following_id ASC LIMIT 500/);
        await beforeRead('batch', id);
        if (batchError(id)) throw Error('batch read error');
        rows = id.map((viewerId) => ({ id: viewerId, block: block(viewerId), following_ids: allFollows(viewerId).slice(0, 500) }));
        return { rows: rows.reverse() };
      }
      if (sql.includes('FROM follows')) {
        kind = 'follow';
        rows = allFollows(id).slice(offset, offset + limit).map((following_id) => ({ following_id }));
      } else if (sql.includes('user_keyword_affinities')) {
        kind = 'keyword';
        rows = Array.from({ length: 30 }, (_, i) => ({ keyword: `kw${id}-${i}`, score: i > 1 ? '1.00' : '2.00', updated_at: date }));
      } else if (sql.includes('user_genre_affinities')) {
        kind = 'genre';
        rows = Array.from({ length: 30 }, (_, i) => ({ genre: `g${id}-${i}`, score: '1.00', updated_at: date }));
      } else if (sql.includes('SELECT block FROM users')) {
        kind = 'block';
        rows = [{ block: block(id) }];
      } else assert.fail(`unexpected query: ${sql}`);
      calls.push([kind, id, offset]);
      await beforeRead(kind, id, offset);
      if ((kind === 'keyword' && keywordError.has(id)) || (kind === 'genre' && genreError.has(id))) {
        throw Error('affinity fixture error');
      }
      if (kind === 'block' && blockError.has(id)) throw Error('block fixture error');
      return { rows };
    },
  };
  return { db, calls };
}

test('batched relationships preserve all viewer-specific fields, order and 499/500/501/1000 boundaries', async () => {
  const counts = new Map([[2, 0], [3, 499], [4, 500], [5, 501], [6, 1000]]);
  const ids = [...counts.keys()];
  const before = fixture({ counts });
  const after = fixture({ counts });
  const originalProfiles = await Promise.all(ids.map((id) => before.db.getForyouRelevanceProfile(id)));
  const reads = after.db.getForyouRelevanceProfiles(ids);
  const newProfiles = await Promise.all(ids.map((id) => reads.get(id)));
  assert.deepEqual(newProfiles, originalProfiles);
  assert.deepEqual(newProfiles[1].blockedAuthors, [1]);
  assert.deepEqual(newProfiles.map((row) => row.follows.length), [0, 499, 500, 501, 1000]);
  assert.deepEqual(after.calls.filter(([kind]) => kind === 'follow'), [
    ['follow',4,500], ['follow',5,500], ['follow',6,500],
  ]);
  assert.equal(before.calls.length, ids.length * 4);
  assert.equal(after.calls.length, 1 + ids.length * 2 + 3);
  for (const kind of ['keyword', 'genre']) {
    assert.deepEqual(after.calls.filter(([name]) => name === kind), before.calls.filter(([name]) => name === kind));
  }
});

test('failed relationship batch falls back per viewer while optional/required affinity status stays isolated', async () => {
  const ids = [2, 3, 4, 5];
  const opts = { genreError: new Set([2]), keywordError: new Set([4]) };
  const before = fixture(opts);
  const after = fixture({ ...opts, batchError: () => true });
  const original = await Promise.allSettled(ids.map((id) => before.db.getForyouRelevanceProfile(id)));
  const reads = after.db.getForyouRelevanceProfiles(ids);
  const results = await Promise.allSettled(ids.map((id) => reads.get(id)));
  const project = (rows) => rows.map(({ status, value, reason }) => ({ status, value, error: reason?.message }));
  assert.deepEqual(project(results), project(original));
  assert.equal(results[0].value.genreAffinities.length, 0);
  assert.deepEqual(results[1].value.blockedAuthors, [1]);
  assert.equal(results[2].status, 'rejected');
  assert.equal(results[3].status, 'fulfilled');
  assert.equal(after.calls.length, before.calls.length + 1);
});

async function fanout({ base = false, authorLock = false } = {}) {
  const { db, calls } = fixture({ authorLock });
  if (base) db.getForyouRelevanceProfiles = undefined;
  const manager = new ConnectionManager();
  const sends = [];
  for (const [index, id] of [...Array.from({ length: 100 }, (_, i) => i + 2), 2].entries()) {
    const socket = { readyState: 1, bufferedAmount: 0, send(message) { sends.push([index, message]); }, terminate() {} };
    manager.register(id, socket);
    manager.subscribeTimeline(id, socket, 'foryou');
  }
  assert.equal(await manager.publishPostToForyouStream(1, db, { lock: true }), 0);
  assert.equal(calls.length, 0);
  const deliveries = await Promise.all([
    manager.publishPostToForyouStream(1, db, {}),
    manager.publishPostToForyouStream(1, db, {}),
  ]);
  const cold = calls.length;
  const warmDeliveries = await manager.publishPostToForyouStream(1, db, {});
  return { sends, deliveries, warmDeliveries, cold, warm: calls.length - cold, batches: calls.filter(([name]) => name === 'batch') };
}

test('foryou fanout has identical socket order and payload, coalesces cold misses and skips locked author', async () => {
  const original = await fanout({ base: true });
  const candidate = await fanout();
  assert.deepEqual(candidate.sends, original.sends);
  assert.deepEqual(candidate.deliveries, [100, 100]);
  assert.equal(candidate.warmDeliveries, 100);
  assert.equal(candidate.warm, 0);
  assert.deepEqual(JSON.parse(candidate.sends[0][1]), { type: 'timeline_new', stream: 'foryou', author_id: 1 });
  assert.ok(!candidate.sends.some(([index]) => index === 1)); // viewer 3 blocked the author
  assert.equal(original.cold, 400);
  assert.equal(candidate.cold, 213);
  assert.deepEqual(candidate.batches.map(([, ids]) => ids.length), [...Array(12).fill(8), 4]);
  assert.equal(new Set(candidate.batches.flatMap(([, ids]) => ids)).size, 100);
  const locked = await fanout({ authorLock: true });
  assert.deepEqual(locked.deliveries, [0, 0]);
  assert.equal(locked.cold, 0);
});

function testProcess({ base, sent, ...fixtures }) {
  const { db, calls } = fixture(fixtures);
  if (base) db.getForyouRelevanceProfiles = undefined;
  const manager = new ConnectionManager();
  const connect = (id, name) => {
    const socket = { readyState: 1, bufferedAmount: 0, send(message) { sent.push([name, id, message]); }, terminate() {} };
    manager.register(id, socket);
    manager.subscribeTimeline(id, socket, 'foryou');
    return socket;
  };
  return { manager, calls, connect, publish: () => manager.publishPostToForyouStream(1, db, {}) };
}

test('reconnect joins in-flight read across TTL, and isolated processes refresh only their own viewers', async (t) => {
  let now;
  t.mock.method(Date, 'now', () => now);
  const simulate = async (base) => {
    now = 300000;
    const sentA = [], sentB = [];
    const ids = Array.from({ length: 16 }, (_, i) => i + 2);
    const counts = new Map([[2, 499], [3, 500], [4, 501], [5, 1000]]);
    let unlock;
    const gate = new Promise((resolve) => { unlock = resolve; });
    const beforeRead = async (kind, _id, offset) => {
      if (kind === 'batch' || (kind === 'follow' && offset === 0)) await gate;
    };
    let outage = false;
    const fixtures = { base, counts, beforeRead, batchError: () => outage };
    const a = testProcess({ sent: sentA, ...fixtures });
    const b = testProcess({ sent: sentB, ...fixtures });
    let staleSocket;
    for (const id of ids) {
      const s = a.connect(id, 'a');
      if (id === 2) staleSocket = s;
      b.connect(id, 'b');
    }
    const firstA = a.publish();
    const firstB = b.publish();
    await new Promise((resolve) => setImmediate(resolve));
    const startedA = a.calls.length, startedB = b.calls.length;
    assert.ok(startedA > 0);
    assert.equal(startedA, startedB);

    // ロードが期限をまたいでも、再接続した同一閲覧者には同じ処理を使う。
    now += 60100;
    staleSocket.readyState = 3;
    a.manager.unregister(2, staleSocket);
    a.connect(2, 'a-reconnect');
    const reconnectA = a.publish();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(a.calls.length, startedA);
    assert.equal(b.calls.length, startedB);
    unlock();
    const initialDelivery = await Promise.all([firstA, firstB, reconnectA]);
    const cold = [a.calls.length, b.calls.length];
    assert.equal(a.manager.foryouRelevancePending.size, 0);
    assert.equal(b.manager.foryouRelevancePending.size, 0);

    const readWaves = [];
    for (let i = 0; i < 4; i++) {
      outage = i < 2;
      const before = a.calls.length;
      // Aだけキャッシュ期限後に発行。Bはプロセスをまたぐ読み直しをしない。
      const delivered = await a.publish();
      const waveCalls = a.calls.slice(before);
      const spent = waveCalls.length;
      if (!base && outage) {
        assert.equal(waveCalls.filter(([kind]) => kind === 'batch').length, i === 0 ? 2 : 1);
        for (const kind of ['block', 'keyword', 'genre']) {
          assert.deepEqual(waveCalls.filter(([name]) => name === kind).map(([, id]) => id).sort((x, y) => x - y), ids);
        }
        const pages = waveCalls.filter(([kind]) => kind === 'follow').map(([, id, offset]) => `${id}:${offset}`);
        assert.deepEqual(pages.sort(), ids.map((id) => `${id}:0`).sort());
        assert.equal(new Set(pages).size, pages.length);
      }
      const cached = await a.publish();
      assert.equal(a.calls.length - before, spent);
      assert.equal(b.calls.length, cold[1]);
      readWaves.push([spent, delivered, cached]);
      now += 60100;
    }
    return { initialDelivery, cold, readWaves, sentA, sentB };
  };
  const before = await simulate(true);
  const after = await simulate(false);
  assert.deepEqual(before.initialDelivery, [14, 15, 15]);
  assert.deepEqual(after.initialDelivery, before.initialDelivery);
  assert.deepEqual(after.sentA, before.sentA);
  assert.deepEqual(after.sentB, before.sentB);
  assert.deepEqual(before.cold, [64, 64]);
  assert.deepEqual(after.cold, [37, 37]);
  assert.deepEqual(before.readWaves, [[64,15,15], [64,15,15], [64,15,15], [64,15,15]]);
  assert.deepEqual(after.readWaves, [[66,15,15], [65,15,15], [52,15,15], [37,15,15]]);
});

test('late success never erases a more recent cooldown; recovery is one probe per adapter', async (t) => {
  let now = 120000;
  t.mock.method(Date, 'now', () => now);
  let releaseInitial, releaseLateFailure, releaseProbe;
  const initial = new Promise((resolve) => { releaseInitial = resolve; });
  const lateFailure = new Promise((resolve) => { releaseLateFailure = resolve; });
  const probe = new Promise((resolve) => { releaseProbe = resolve; });
  const { db, calls } = fixture({
    batchError: (ids) => ids[0] === 4 || ids[0] === 16,
    beforeRead: async (kind, ids) => {
      if (kind !== 'batch') return;
      if (ids[0] === 2) await initial;
      else if (ids[0] === 16) await lateFailure;
      else if (ids[0] === 10) await probe;
    },
  });
  const isolated = fixture();
  const profiles = async (adapter, ids) => Promise.all(adapter.getForyouRelevanceProfiles(ids).values());
  const batchStarts = () => calls.filter(([kind]) => kind === 'batch').map(([, ids]) => ids[0]);
  const slow = profiles(db, [2, 3]);
  const late = profiles(db, [16, 17]);
  await profiles(db, [4, 5]);
  assert.deepEqual(batchStarts(), [2, 16, 4]);
  await profiles(db, [6, 7]);
  await profiles(isolated.db, [6, 7]);
  assert.deepEqual(batchStarts(), [2, 16, 4]);
  assert.equal(isolated.calls.filter(([kind]) => kind === 'batch').length, 1);

  now = 179999;
  releaseInitial();
  await slow;
  await profiles(db, [8, 9]);
  assert.deepEqual(batchStarts(), [2, 16, 4]);

  now = 180000;
  const recovering = profiles(db, [10, 11]);
  await profiles(db, [12, 13]);
  assert.deepEqual(batchStarts(), [2, 16, 4, 10]);
  releaseLateFailure();
  await late;
  releaseProbe();
  await recovering;
  await profiles(db, [14, 15]);
  assert.deepEqual(batchStarts(), [2, 16, 4, 10]);

  now = 240000;
  await profiles(db, [14, 15]);
  await profiles(db, [18, 19]);
  assert.deepEqual(batchStarts(), [2, 16, 4, 10, 14, 18]);
});

test('failed batch and failed individual block read never send an unchecked recommendation', async (t) => {
  t.mock.method(console, 'warn', () => {});
  const sent = [];
  const process = testProcess({
    sent, batchError: () => true, blockError: new Set([2]),
  });
  for (const id of [2, 3, 4]) process.connect(id, 'test');
  assert.equal(await process.publish(), 1);
  assert.deepEqual(sent.map(([, id]) => id), [4]);
  assert.deepEqual(process.calls.filter(([kind]) => kind === 'block').map(([, id]) => id), [2, 3, 4]);
  const reads = process.calls.length;
  assert.equal(await process.publish(), 1);
  assert.deepEqual(sent.map(([, id]) => id), [4, 4]);
  assert.equal(process.calls.length, reads);
});
