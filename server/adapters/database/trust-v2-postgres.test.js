'use strict';

// TrustRank v2 の Postgres 結合テスト（PGlite）。本番既存 DB と同じく users.id が bigint の環境で検証する。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const trustV2 = require('../../utils/trustRankingV2');
const { buildPolicy } = require('../../utils/reputationPolicy');
const { runTrustBackfill, runTrustVerify, formatTable } = require('../../scripts/trustrank-v2-migrate');

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try { ({ PGlite } = require(candidate)); break; } catch (_) { /* try next */ }
}

const policy = buildPolicy({});
const migration = fs.readFileSync(path.join(__dirname, '../../migrations/119_trustrank_v2.sql'), 'utf8');

async function createAdapter() {
  const pg = new PGlite();
  await pg.waitReady;
  await pg.exec(`
    CREATE TABLE users (id BIGINT PRIMARY KEY, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), "freeze" TEXT, block JSONB NOT NULL DEFAULT '[]'::jsonb, settings JSONB NOT NULL DEFAULT '{}'::jsonb);
    CREATE TABLE posts (id BIGINT PRIMARY KEY, user_id BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), lock BOOLEAN NOT NULL DEFAULT FALSE, group_id TEXT, scheduled_at TIMESTAMPTZ, post_options JSONB NOT NULL DEFAULT '{}'::jsonb);
    CREATE TABLE likes (user_id BIGINT NOT NULL, post_id BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(user_id, post_id));
    CREATE TABLE stars (user_id BIGINT NOT NULL, post_id BIGINT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(user_id, post_id));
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
  `);
  await pg.exec(migration);
  const pool = {
    query: (text, params) => pg.query(text, params),
    connect: async () => ({ query: (text, params) => pg.query(text, params), release() {} }),
    end: async () => {},
  };
  const adapter = Object.create(PostgresAdapter.prototype);
  adapter.pool = pool;
  adapter.transactionRetries = 0;
  adapter.retryBaseDelayMs = 1;
  await pg.exec('INSERT INTO users(id, created_at) VALUES (1, \'2026-01-01T00:00:00Z\'), (2, \'2026-01-01T00:00:00Z\');');
  return { pg, adapter };
}

test('Postgres(bigint): replaceTrustScope の roll-forward・状態・ランク・rebuild', { skip: !PGlite }, async (t) => {
  const { pg, adapter } = await createAdapter();
  t.after(() => pg.close());
  await adapter.replaceTrustScope('post-trust:1', { today: '2026-12-01', factors: [
    { userId: 1, axis: 'trust', category: 'post_reactions', points: 10, occurredAt: '2026-12-01T00:00:00Z', occurredDay: '2026-12-01', sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1' },
  ] });
  let state = await adapter.getTrustV2State(1);
  assert.equal(state.axes.trust.value, 10);
  assert.equal(state.axes.trust.asOfDay, '2026-12-01');
  assert.equal(state.rank.trustRank, 'Neutral');

  await adapter.replaceTrustScope('post-trust:1', { today: '2026-12-25', factors: [
    { userId: 1, axis: 'trust', category: 'post_reactions', points: 10, occurredAt: '2026-12-01T00:00:00Z', occurredDay: '2026-12-01', sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1' },
    { userId: 1, axis: 'trust', category: 'note_public', points: 3, occurredAt: '2026-12-25T00:00:00Z', occurredDay: '2026-12-25', sourceType: 'note', sourceId: 5, sourceKey: 'writer' },
  ] });
  state = await adapter.getTrustV2State(1);
  const expected = 10 * Math.exp(-24 / 90) + 3;
  assert.ok(Math.abs(state.axes.trust.value - expected) < 1e-9, `${state.axes.trust.value} vs ${expected}`);
  assert.equal(state.axes.trust.rawSum, 13);
  assert.equal(state.axes.trust.activeCount, 2);
  assert.equal(state.axes.trust.version, 2);

  // 期限は trust のみ occurred_day+540日
  const rows = await pg.query("SELECT category, expires_at::text AS expires_at FROM trust_factors WHERE user_id=1 AND status='active' ORDER BY id");
  assert.equal(rows.rows[0].expires_at, '2028-05-24');

  // 再置換で note_public を外すと寄与が消える
  await adapter.replaceTrustScope('post-trust:1', { today: '2026-12-25', factors: [
    { userId: 1, axis: 'trust', category: 'post_reactions', points: 10, occurredAt: '2026-12-01T00:00:00Z', occurredDay: '2026-12-01', sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1' },
  ] });
  state = await adapter.getTrustV2State(1);
  assert.equal(state.axes.trust.activeCount, 1);
  assert.ok(Math.abs(state.axes.trust.value - 10 * Math.exp(-24 / 90)) < 1e-9);

  // rebuild は現在の状態と一致する（今日時点のスコアで比較）
  const beforeScore = trustV2.stateToday(state.axes.trust, '2026-12-25', 90);
  const rebuilt = await adapter.rebuildTrustV2State(1, { today: '2026-12-25' });
  assert.equal(rebuilt.factors, 1);
  state = await adapter.getTrustV2State(1);
  assert.ok(Math.abs(trustV2.stateToday(state.axes.trust, '2026-12-25', 90) - beforeScore) < 1e-9);

  // manual_ban は Banned、解除で戻る
  await adapter.replaceTrustScope('manual-ban:2', { today: '2026-12-25', factors: [
    { userId: 2, axis: 'risk', category: 'manual_ban', points: 100, occurredAt: '2026-12-25T00:00:00Z', occurredDay: '2026-12-25', visibility: 'coarse', sourceType: 'user', sourceId: 2, sourceKey: 'ban' },
  ] });
  let rank2 = (await adapter.getTrustV2State(2)).rank;
  assert.equal(rank2.trustRank, 'Banned');
  assert.equal(rank2.banned, true);
  assert.equal(rank2.riskLevel, 'severe');
  await adapter.replaceTrustScope('manual-ban:2', { today: '2026-12-25', factors: [] });
  rank2 = (await adapter.getTrustV2State(2)).rank;
  assert.equal(rank2.trustRank, 'Neutral');
  assert.equal(rank2.banned, false);
});

test('Postgres(bigint): キーセットページングと部分索引・アーカイブ', { skip: !PGlite }, async (t) => {
  const { pg, adapter } = await createAdapter();
  t.after(() => pg.close());
  await pg.exec(`INSERT INTO users(id, created_at) VALUES (3, '2026-01-01T00:00:00Z');`);
  // 同一日 30 件 + 別日 5 件
  const sameDay = Array.from({ length: 30 }, (_, i) => ({
    userId: 3, axis: 'trust', category: 'note_vote_correct', points: 1,
    occurredAt: '2026-12-20T00:00:00Z', occurredDay: '2026-12-20', sourceType: 'note', sourceId: 100 + i, sourceKey: `k:${i}`,
  }));
  const otherDays = Array.from({ length: 5 }, (_, i) => ({
    userId: 3, axis: 'trust', category: 'post_reactions', points: 2,
    occurredAt: `2026-12-${String(10 + i).padStart(2, '0')}T00:00:00Z`, occurredDay: `2026-12-${String(10 + i).padStart(2, '0')}`,
    sourceType: 'post', sourceId: 200 + i, sourceKey: `p:${i}`,
  }));
  await adapter.replaceTrustScope('note:300', { today: '2026-12-25', factors: sameDay });
  await adapter.replaceTrustScope('post-trust:300', { today: '2026-12-25', factors: otherDays });

  // 全件を limit=7 のキーセットで辿る: 重複・欠落なし
  const seen = [];
  let cursor = null;
  let pages = 0;
  for (;;) {
    const rows = await adapter.listTrustV2Factors(3, { limit: 7, cursorDay: cursor?.day, cursorId: cursor?.id });
    const hasMore = rows.length > 7;
    const page = rows.slice(0, 7);
    seen.push(...page.map(r => r.id));
    pages += 1;
    if (!hasMore) break;
    const last = page[page.length - 1];
    cursor = { day: last.occurredDay, id: last.id };
  }
  assert.equal(seen.length, 35);
  assert.equal(new Set(seen).size, 35, 'キーセットで重複・欠落がない');
  assert.equal(pages, 5);

  // 軸・カテゴリ絞り込み
  const riskZero = await adapter.listTrustV2Factors(3, { axis: 'risk', limit: 20 });
  assert.equal(riskZero.length, 0);
  const filtered = await adapter.listTrustV2Factors(3, { category: 'post_reactions', limit: 20 });
  assert.equal(filtered.length, 5);

  // EXPLAIN: 軸指定一覧が I2 の部分索引を使う
  const plan = await pg.query(`EXPLAIN SELECT id FROM trust_factors WHERE user_id=3 AND status='active' AND axis='trust' ORDER BY occurred_day DESC, id DESC LIMIT 8`);
  assert.match(plan.rows.map(r => r['QUERY PLAN']).join('\n'), /trust_factors_active_user_axis_day/);

  // アーカイブ: 600 日前の小さな因子は archived になり、寄与が状態から消える
  const oldDay = trustV2.addDays('2026-12-25', -600);
  await adapter.replaceTrustScope('post-trust:400', { today: oldDay, factors: [
    { userId: 3, axis: 'trust', category: 'post_reactions', points: 10, occurredAt: `${oldDay}T00:00:00Z`, occurredDay: oldDay, sourceType: 'post', sourceId: 400, sourceKey: 'p:400' },
  ] });
  const beforeArchive = await adapter.getTrustV2State(3);
  const archived = await adapter.archiveTrustV2Expired({ today: '2026-12-25', limit: 100 });
  assert.equal(archived.archived, 1);
  const afterArchive = await adapter.getTrustV2State(3);
  assert.ok(afterArchive.axes.trust.activeCount < beforeArchive.axes.trust.activeCount);
  const status = await pg.query("SELECT status FROM trust_factors WHERE source_scope='post-trust:400'");
  assert.equal(status.rows[0].status, 'archived');
});

async function seedBackfillFixture(pg) {
  const users = [1, 2, 3, 4, 5, 6, 7, 8, 18, 20, 21, 22, 23, 24, 25, 30, 31, 32, 33];
  for (const id of users) await pg.query("INSERT INTO users(id, created_at) VALUES ($1, '2026-01-01T00:00:00Z') ON CONFLICT (id) DO NOTHING", [id]);
  // posts
  await pg.exec(`
    INSERT INTO posts(id, user_id, created_at, lock) VALUES
      (1, 1, '2026-11-01T10:00:00Z', FALSE), (2, 1, '2026-11-02T10:00:00Z', FALSE),
      (4, 1, '2026-11-04T10:00:00Z', FALSE), (5, 1, '2026-11-05T10:00:00Z', FALSE),
      (6, 1, '2026-11-06T10:00:00Z', TRUE), (7, 1, '2026-11-07T10:00:00Z', FALSE);
    INSERT INTO likes(user_id, post_id) VALUES
      (2,1),(3,1),(4,1), (2,2),(3,2),(4,2), (2,4),(3,4), (2,6), (2,7),(3,7);
    INSERT INTO community_notes(id, post_id, user_id, status, created_at) VALUES
      (1, 1, 1, 'public', '2026-11-01T11:00:00Z'),
      (2, 2, 1, 'public', '2026-11-02T11:00:00Z'),
      (3, 7, 1, 'rejected', '2026-11-07T09:00:00Z'),
      (5, 7, 1, 'public', '2026-11-07T10:30:00Z'),
      (6, 1, 1, 'public', '2026-11-08T10:00:00Z');
    INSERT INTO note_ratings(note_id, user_id, helpful, created_at, weight) VALUES
      (1,2,TRUE,'2026-11-01T12:00:00Z',1),(1,3,TRUE,'2026-11-01T12:00:00Z',1),(1,4,TRUE,'2026-11-01T12:00:00Z',1),
      (1,5,TRUE,'2026-11-01T12:00:00Z',1),(1,6,TRUE,'2026-11-01T12:00:00Z',1),(1,7,TRUE,'2026-11-01T12:00:00Z',1),
      (1,18,TRUE,'2026-11-01T12:00:00Z',1),
      (1,21,TRUE,'2026-11-02T12:00:00Z',1),(1,22,TRUE,'2026-11-02T12:00:00Z',1),(1,23,TRUE,'2026-11-02T12:00:00Z',1),
      (1,24,TRUE,'2026-11-02T12:00:00Z',1),(1,25,TRUE,'2026-11-02T12:00:00Z',1),
      (2,2,TRUE,'2026-11-02T12:00:00Z',1),(2,3,TRUE,'2026-11-02T12:00:00Z',1),(2,4,FALSE,'2026-11-02T12:00:00Z',1),
      (2,5,FALSE,'2026-11-02T12:00:00Z',1),(2,6,FALSE,'2026-11-02T12:00:00Z',1),
      (3,2,FALSE,'2026-11-07T12:00:00Z',1),(3,3,FALSE,'2026-11-07T12:00:00Z',1),(3,4,FALSE,'2026-11-07T12:00:00Z',1),
      (3,5,FALSE,'2026-11-07T12:00:00Z',1),(3,6,FALSE,'2026-11-07T12:00:00Z',1),(3,7,TRUE,'2026-11-07T12:00:00Z',1),(3,8,TRUE,'2026-11-07T12:00:00Z',1);
    INSERT INTO reviewer_outcome_claims(user_id, author_id, day, note_id) VALUES
      (18, 1, '2026-11-01', 1), (18, 1, '2026-11-05', 1);
    INSERT INTO moderation_reports(id, reporter_user_id, target_kind, target_id, target_snapshot, status, resolution, created_at) VALUES
      (1, 20, 'post', '1', '{"subjectUser":{"id":1},"post":{"id":1}}', 'resolved', '{"actionTaken":true}', '2026-11-10T00:00:00Z'),
      (2, 20, 'post', '4', '{"subjectUser":{"id":1},"post":{"id":4}}', 'resolved', '{"actionTaken":false}', '2026-11-11T00:00:00Z'),
      (10, 20, 'user', '100', '{"subjectUser":{"id":100}}', 'resolved', '{"falseReport":true,"actionTaken":false,"evidence":"十分に長い虚偽通報の根拠テキスト"}', '2026-11-21T00:00:00Z'),
      (11, 20, 'user', '101', '{"subjectUser":{"id":101}}', 'resolved', '{"falseReport":true,"actionTaken":false,"evidence":"十分に長い虚偽通報の根拠テキスト"}', '2026-11-22T00:00:00Z'),
      (12, 20, 'user', '102', '{"subjectUser":{"id":102}}', 'resolved', '{"falseReport":true,"actionTaken":false,"evidence":"十分に長い虚偽通報の根拠テキスト"}', '2026-11-23T00:00:00Z');
    INSERT INTO mod_logs(id, created_at, actor_type, actor_id, action, target_type, target_id, result) VALUES
      ('m1', '2026-11-25T08:00:00.000Z', 'admin', '1', 'trust_ban', 'user', '30', 'success'),
      ('m2', '2026-11-26T09:00:00.000Z', 'admin', '1', 'set_trust_rank', 'user', '32', 'success');
  `);
  const events = [
    // post-trust: valid x2, missing, mismatch, no_evidence, restricted
    ['post-trust:1', 'post', 1, 'trust', 5, '2026-11-01', '{}'],
    ['post-trust:2', 'post', 1, 'trust', 5, '2026-11-02', '{}'],
    ['post-trust:3', 'post', 1, 'trust', 5, '2026-11-03', '{}'],
    ['post-trust:4', 'post', 1, 'trust', 5, '2026-11-05', '{}'],
    ['post-trust:5', 'post', 1, 'trust', 5, '2026-11-05', '{}'],
    ['post-trust:6', 'post', 1, 'trust', 5, '2026-11-06', '{}'],
    // post-trust-penalty: valid, no_evidence, missing post
    ['post-trust-penalty:7', 'post-penalty', 1, 'trust', -3, '2026-11-07', '{}'],
    ['post-trust-penalty:5', 'post-penalty', 1, 'trust', -3, '2026-11-05', '{}'],
    ['post-trust-penalty:99', 'post-penalty', 1, 'trust', -3, '2026-11-05', '{}'],
    // note: reviewer candidate, writer public, writer not independent, rejected x2, deleted, mismatch, reviewer missing
    ['note:1', 'writer', 1, 'trust', 3, '2026-11-01', '{"independentWriter":true}'],
    ['note:1', 'reviewer:18', 18, 'trust', 1, '2026-11-01', '{"authorId":1,"noteId":1,"day":"2026-11-01","ratedAt":"2026-11-01T12:00:00.000Z"}'],
    ['note:1', 'reviewer:77', 77, 'trust', 1, '2026-11-01', '{"authorId":1,"noteId":1,"day":"2026-11-01"}'],
    ['note:2', 'writer', 1, 'trust', 2, '2026-11-02', '{"independentWriter":false}'],
    ['note:3', 'writer', 1, 'trust', -2, '2026-11-07', '{}'],
    ['note:3', 'rejected', 1, 'trust', -2, '2026-11-07', '{}'],
    ['note:4', 'writer', 1, 'trust', -2, '2026-10-01', '{}'],
    ['note:6', 'writer', 1, 'trust', 2, '2026-11-09', '{"independentWriter":true}'],
    // reviewer-outcome: valid, no claim, day mismatch
    ['reviewer-outcome:18:1:2026-11-01', 'outcome', 18, 'trust', 1, '2026-11-01', '{"noteId":1,"authorId":1,"day":"2026-11-01"}'],
    ['reviewer-outcome:99:1:2026-11-01', 'outcome', 99, 'trust', 1, '2026-11-01', '{"noteId":1,"authorId":1}'],
    ['reviewer-outcome:18:1:2026-11-05', 'outcome', 18, 'trust', 1, '2026-11-05', '{"noteId":1,"authorId":1}'],
    // moderation targets
    ['moderation-post:1:target', 'target', 1, 'trust', -5, '2026-11-10', '{"reportIds":[1]}'],
    ['moderation-user:2:target', 'target', 2, 'trust', -5, '2026-11-10', '{"reportIds":[999]}'],
    ['moderation-user:3:target', 'target', 3, 'trust', -5, '2026-11-11', '{"reportIds":[2]}'],
    // false-report / penalty / retraction
    ['false-report:1', 'evidence', 20, 'trust', 0, '2026-11-10', '{"retracted":false}'],
    ['false-report-penalty:20', 'repeat', 20, 'trust', -3, '2026-11-23', '{}'],
    ['report-retraction:1', 'audit', 1, 'trust', 0, '2026-11-12', '{}'],
    ['note-retraction:9', 'audit', 1, 'trust', 0, '2026-11-12', '{}'],
    // manual-ban (with modlog / without)
    ['manual-ban:30', 'ban', 30, 'ban', 1, '2026-11-25', '{}'],
    ['manual-ban:31', 'ban', 31, 'ban', 1, '2026-11-25', '{}'],
    // operator adjust (with modlog / without)
    ['operator-trust-rank:32', 'adjust:0', 32, 'trust', 100, '2026-11-26', '{}'],
    ['operator-trust-rank:33', 'adjust:0', 33, 'trust', 100, '2026-11-26', '{}'],
    // unknown
    ['mystery:1', 'x', 1, 'trust', 1, '2026-11-01', '{}'],
  ];
  for (const [scope, key, userId, dimension, amount, day, metadata] of events) {
    await pg.query('INSERT INTO reputation_events(scope,event_key,user_id,dimension,amount,successes,day,cap,metadata) VALUES($1,$2,$3,$4,$5,0,$6,-1,$7)', [scope, key, userId, dimension, amount, day, metadata]);
  }
}

test('Postgres(bigint): バックフィル dry-run の内訳・apply の冪等性・verify', { skip: !PGlite }, async (t) => {
  const { pg, adapter } = await createAdapter();
  t.after(() => pg.close());
  await seedBackfillFixture(pg);

  const dry = await runTrustBackfill(adapter, { mode: 'dry-run', sampleLimit: 5, policy });
  const byPattern = Object.fromEntries(dry.patterns.map(p => [p.pattern, p]));
  assert.equal(byPattern['post-trust:%'].total, 6);
  assert.equal(byPattern['post-trust:%'].migrated, 2);
  assert.equal(byPattern['post-trust:%'].breakdown.excluded_source_missing, 1);
  assert.equal(byPattern['post-trust:%'].breakdown.excluded_day_mismatch, 1);
  assert.equal(byPattern['post-trust:%'].breakdown.excluded_no_evidence, 2);
  assert.equal(byPattern['post-trust-penalty:%'].migrated, 1);
  assert.equal(byPattern['post-trust-penalty:%'].breakdown.excluded_no_evidence, 1);
  assert.equal(byPattern['post-trust-penalty:%'].breakdown.excluded_source_missing, 1);
  assert.equal(byPattern['note:%'].total, 8);
  assert.equal(byPattern['note:%'].migrated, 4);
  assert.equal(byPattern['note:%'].breakdown.excluded_not_independent, 1);
  assert.equal(byPattern['note:%'].breakdown.excluded_source_missing, 1);
  assert.equal(byPattern['note:%'].breakdown.excluded_day_mismatch, 1);
  assert.equal(byPattern['note:%'].breakdown.excluded_no_evidence, 1);
  assert.equal(byPattern['reviewer-outcome:%'].migrated, 1);
  assert.equal(byPattern['reviewer-outcome:%'].breakdown.excluded_no_evidence, 1);
  assert.equal(byPattern['reviewer-outcome:%'].breakdown.excluded_day_mismatch, 1);
  assert.equal(byPattern['moderation-%:target'].migrated, 1);
  assert.equal(byPattern['moderation-%:target'].breakdown.excluded_source_missing, 1);
  assert.equal(byPattern['moderation-%:target'].breakdown.excluded_no_evidence, 1);
  assert.equal(byPattern['false-report:%'].breakdown.excluded_zero_effect, 1);
  assert.equal(byPattern['false-report-penalty:%'].migrated, 1);
  assert.equal(byPattern['report-retraction:%/note-retraction:%'].breakdown.excluded_zero_effect, 2);
  assert.equal(byPattern['manual-ban:%'].migrated, 1);
  assert.equal(byPattern['manual-ban:%'].breakdown.excluded_manual_review, 1);
  assert.equal(byPattern['operator-trust-rank:%'].breakdown.excluded_legacy_operator, 1);
  assert.equal(byPattern['operator-trust-rank:%'].breakdown.excluded_source_missing, 1);
  assert.equal(byPattern['unknown'].breakdown.excluded_unsupported_scope, 1);
  assert.equal(dry.totals.total, 32);
  assert.equal(dry.totals.migrated, 11);
  assert.equal(dry.totals.excluded, 21);
  assert.ok(dry.patterns.every(p => Object.values(p.samples).every(list => list.length <= 5)));
  const table = formatTable(dry);
  assert.match(table, /pattern\s+total\s+migrate\s+excluded/);
  assert.match(table, /post-trust:%\s+6\s+2\s+4/);
  assert.match(table, /note:%\s+8\s+4\s+4/);
  // ドライランは書き込まない
  assert.equal(Number((await pg.query('SELECT COUNT(*) AS total FROM trust_factors')).rows[0].total), 0);
  assert.equal(Number((await pg.query('SELECT COUNT(*) AS total FROM trust_v2_migration_log')).rows[0].total), 0);

  const applied = await runTrustBackfill(adapter, { mode: 'apply', today: trustV2.todayUtc(), policy });
  assert.equal(applied.applied.errors.length, 0, JSON.stringify(applied.applied.errors));
  assert.equal(applied.applied.scopesWritten, 9);
  assert.equal(applied.applied.factorsWritten, 9);
  assert.equal(applied.applied.legacyInserted, 1);
  assert.equal(applied.applied.scopesSkippedExisting, 0);
  const logs = await pg.query('SELECT COUNT(*) AS total, SUM(CASE WHEN total_rows = migrated_rows + excluded_rows THEN 0 ELSE 1 END) AS bad FROM trust_v2_migration_log');
  assert.equal(Number(logs.rows[0].total), applied.patterns.length);
  assert.equal(Number(logs.rows[0].bad), 0);

  // 再実行しても二重に書かない（冪等）
  const again = await runTrustBackfill(adapter, { mode: 'apply', today: trustV2.todayUtc(), policy });
  assert.equal(again.applied.scopesWritten, 0);
  assert.equal(again.applied.scopesSkippedExisting, 9);
  assert.equal(again.applied.legacyInserted, 0);
  assert.equal(Number((await pg.query("SELECT COUNT(*) AS total FROM trust_factors WHERE status='active'")).rows[0].total), 9);

  // 移行結果の状態とランク
  const state1 = await adapter.getTrustV2State(1);
  assert.equal(state1.axes.risk.value, 15);
  const riskAge = Math.max(0, (Date.parse(applied.today) - Date.parse('2026-11-10')) / 86400000);
  assert.ok(Math.abs(state1.rank.riskScore - 15 * Math.exp(-riskAge / 3650)) < 0.01);
  assert.ok(state1.axes.trust.activeCount >= 4);
  const rank30 = (await adapter.getTrustV2State(30)).rank;
  assert.equal(rank30.trustRank, 'Banned');
  assert.equal((await adapter.getTrustV2State(30)).axes.risk.value, 100);
  const rank20 = await adapter.getTrustV2State(20);
  assert.equal(rank20.axes.risk.value, 8);
  const legacy = await pg.query("SELECT kind, status, points FROM trust_factors WHERE source_scope='operator-trust-rank:32'");
  assert.equal(legacy.rows[0].kind, 'baseline');
  assert.equal(legacy.rows[0].status, 'archived');
  const noteRejected = await pg.query("SELECT points FROM trust_factors WHERE source_scope='note:3' AND category='note_rejected'");
  assert.ok(Math.abs(Number(noteRejected.rows[0].points) - -0.5) < 1e-6);
  const notePublic = await pg.query("SELECT points FROM trust_factors WHERE source_scope='note:1' AND category='note_public'");
  assert.equal(Number(notePublic.rows[0].points), 3);
  const vote = await pg.query("SELECT category, points FROM trust_factors WHERE source_scope='reviewer-outcome:18:1:2026-11-01'");
  assert.equal(vote.rows[0].category, 'note_vote_correct');
  assert.ok(Math.abs(Number(vote.rows[0].points) - 1) < 1e-6);

  const verify = await runTrustVerify(adapter, { policy });
  assert.equal(verify.ok, true, JSON.stringify(verify));
  assert.equal(verify.dateMismatch, 0);
  assert.equal(verify.missingPositiveSource, 0);
  assert.equal(verify.logMismatch, false);
  assert.equal(verify.stateMismatches.length, 0);
});
