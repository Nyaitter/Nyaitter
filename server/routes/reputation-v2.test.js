'use strict';

// TrustRank v2 の透明ビュー API とシャドー書き込みのテスト。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');
const trustFactors = require('../services/TrustFactorService');
const reputation = require('../services/ReputationService');
const trustV2 = require('../utils/trustRankingV2');
const config = require('../config');

async function setup() {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'trustuser' });
  const other = await db.createUser({ name: 'other' });
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json({ limit: '4mb' }));
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const get = async (path, headers = {}) => {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, { headers: { authorization: `Bearer ${session.token}`, ...headers } });
    const text = await res.text();
    let body = null;
    try { body = JSON.parse(text); } catch (_) { body = text; }
    return { status: res.status, body, headers: res.headers, text };
  };
  return { db, user, other, server, get };
}

const today = () => trustV2.todayUtc();

test('summary: 2軸・カテゴリ内訳・ぼかし・ETag/304・プライバシー', async (t) => {
  const { db, user, server, get } = await setup();
  t.after(() => server.close());
  const now = today();
  const day3 = trustV2.addDays(now, -3);
  const oldDay = trustV2.addDays(now, -500);
  await db.replaceTrustScope('post-trust:1', { today: now, factors: [
    { userId: user.id, axis: 'trust', category: 'post_reactions', points: 10, occurredAt: `${day3}T00:00:00.000Z`, occurredDay: day3, sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1' },
  ] });
  await db.replaceTrustScope('note:2', { today: now, factors: [
    { userId: user.id, axis: 'trust', category: 'note_public', points: 3, occurredAt: `${now}T00:00:00.000Z`, occurredDay: now, sourceType: 'note', sourceId: 2, sourceKey: 'writer', metadata: { postId: 1 } },
  ] });
  await db.replaceTrustScope('moderation-post:1:report:9', { today: now, factors: [
    { userId: user.id, axis: 'risk', category: 'report_approved', points: 15, occurredAt: `${now}T00:00:00.000Z`, occurredDay: now, visibility: 'coarse', sourceType: 'report', sourceId: 9, sourceKey: 'report:9', metadata: { reportId: 9 } },
  ] });
  await db.replaceTrustScope('post-trust:5', { today: now, factors: [
    { userId: user.id, axis: 'trust', category: 'note_vote_correct', points: 1, occurredAt: `${oldDay}T00:00:00.000Z`, occurredDay: oldDay, sourceType: 'note', sourceId: 5, sourceKey: 'old' },
  ] });

  const res = await get('/users/me/reputation/summary');
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers.get('cache-control'), /private/);
  assert.match(res.headers.get('cache-control'), /no-store/);
  assert.equal(res.headers.get('etag'), `W/"v2-${res.body.version}"`);
  assert.equal(res.body.asOfDay, now);
  assert.equal(res.body.trust.rank, 'Neutral');
  assert.equal(res.body.trust.nextRank, 'Credible');
  assert.equal(res.body.trust.nextAt, 200);
  const expectedTrust = trustV2.round1(10 * Math.exp(-3 / 90) + 3);
  assert.equal(res.body.trust.score, expectedTrust);
  assert.equal(res.body.risk.level, 'caution');
  assert.equal(res.body.risk.label, '注意');
  assert.equal(res.body.risk.ceilingRank, 'Credible');
  assert.equal(res.body.risk.score, 15);
  const categories = res.body.categories.map(c => c.category).sort();
  assert.deepEqual(categories, ['note_public', 'post_reactions', 'report_approved']);
  const post = res.body.categories.find(c => c.category === 'post_reactions');
  assert.equal(post.label, '投稿への良い反応');
  assert.equal(post.count, 1);
  assert.equal(post.kind, 'award');
  // 0.05 未満の小さな影響は出さない
  assert.equal(res.body.categories.some(c => c.category === 'note_vote_correct'), false);
  // プライバシー: 内部 ID・metadata・理由を返さない
  assert.equal(res.text.includes(String(user.id) + '"'), false);
  assert.equal(res.text.includes('reportId'), false);
  assert.equal(res.text.includes('metadata'), false);
  assert.equal(res.text.includes('"reason"'), false);

  const cached = await get('/users/me/reputation/summary', { 'if-none-match': res.headers.get('etag') });
  assert.equal(cached.status, 304);
});

test('factors: キーセットページング・軸/カテゴリ絞り込み・coarse のぼかし・入力検証', async (t) => {
  const { db, user, server, get } = await setup();
  t.after(() => server.close());
  const now = today();
  const day = trustV2.addDays(now, -1);
  // 同一日 25 件（ページング境界）
  await db.replaceTrustScope('note:300', { today: now, factors: Array.from({ length: 25 }, (_, i) => ({
    userId: user.id, axis: 'trust', category: 'note_vote_correct', points: 1, occurredAt: `${day}T00:00:00.000Z`, occurredDay: day,
    sourceType: 'note', sourceId: 300 + i, sourceKey: `v:${i}`,
  })) });
  await db.replaceTrustScope('post-trust:1', { today: now, factors: [
    { userId: user.id, axis: 'trust', category: 'post_reactions', points: 10, occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1' },
  ] });
  await db.replaceTrustScope('moderation-post:1:report:9', { today: now, factors: [
    { userId: user.id, axis: 'risk', category: 'report_approved', points: 15, occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, visibility: 'coarse', sourceType: 'report', sourceId: 9, sourceKey: 'report:9', metadata: { reportId: 9, secret: 'x' } },
  ] });
  await db.replaceTrustScope('false-report:12', { today: now, factors: [
    { userId: user.id, axis: 'risk', category: 'false_report', points: 8, occurredAt: `${day}T00:00:00.000Z`, occurredDay: day, visibility: 'coarse', sourceType: 'report', sourceId: 12, sourceKey: 'false_report:12', metadata: { reportId: 12 } },
  ] });

  // 既定 limit 20 で 1 ページ目 → カーソルで残り
  const first = await get('/users/me/reputation/factors');
  assert.equal(first.status, 200, first.text);
  assert.equal(first.body.items.length, 20);
  assert.equal(first.body.hasMore, true);
  assert.ok(first.body.nextCursor);
  const ids = new Set(first.body.items.map(i => i.id));
  const second = await get(`/users/me/reputation/factors?cursor=${first.body.nextCursor}`);
  assert.equal(second.status, 200, second.text);
  assert.equal(second.body.items.length, 8);
  assert.equal(second.body.hasMore, false);
  assert.equal(second.body.nextCursor, null);
  for (const item of second.body.items) assert.equal(ids.has(item.id), false, 'ページ間で重複しない');

  // coarse の項目は source null・説明固定・points 5 刻み・metadata なし
  const coarse = first.body.items.find(i => i.category === 'report_approved');
  assert.equal(coarse.visibility, 'coarse');
  assert.equal(coarse.source, null);
  assert.equal(coarse.points, 15);
  assert.equal(coarse.description, '通報が適切と確認されました。内容は表示されません。');
  assert.equal('metadata' in coarse, false);
  assert.equal(first.text.includes('secret'), false);
  const falseReport = first.body.items.find(i => i.category === 'false_report');
  assert.equal(falseReport.points, 10);
  // detail の post は source と url を返す
  const post = first.body.items.find(i => i.category === 'post_reactions');
  assert.deepEqual(post.source, { type: 'post', id: 1 });
  assert.equal(post.url, '/posts/1');

  // 絞り込み
  const risk = await get('/users/me/reputation/factors?axis=risk');
  assert.equal(risk.body.items.length, 2);
  assert.ok(risk.body.items.every(i => i.axis === 'risk'));
  const cat = await get('/users/me/reputation/factors?category=post_reactions&limit=50');
  assert.equal(cat.body.items.length, 1);
  const limited = await get('/users/me/reputation/factors?limit=5');
  assert.equal(limited.body.items.length, 5);
  assert.equal(limited.body.hasMore, true);

  // 入力検証
  assert.equal((await get('/users/me/reputation/factors?axis=bad')).status, 400);
  assert.equal((await get('/users/me/reputation/factors?limit=0')).status, 400);
  assert.equal((await get('/users/me/reputation/factors?limit=51')).status, 400);
  assert.equal((await get('/users/me/reputation/factors?category=Bad!')).status, 400);
  assert.equal((await get('/users/me/reputation/factors?cursor=***')).status, 400);
  assert.equal((await get('/users/me/reputation/factors?cursor=' + Buffer.from('2026-99-99|1').toString('base64url'))).status, 400);

  // 他人の内訳 API は無い
  const others = await get('/users/2/reputation/factors');
  assert.equal(others.status, 404);
});

test('未認証は 401、/me/status は既存項目を保ったまま reputation を追加する', async (t) => {
  const { db, user, server, get } = await setup();
  t.after(() => server.close());
  const anon = await fetch(`http://127.0.0.1:${server.address().port}/users/me/reputation/summary`);
  assert.equal(anon.status, 401);
  const anonFactors = await fetch(`http://127.0.0.1:${server.address().port}/users/me/reputation/factors`);
  assert.equal(anonFactors.status, 401);

  const now = today();
  await db.replaceTrustScope('post-trust:1', { today: now, factors: [
    { userId: user.id, axis: 'trust', category: 'post_reactions', points: 200, occurredAt: `${now}T00:00:00.000Z`, occurredDay: now, sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1' },
  ] });
  const status = await get('/users/me/status');
  assert.equal(status.status, 200, status.text);
  assert.ok(status.body.trust && status.body.trust.rank);
  assert.ok(Array.isArray(status.body.trust.ranks));
  assert.equal('estimated_age' in status.body, true);
  assert.ok('display_ranks' in status.body);
  assert.ok('display_rank_options' in status.body);
  assert.ok('display_settings' in status.body);
  assert.equal(status.body.reputation.trust.rank, 'Credible');
  assert.equal(status.body.reputation.trust.nextRank, 'Reliable');
  assert.equal(status.body.reputation.trust.nextAt, 500);
  assert.equal(status.body.reputation.trust.decayTauDays, 90);
  assert.equal(status.body.reputation.risk.level, 'notice');
  assert.equal(status.body.reputation.risk.ceilingRank, null);
  assert.equal(status.body.reputation.asOfDay, now);
  assert.equal(typeof status.body.reputation.version, 'number');
});

test('TRUSTRANK_MODE=v2: /me/status と /users/:id のランク・スコアが透明ビューと一致する', async (t) => {
  const { db, user, server, get } = await setup();
  t.after(() => server.close());
  t.after(() => { config.reputation.v2.enabled = false; config.reputation.v2.shadow = true; });
  const now = today();
  config.reputation.v2.enabled = false;
  config.reputation.v2.shadow = true;
  reputation.invalidateEffectivePolicy(db, null);
  await db.replaceTrustScope('post-trust:1', { today: now, factors: [
    { userId: user.id, axis: 'trust', category: 'post_reactions', points: 200, occurredAt: `${now}T00:00:00.000Z`, occurredDay: now, sourceType: 'post', sourceId: 1, sourceKey: 'post_reactions:1' },
    { userId: user.id, axis: 'trust', category: 'note_public', points: 50, occurredAt: `${now}T00:00:00.000Z`, occurredDay: now, sourceType: 'note', sourceId: 1, sourceKey: 'writer' },
  ] });

  // 既定（v1 読み）では従来どおり Neutral。
  const before = await get('/users/me/status');
  assert.equal(before.body.trust.rank, 'Neutral');

  config.reputation.v2.enabled = true;
  config.reputation.v2.shadow = true;
  reputation.invalidateEffectivePolicy(db, null);

  const status = await get('/users/me/status');
  assert.equal(status.status, 200, status.text);
  assert.equal(status.body.trust.rank, 'Credible');
  assert.equal(status.body.display_ranks.trust, 'Credible');
  assert.equal(status.body.reputation.trust.rank, 'Credible');
  assert.equal(status.body.reputation.trust.score, 250);
  const summary = await get('/users/me/reputation/summary');
  assert.equal(summary.body.trust.rank, status.body.trust.rank);
  assert.equal(summary.body.trust.score, status.body.reputation.trust.score);
  const profile = await get(`/users/${user.id}`);
  assert.equal(profile.status, 200, profile.text);
  assert.equal(profile.body.user.display_ranks.trust, 'Credible');

  // v1 に戻すと即座に v1 の読み取りへ戻る。
  config.reputation.v2.enabled = false;
  reputation.invalidateEffectivePolicy(db, null);
  const back = await get('/users/me/status');
  assert.equal(back.body.trust.rank, 'Neutral');
});

test('/me/status の v2 内訳とランクは新鮮な1回のDB読み取りから作る', async (t) => {
  const { db, user, server, get } = await setup();
  t.after(() => server.close());
  const wasEnabled = config.reputation.v2.enabled;
  config.reputation.v2.enabled = true;
  t.after(() => { config.reputation.v2.enabled = wasEnabled; });
  const now = today();
  const scope = 'post-trust:123';
  const factor = {
    userId: user.id, axis: 'trust', category: 'post_reactions', points: 200,
    occurredAt: `${now}T00:00:00.000Z`, occurredDay: now,
    sourceType: 'post', sourceId: 123, sourceKey: 'same',
  };
  await db.replaceTrustScope(scope, { today: now, factors: [factor] });
  assert.equal((await get('/users/me/status')).status, 200);
  const read = db.getTrustV2State.bind(db);
  const requests = [];
  db.getTrustV2State = async (id) => {
    requests.push(Number(id));
    return read(id);
  };
  const first = await get('/users/me/status');
  assert.equal(first.status, 200);
  assert.deepEqual(requests, [user.id]);
  assert.equal(first.body.trust.rank, first.body.reputation.trust.rank);
  assert.equal(first.body.trust.rank, 'Credible');
  requests.length = 0;
  await db.replaceTrustScope(scope, { today: now, factors: [] });
  requests.length = 0;
  // A new request must not reuse the previous display snapshot.
  const second = await get('/users/me/status');
  assert.equal(second.status, 200);
  assert.equal(second.body.trust.rank, second.body.reputation.trust.rank);
  assert.equal(second.body.reputation.trust.score, 0);
  assert.ok(requests.length >= 1);
});

test('シャドー書き込み: 投稿反応・ノート評価・通報・利用制限が v1 を壊さず v2 台帳に載る', async (t) => {
  const db = new InMemoryAdapter();
  t.after(() => { config.reputation.v2.shadow = true; });
  const author = await db.createUser({ name: 'author' });
  const r1 = await db.createUser({ name: 'r1' });
  const r2 = await db.createUser({ name: 'r2' });
  for (const u of [author, r1, r2]) {
    const row = db.users.get(Number(u.id));
    row.created_at = new Date(Date.now() - 100 * 86400000);
  }
  const post = await db.createPost({ userId: author.id, content: 'hello' });
  await db.toggleLike(r1.id, post.id);
  await db.toggleLike(r2.id, post.id);

  // v1 の投稿信頼同期 → 影で v2 post_reactions が書かれる
  await reputation.syncPostTrust(db, post.id, { immediate: true });
  const v1Events = db.reputationEvents.get(`post-trust:${post.id}`);
  assert.ok(v1Events && v1Events.length === 1, 'v1 イベントは従来どおり');
  const v2Scope = db.trustFactors.get(`post-trust:${post.id}`);
  assert.ok(v2Scope && v2Scope.length === 1);
  assert.equal(v2Scope[0].category, 'post_reactions');
  assert.ok(v2Scope[0].points > 0);
  const summaryAfterPost = await trustFactors.getSummary(db, author.id);
  assert.ok(summaryAfterPost.trust.score > 0);

  // 投稿削除相当（空に置換）で v2 も消え、v1 読み取りと独立
  await reputation.cancelPostEvents(db, post.id, []);
  assert.equal((db.trustFactors.get(`post-trust:${post.id}`) || []).filter(f => f.status === 'active').length, 0);

  // ノート却下 → note_rejected が 1 件（r30=0 で -1）
  const note = { id: 77, postId: post.id, userId: author.id, status: 'rejected', createdAt: new Date(Date.now() - 10 * 86400000).toISOString() };
  await trustFactors.shadowNoteEvaluation(db, { note, status: 'rejected', basisRank: 'Neutral', count: 5, ratio: 0.1, weighted: 0.1 });
  let factors = db.trustFactors.get('note:77') || [];
  assert.equal(factors.length, 1);
  assert.equal(factors[0].category, 'note_rejected');
  assert.ok(Math.abs(factors[0].points - -1) < 1e-9);
  // 公開（独立条件を満たす）→ note_public 2+bonus(Neutral=0)
  await trustFactors.shadowNoteEvaluation(db, { note: { ...note, status: 'public' }, status: 'public', basisRank: 'Neutral', count: 6, ratio: 1, weighted: 1 });
  factors = db.trustFactors.get('note:77') || [];
  assert.equal(factors[0].category, 'note_public');
  assert.equal(factors[0].points, 2);
  // 独立条件を満たさない公開は加点しない
  await trustFactors.shadowNoteEvaluation(db, { note: { ...note, status: 'public' }, status: 'public', basisRank: 'Neutral', count: 2, ratio: 1, weighted: 1 });
  assert.equal((db.trustFactors.get('note:77') || []).length, 0);

  // 通報承認 → risk 軸 report_approved（coarse, 15）
  db.moderationReports.set(101, {
    id: 101, reporterUserId: author.id, targetKind: 'post', targetId: String(post.id),
    targetSnapshot: { subjectUser: { id: r1.id }, post: { id: post.id } }, status: 'resolved',
    resolution: { actionTaken: true }, createdAt: new Date().toISOString(),
  });
  await trustFactors.shadowReport(db, 101);
  const reportScope = (db.trustFactors.get(`moderation-post:${post.id}:report:101`) || []);
  assert.equal(reportScope.length, 1);
  assert.equal(reportScope[0].axis, 'risk');
  assert.equal(reportScope[0].category, 'report_approved');
  assert.equal(reportScope[0].points, 15);
  assert.equal(reportScope[0].visibility, 'coarse');
  const victimSummary = await trustFactors.getSummary(db, r1.id);
  assert.equal(victimSummary.risk.level, 'caution');
  assert.equal(victimSummary.risk.ceilingRank, 'Credible');

  // 利用制限 → manual_ban で Banned、解除で Neutral に戻る
  await trustFactors.shadowManualBan(db, r2.id, true, { adminId: 1, reason: 'テスト理由十分な長さ' });
  assert.equal((await trustFactors.getSummary(db, r2.id)).trust.rank, 'Banned');
  await trustFactors.shadowManualBan(db, r2.id, false, { adminId: 1, reason: '解除理由十分な長さ' });
  assert.equal((await trustFactors.getSummary(db, r2.id)).trust.rank, 'Neutral');

  // シャドー無効時は何も書かない
  config.reputation.v2.shadow = false;
  const before = JSON.stringify([...db.trustFactors.entries()]);
  await trustFactors.shadowManualBan(db, author.id, true, { adminId: 1, reason: '無効時は書かないテスト' });
  assert.equal(JSON.stringify([...db.trustFactors.entries()]), before);
});
