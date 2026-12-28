'use strict';

// TrustRank v2 の読み（getTrustV2State）と期限切れアーカイブの性能最適化回帰テスト。
// - getTrustV2State は1本の SQL で軸・カテゴリ・ランクを返す
// - archiveTrustV2Expired は 200 行単位のバッチ＋一括 UPDATE で同じ結果を出す
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const trustV2 = require('../../utils/trustRankingV2');
const { buildPolicy } = require('../../utils/reputationPolicy');

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try {
    ({ PGlite } = require(candidate));
    break;
  } catch (_) { /* try next */ }
}

const policy = buildPolicy({});
const migration = fs.readFileSync(path.join(__dirname, '../../migrations/119_trustrank_v2.sql'), 'utf8');

async function createAdapter() {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE users (id BIGINT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), "freeze" TEXT, block JSONB NOT NULL DEFAULT '[]'::jsonb);
    CREATE TABLE posts (id BIGINT PRIMARY KEY, user_id BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), lock BOOLEAN NOT NULL DEFAULT FALSE, group_id TEXT, scheduled_at TIMESTAMPTZ);
    CREATE TABLE likes (user_id BIGINT NOT NULL, post_id BIGINT NOT NULL, PRIMARY KEY(user_id, post_id));
    CREATE TABLE stars (user_id BIGINT NOT NULL, post_id BIGINT NOT NULL, PRIMARY KEY(user_id, post_id));
    CREATE TABLE follows (follower_id BIGINT NOT NULL, following_id BIGINT NOT NULL, PRIMARY KEY(follower_id, following_id));
    CREATE TABLE group_memberships (group_id TEXT NOT NULL, user_id BIGINT NOT NULL, status TEXT NOT NULL, PRIMARY KEY(group_id, user_id));
    CREATE TABLE community_notes (id BIGINT PRIMARY KEY, post_id BIGINT NOT NULL, user_id BIGINT NOT NULL, status TEXT NOT NULL DEFAULT 'limited', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), rating_version INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE note_ratings (note_id BIGINT NOT NULL, user_id BIGINT NOT NULL, helpful BOOLEAN NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), weight REAL NOT NULL DEFAULT 1, PRIMARY KEY(note_id, user_id));
    CREATE TABLE note_vote_admissions (note_id BIGINT NOT NULL, user_id BIGINT NOT NULL, revision INTEGER NOT NULL, admitted_at TIMESTAMPTZ NOT NULL, authorized BOOLEAN NOT NULL, weight REAL NOT NULL DEFAULT 1, evidence_ref TEXT, relation_manifest JSONB, legacy BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY(note_id, user_id, revision));
    CREATE TABLE reviewer_outcome_claims (user_id BIGINT NOT NULL, author_id BIGINT NOT NULL, day TEXT NOT NULL, note_id BIGINT NOT NULL, PRIMARY KEY(user_id, author_id, day));
    CREATE TABLE moderation_reports (id BIGINT PRIMARY KEY, reporter_user_id BIGINT NOT NULL, target_kind TEXT NOT NULL, target_id TEXT NOT NULL, target_snapshot JSONB NOT NULL DEFAULT '{}'::jsonb, status TEXT NOT NULL DEFAULT 'pending', resolution JSONB, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
    CREATE TABLE mod_logs (id TEXT PRIMARY KEY, created_at TEXT NOT NULL, actor_type TEXT NOT NULL, actor_id TEXT, action TEXT NOT NULL, target_type TEXT NOT NULL, target_id TEXT NOT NULL, result TEXT NOT NULL);
    CREATE TABLE reputation_scopes (scope TEXT PRIMARY KEY, version BIGINT NOT NULL DEFAULT 0);
    CREATE TABLE reputation_events (scope TEXT NOT NULL, event_key TEXT NOT NULL, user_id BIGINT NOT NULL, dimension TEXT NOT NULL, amount REAL NOT NULL, successes INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL, cap REAL NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(scope, event_key));
    INSERT INTO users (id, created_at) VALUES (1, '2026-01-01T00:00:00Z'), (2, '2026-01-01T00:00:00Z'), (3, '2026-01-01T00:00:00Z');
  `);
  await pg.exec(migration);
  const queries = [];
  const pool = {
    query: (text, params) => {
      queries.push(String(text));
      return pg.query(text, params);
    },
    connect: async () => ({
      query: (text, params) => {
        queries.push(String(text));
        return pg.query(text, params);
      },
      release() {},
    }),
    end: async () => {},
  };
  const adapter = Object.create(PostgresAdapter.prototype);
  adapter.pool = pool;
  adapter.transactionRetries = 0;
  adapter.retryBaseDelayMs = 1;
  return { pg, adapter, queries };
}

async function insertFactor(pg, { userId, axis, category, kind, points, occurredDay, expiresAt = null, scope, key }) {
  await pg.query(
    `INSERT INTO trust_factors (user_id, axis, category, kind, points, occurred_at, occurred_day, expires_at, status, source_type, source_scope, source_key)
     VALUES ($1, $2, $3, $4, $5, $6::timestamptz, $7::date, $8::date, 'active', 'system', $9, $10)`,
    [userId, axis, category, kind, points, `${occurredDay}T00:00:00Z`, occurredDay, expiresAt, scope, key],
  );
}

const approx = (actual, expected, message) => assert.ok(
  Math.abs(Number(actual) - Number(expected)) < 1e-9,
  `${message}: ${actual} vs ${expected}`,
);

test('getTrustV2State は1本の SQL で軸・カテゴリ・ランクを返す', { skip: !PGlite }, async (t) => {
  const { pg, adapter, queries } = await createAdapter();
  t.after(() => pg.close());
  await insertFactor(pg, { userId: 1, axis: 'trust', category: 'post_reactions', kind: 'award', points: 10, occurredDay: '2026-12-20', expiresAt: '2028-06-12', scope: 's1', key: 'k1' });
  await insertFactor(pg, { userId: 1, axis: 'risk', category: 'manual_ban', kind: 'penalty', points: 100, occurredDay: '2026-12-21', expiresAt: null, scope: 's1', key: 'k2' });
  await adapter.rebuildTrustV2State(1, { today: '2026-12-25' });
  queries.length = 0;
  const state = await adapter.getTrustV2State(1);
  assert.equal(queries.length, 1, 'getTrustV2State は1クエリだけ発行する');
  assert.equal(state.axes.trust.activeCount, 1);
  assert.equal(state.axes.risk.activeCount, 1);
  assert.equal(state.rank.trustRank, 'Banned');
  assert.equal(state.rank.banned, true);
  assert.equal(state.categories.length, 2);
  const trustCat = state.categories.find((c) => c.axis === 'trust');
  assert.equal(trustCat.category, 'post_reactions');
  assert.equal(trustCat.activeCount, 1);
  const riskCat = state.categories.find((c) => c.axis === 'risk');
  assert.equal(riskCat.category, 'manual_ban');
  assert.ok(state.version >= 1);
  // 存在しないユーザーでも1クエリで空の状態を返す。
  queries.length = 0;
  const empty = await adapter.getTrustV2State(999);
  assert.equal(queries.length, 1);
  assert.deepEqual(empty, { axes: {}, rank: null, version: 0, categories: [] });
});

test('archiveTrustV2Expired は一括更新で行ごとと同じ状態更新を行い、延長とアーカイブを分ける', { skip: !PGlite }, async (t) => {
  const { pg, adapter } = await createAdapter();
  t.after(() => pg.close());
  const today = '2026-12-25';
  // アーカイブ対象（寄与が 0.05 未満）と延長対象（寄与が残る）を混在させる。
  await insertFactor(pg, { userId: 1, axis: 'trust', category: 'post_reactions', kind: 'award', points: 10, occurredDay: trustV2.addDays(today, -600), expiresAt: trustV2.addDays(today, -10), scope: 's1', key: 'a' });
  await insertFactor(pg, { userId: 1, axis: 'trust', category: 'post_reactions', kind: 'award', points: 4, occurredDay: trustV2.addDays(today, -500), expiresAt: trustV2.addDays(today, -5), scope: 's1', key: 'b' });
  await insertFactor(pg, { userId: 1, axis: 'trust', category: 'note_public', kind: 'award', points: 50, occurredDay: trustV2.addDays(today, -1), expiresAt: trustV2.addDays(today, -1), scope: 's1', key: 'c' });
  await insertFactor(pg, { userId: 1, axis: 'risk', category: 'risk_penalty', kind: 'penalty', points: 0.05, occurredDay: trustV2.addDays(today, -1000), expiresAt: trustV2.addDays(today, -3), scope: 's1', key: 'd' });
  // 期限内（延長もアーカイブもされない）因子。
  await insertFactor(pg, { userId: 1, axis: 'trust', category: 'post_reactions', kind: 'award', points: 5, occurredDay: trustV2.addDays(today, -5), expiresAt: null, scope: 's1', key: 'e' });
  await insertFactor(pg, { userId: 2, axis: 'trust', category: 'post_reactions', kind: 'award', points: 2, occurredDay: trustV2.addDays(today, -400), expiresAt: trustV2.addDays(today, -2), scope: 's2', key: 'f' });
  await insertFactor(pg, { userId: 2, axis: 'trust', category: 'note_public', kind: 'award', points: 20, occurredDay: today, expiresAt: today, scope: 's2', key: 'g' });
  await adapter.rebuildTrustV2State(1, { today });
  await adapter.rebuildTrustV2State(2, { today });

  const before1 = await adapter.getTrustV2State(1);
  const before2 = await adapter.getTrustV2State(2);

  // 旧実装（行ごとに適用）と同じ計算を参照値として用意する。
  const expected1TrustCat = {
    ...before1.categories.find((c) => c.axis === 'trust' && c.category === 'post_reactions'),
  };
  const archived1 = [
    { points: -10, day: trustV2.addDays(today, -600) },
    { points: -4, day: trustV2.addDays(today, -500) },
  ];
  const tauTrust = policy.v2.tauDays.trust;
  const tauRisk = policy.v2.tauDays.risk;
  let refCat1 = before1.categories.find((c) => c.axis === 'trust' && c.category === 'post_reactions');
  let refCat1Next = trustV2.applyDeltas(
    { value: refCat1.value, rawSum: refCat1.rawSum, asOfDay: refCat1.asOfDay, activeCount: refCat1.activeCount },
    archived1, tauTrust, today,
  );
  let refAxis1Trust = before1.axes.trust;
  let refAxis1TrustNext = trustV2.applyDeltas(
    { value: refAxis1Trust.value, rawSum: refAxis1Trust.rawSum, asOfDay: refAxis1Trust.asOfDay, activeCount: refAxis1Trust.activeCount },
    archived1, tauTrust, today,
  );
  const refAxis1Risk = before1.axes.risk;
  const refAxis1RiskNext = trustV2.applyDeltas(
    { value: refAxis1Risk.value, rawSum: refAxis1Risk.rawSum, asOfDay: refAxis1Risk.asOfDay, activeCount: refAxis1Risk.activeCount },
    [{ points: -0.05, day: trustV2.addDays(today, -1000) }], tauRisk, today,
  );
  const refAxis2Trust = before2.axes.trust;
  const refAxis2TrustNext = trustV2.applyDeltas(
    { value: refAxis2Trust.value, rawSum: refAxis2Trust.rawSum, asOfDay: refAxis2Trust.asOfDay, activeCount: refAxis2Trust.activeCount },
    [{ points: -2, day: trustV2.addDays(today, -400) }], tauTrust, today,
  );

  const result = await adapter.archiveTrustV2Expired({ today, limit: 1000, policy });
  assert.deepEqual(result, { archived: 4, extended: 2 });

  const after1 = await adapter.getTrustV2State(1);
  const after2 = await adapter.getTrustV2State(2);
  const afterCat1 = after1.categories.find((c) => c.axis === 'trust' && c.category === 'post_reactions');
  approx(afterCat1.value, refCat1Next.value, 'category value');
  approx(afterCat1.rawSum, refCat1Next.rawSum, 'category rawSum');
  assert.equal(afterCat1.asOfDay, refCat1Next.asOfDay);
  assert.equal(afterCat1.activeCount, before1.categories.find((c) => c.axis === 'trust' && c.category === 'post_reactions').activeCount - 2);
  approx(after1.axes.trust.value, refAxis1TrustNext.value, 'axis trust value');
  approx(after1.axes.trust.rawSum, refAxis1TrustNext.rawSum, 'axis trust rawSum');
  assert.equal(after1.axes.trust.asOfDay, refAxis1TrustNext.asOfDay);
  assert.equal(after1.axes.trust.activeCount, refAxis1Trust.activeCount - 2);
  assert.equal(after1.axes.trust.version, refAxis1Trust.version + 2, '軸 version は因子の件数分進む');
  approx(after1.axes.risk.value, refAxis1RiskNext.value, 'axis risk value');
  assert.equal(after1.axes.risk.activeCount, refAxis1Risk.activeCount - 1);
  assert.equal(after1.axes.risk.version, refAxis1Risk.version + 1);
  // ユーザー1の note_public は延長のみで状態が変わらない。
  const noteCatBefore = before1.categories.find((c) => c.axis === 'trust' && c.category === 'note_public');
  const noteCatAfter = after1.categories.find((c) => c.axis === 'trust' && c.category === 'note_public');
  assert.deepEqual(noteCatAfter, noteCatBefore);
  // ユーザー2も同様。
  approx(after2.axes.trust.value, refAxis2TrustNext.value, 'user2 axis trust value');
  assert.equal(after2.axes.trust.activeCount, refAxis2Trust.activeCount - 1);
  assert.equal(after2.axes.trust.version, refAxis2Trust.version + 1);

  // trust_factors の状態と延長期限。
  const rows = (await pg.query("SELECT source_key, status, expires_at::text AS expires_at FROM trust_factors ORDER BY source_key")).rows;
  const byKey = Object.fromEntries(rows.map((row) => [row.source_key, row]));
  assert.equal(byKey.a.status, 'archived');
  assert.equal(byKey.b.status, 'archived');
  assert.equal(byKey.d.status, 'archived');
  assert.equal(byKey.f.status, 'archived');
  for (const key of ['c', 'g']) {
    assert.equal(byKey[key].status, 'active');
    assert.equal(byKey[key].expires_at, trustV2.addDays(today, 180));
  }
  assert.equal(byKey.e.status, 'active');
  assert.equal(byKey.e.expires_at, null);

  // 再実行してもアーカイブ済みは二重に処理されず、延長済み（期限が先）も対象外。
  const again = await adapter.archiveTrustV2Expired({ today, limit: 1000, policy });
  assert.deepEqual(again, { archived: 0, extended: 0 });
});

test('archiveTrustV2Expired は 200 行単位のバッチに分け、一括 UPDATE で処理する', { skip: !PGlite }, async (t) => {
  const { pg, adapter, queries } = await createAdapter();
  t.after(() => pg.close());
  const today = '2026-12-25';
  const oldDay = '2025-01-01';
  const total = 250;
  for (let i = 0; i < total; i += 1) {
    const day = trustV2.addDays(oldDay, i % 20);
    await insertFactor(pg, {
      userId: 3, axis: 'trust', category: 'post_reactions', kind: 'award', points: 1,
      occurredDay: day, expiresAt: '2025-06-01', scope: 's3', key: `k:${i}`,
    });
  }
  await adapter.rebuildTrustV2State(3, { today: '2026-12-25' });
  const before = await adapter.getTrustV2State(3);
  const days = Array.from({ length: 20 }, (_, i) => trustV2.addDays(oldDay, i));
  const deltas = [];
  for (let i = 0; i < total; i += 1) deltas.push({ points: -1, day: days[i % 20] });
  const expectedAxis = trustV2.applyDeltas(
    { value: before.axes.trust.value, rawSum: before.axes.trust.rawSum, asOfDay: before.axes.trust.asOfDay, activeCount: before.axes.trust.activeCount },
    deltas, policy.v2.tauDays.trust, today,
  );

  queries.length = 0;
  const result = await adapter.archiveTrustV2Expired({ today, limit: 1000, policy });
  assert.deepEqual(result, { archived: total, extended: 0 });
  const begins = queries.filter((sql) => sql.trim() === 'BEGIN').length;
  assert.equal(begins, 2, '250 行は 200 行 × 2 バッチのトランザクションに分かれる');
  assert.ok(queries.length < 30, `行ごとではなく一括更新で済む (${queries.length} クエリ)`);
  assert.ok(!queries.some((sql) => /UPDATE trust_factors SET status='archived', updated_at=NOW\(\) WHERE id=\$1/.test(sql)), '行ごとの個別 UPDATE を行わない');
  assert.equal(queries.filter((sql) => /UPDATE trust_factors SET status='archived', updated_at=NOW\(\) WHERE id = ANY/.test(sql)).length, 2);

  const after = await adapter.getTrustV2State(3);
  approx(after.axes.trust.value, expectedAxis.value, 'axis value');
  approx(after.axes.trust.rawSum, expectedAxis.rawSum, 'axis rawSum');
  assert.equal(after.axes.trust.activeCount, 0);
  assert.equal(after.axes.trust.version, before.axes.trust.version + total);
  const cat = after.categories.find((c) => c.axis === 'trust' && c.category === 'post_reactions');
  approx(cat.value, expectedAxis.value, 'category value');
  assert.equal(cat.activeCount, 0);
  assert.equal((await pg.query("SELECT COUNT(*)::int AS n FROM trust_factors WHERE status='archived'")).rows[0].n, total);
});
