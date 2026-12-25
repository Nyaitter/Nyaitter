'use strict';

// TRUSTRANK_MODE=v2 の読み替え（getReputationProfile / getReputationProfiles / getTrustBasisProfile）のテスト。
// v1 / shadow では従来どおり v1 の値を読み、v2 のときだけ trust_rank_state / trust_axis_state を正とする。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const config = require('../../config');
const trustV2 = require('../../utils/trustRankingV2');
const { trustRank } = require('../../utils/reputationPolicy');
const reputation = require('../../services/ReputationService');
const trustFactors = require('../../services/TrustFactorService');

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try { ({ PGlite } = require(candidate)); break; } catch (_) { /* try next */ }
}

function setMode(enabled) {
  config.reputation.v2.enabled = enabled;
  config.reputation.v2.shadow = true;
}

const today = () => trustV2.todayUtc();

test('v2 読み替え: v2 台帳のスコア・ランク・risk 上限・Banned が読み取りに反映され、v1 に戻せる', async (t) => {
  t.after(() => setMode(false));
  setMode(false);
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'v2reader' });
  const day = today();

  // v1 は 100（Neutral）、v2 は 250（Credible）にして食い違わせる。
  await db.replaceReputationEvents('post-trust:1', [
    { key: 'post', userId: user.id, dimension: 'trust', amount: 100, successes: 0, day, cap: null, metadata: {} },
  ]);
  const addV2 = (scope, factors) => db.replaceTrustScope(scope, { today: day, factors });
  await addV2('post-trust:1', [{
    userId: user.id, axis: 'trust', category: 'post_reactions', points: 200,
    occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1',
  }]);
  await addV2('note:1', [{
    userId: user.id, axis: 'trust', category: 'note_public', points: 50,
    occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, sourceType: 'note', sourceId: 1, sourceKey: 'writer',
  }]);

  // shadow（既定）: v1 の 100 / Neutral のまま。
  let profile = await db.getReputationProfile(user.id);
  assert.equal(profile.v2, undefined);
  assert.equal(trustRank(profile, config.reputation), 'Neutral');
  assert.equal(Math.round(profile.trust.score), 100);

  // v2: v2 台帳の 250 / Credible を返す。
  setMode(true);
  reputation.invalidateEffectivePolicy(db, null);
  profile = await db.getReputationProfile(user.id);
  assert.equal(profile.v2, true);
  assert.equal(profile.trust.score, 250);
  assert.equal(profile.trust.rank, 'Credible');
  assert.equal(trustRank(profile, config.reputation), 'Credible');

  const profiles = await db.getReputationProfiles([user.id, 9999]);
  assert.equal(profiles[user.id].trust.rank, 'Credible');
  assert.equal(profiles[9999]?.v2, undefined);
  const basis = await db.getTrustBasisProfile(user.id);
  assert.equal(basis.trust.rank, 'Credible');

  const status = await reputation.getStatus(db, user.id);
  assert.equal(status.trust.rank, 'Credible');
  const effective = await reputation.effectivePolicy(db, { id: user.id });
  assert.equal(effective.rank, 'Credible');
  const rank = await reputation.getTrustRank(db, user.id);
  assert.deepEqual(rank, { rank: 'Credible', score: 250 });
  const summary = await trustFactors.getSummary(db, user.id);
  assert.equal(summary.trust.rank, status.trust.rank);
  assert.equal(summary.trust.score, profile.trust.score);

  // risk 上限: trust 550（Reliable 帯）でも report_approved 15（caution）で Credible に抑える。
  await addV2('post-trust:2', [{
    userId: user.id, axis: 'trust', category: 'post_reactions', points: 200,
    occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, sourceType: 'post', sourceId: 2, sourceKey: 'post_reactions:2',
  }, {
    userId: user.id, axis: 'trust', category: 'note_vote_correct', points: 100,
    occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, sourceType: 'note', sourceId: 2, sourceKey: 'vote:2',
  }]);
  await addV2('moderation-post:2:report:9', [{
    userId: user.id, axis: 'risk', category: 'report_approved', points: 15,
    occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, visibility: 'coarse', sourceType: 'report', sourceId: 9, sourceKey: 'report:9',
  }]);
  profile = await db.getReputationProfile(user.id);
  assert.equal(profile.trust.score, 550);
  assert.equal(profile.trust.rank, 'Credible');
  assert.equal(profile.risk.level, 'caution');
  assert.equal((await reputation.getStatus(db, user.id)).trust.rank, 'Credible');

  // 手動利用制限は Banned。
  await addV2(`manual-ban:${user.id}`, [{
    userId: user.id, axis: 'risk', category: 'manual_ban', points: 100,
    occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, visibility: 'coarse', sourceType: 'user', sourceId: user.id, sourceKey: 'ban',
  }]);
  profile = await db.getReputationProfile(user.id);
  assert.equal(profile.trust.rank, 'Banned');
  assert.equal(profile.ban.score, 1);
  assert.equal(trustRank(profile, config.reputation), 'Banned');
  await addV2(`manual-ban:${user.id}`, []);

  // v1 に戻すと v1 の値（100 / Neutral）に戻る。v1 テーブルは触られていない。
  setMode(false);
  reputation.invalidateEffectivePolicy(db, null);
  profile = await db.getReputationProfile(user.id);
  assert.equal(profile.v2, undefined);
  assert.equal(Math.round(profile.trust.score), 100);
  assert.equal(trustRank(profile, config.reputation), 'Neutral');
  assert.equal(db.reputationEvents.get(`operator-trust-rank:${user.id}`), undefined);
});

test('v2 読み替え: 運営のランク変更は v2 台帳だけを調整し、v1 テーブルを書き換えない', async (t) => {
  t.after(() => setMode(false));
  setMode(true);
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'opsuser' });
  const day = today();
  await db.replaceTrustScope('post-trust:1', { today: day, factors: [{
    userId: user.id, axis: 'trust', category: 'post_reactions', points: 200,
    occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1',
  }] });

  const first = await reputation.setTrustRank(db, user.id, 'Reliable', 'low');
  assert.equal(first.changed, true);
  assert.equal(first.rank, 'Reliable');
  assert.equal(first.score, 750);
  assert.equal(db.reputationEvents?.get(`operator-trust-rank:${user.id}`), undefined);
  assert.equal((await db.getReputationProfile(user.id)).trust.rank, 'Reliable');

  // 2 回目も目標スコアに正確に合わせる（前回の運営調整を二重に引かない）。
  const second = await reputation.setTrustRank(db, user.id, 'Neutral', 'low');
  assert.equal(second.changed, true);
  assert.equal(second.rank, 'Neutral');
  assert.equal(second.score, 50);
  assert.equal(db.reputationEvents?.get(`operator-trust-rank:${user.id}`), undefined);
});

async function createPgAdapter() {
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
    CREATE TABLE reputation_daily (user_id BIGINT NOT NULL, dimension TEXT NOT NULL, day TEXT NOT NULL, positive REAL NOT NULL DEFAULT 0, negative REAL NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0, cap REAL NOT NULL, uncapped_positive REAL NOT NULL DEFAULT 0, uncapped_successes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id, dimension, day));
    CREATE TABLE trust_ranks (user_id BIGINT PRIMARY KEY, rank TEXT NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
  `);
  await pg.exec(fs.readFileSync(path.join(__dirname, '../../migrations/119_trustrank_v2.sql'), 'utf8'));
  const pool = {
    query: (text, params) => pg.query(text, params),
    connect: async () => ({ query: (text, params) => pg.query(text, params), release() {} }),
    end: async () => {},
  };
  const adapter = Object.create(PostgresAdapter.prototype);
  adapter.pool = pool;
  adapter.transactionRetries = 0;
  adapter.retryBaseDelayMs = 1;
  await pg.exec("INSERT INTO users(id, created_at) VALUES (1, '2026-01-01T00:00:00Z'), (2, '2026-01-01T00:00:00Z');");
  return { pg, adapter };
}

test('Postgres(bigint): v2 読み替えで getReputationProfile(s) / getTrustBasisProfile が v2 台帳を返す', { skip: !PGlite }, async (t) => {
  t.after(() => setMode(false));
  const { pg, adapter } = await createPgAdapter();
  t.after(() => pg.close());
  const day = today();

  await pg.query("INSERT INTO reputation_daily(user_id, dimension, day, positive, negative, successes, cap) VALUES (1, 'trust', $1, 100, 0, 0, -1)", [day]);
  await adapter.replaceTrustScope('post-trust:1', { today: day, factors: [
    { userId: 1, axis: 'trust', category: 'post_reactions', points: 200, occurredAt: `${day}T00:00:00Z`, occurredDay: day, sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1' },
    { userId: 1, axis: 'trust', category: 'note_public', points: 50, occurredAt: `${day}T00:00:00Z`, occurredDay: day, sourceType: 'note', sourceId: 1, sourceKey: 'writer' },
  ] });
  await adapter.replaceTrustScope('moderation-post:1:report:7', { today: day, factors: [
    { userId: 1, axis: 'risk', category: 'report_approved', points: 15, occurredAt: `${day}T00:00:00Z`, occurredDay: day, visibility: 'coarse', sourceType: 'report', sourceId: 7, sourceKey: 'report:7' },
  ] });

  // v1 モード: v1 テーブルの 100 / Neutral。
  setMode(false);
  let profile = await adapter.getReputationProfile(1);
  assert.equal(profile.v2, undefined);
  assert.equal(trustRank(profile, config.reputation), 'Neutral');

  // v2 モード: bigint 配列でも v2 台帳の 250 / Credible（risk 上限前は Credible）を返す。
  setMode(true);
  profile = await adapter.getReputationProfile(1);
  assert.equal(profile.v2, true);
  assert.equal(profile.trust.score, 250);
  assert.equal(profile.trust.rank, 'Credible');
  assert.equal(trustRank(profile, config.reputation), 'Credible');

  const profiles = await adapter.getReputationProfiles([1, 2]);
  assert.equal(profiles[1].trust.rank, 'Credible');
  assert.equal(profiles[2], undefined);
  const basis = await adapter.getTrustBasisProfile(1);
  assert.equal(basis.trust.score, 250);
  const effective = await reputation.effectivePolicy(adapter, { id: 1 });
  assert.equal(effective.rank, 'Credible');
  const status = await reputation.getStatus(adapter, 1);
  assert.equal(status.trust.rank, 'Credible');

  // v1 テーブルは変わっていない。
  const v1 = await pg.query('SELECT COUNT(*)::int AS n FROM reputation_events');
  assert.equal(v1.rows[0].n, 0);

  // v1 に戻すと v1 の読み取りに戻る。
  setMode(false);
  profile = await adapter.getReputationProfile(1);
  assert.equal(profile.v2, undefined);
  assert.equal(trustRank(profile, config.reputation), 'Neutral');
});
