'use strict';

// アダプタ側フォローアップ（Area G）の回帰テスト。
// G-1: 通知 claim の解放。通知作成が失敗したら claim が解放され、再評価で通知が届くこと
//      （サービス側 notifyWithClaim が期待する releaseNoteNotification /
//        releaseReputationNotice を実アダプタが持つこと）。
// G-2: listNoteNegativeReasons(noteId, userIds) の第2引数。独立票のユーザーID集合が
//      渡された場合、そのユーザーの否定理由だけを集計し、関係者の後出し否定票の
//      理由を含まないこと。渡されない場合は従来どおり全票を集計すること。

process.env.NOTE_EVALUATION_HMAC_SECRET = "x".repeat(40);

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const D1Adapter = require('./d1/D1Adapter');
const notesService = require('../../services/CommunityNoteService');
const reputation = require('../../services/ReputationService');
const config = require('../../config');

// このファイルは v1 台帳（reputation_events / reputation_daily）の計算を検証する。
// TRUSTRANK_MODE=v2 の環境でも v1 の読み取りで確かめる。
config.reputation.v2.enabled = false;
config.reputation.v2.shadow = true;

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

function seedNegativeReasons(adapter) {
  // 独立票 11,12,13 と、独立集合に入らない関係者 98,99 の否定票。
  const ratings = [
    [11, false], [12, false], [13, false], [98, false], [99, false], [14, true],
  ];
  for (const [userId, helpful] of ratings) {
    adapter.noteRatings.set(`1:${userId}`, { noteId: 1, userId, helpful });
  }
  const reasons = [
    [11, 'unclear'], [12, 'unclear'], [13, 'biased'],
    [99, 'missing_source'], [98, 'missing_source'],
    [14, 'unclear'],
  ];
  for (const [userId, code] of reasons) {
    adapter.noteRatingReasons.set(`1:${userId}:${code}`, { noteId: 1, userId, code });
  }
}

test('G-1/G-2 InMemory: claim/release の往復と否定理由の独立票フィルタ', async () => {
  const adapter = new InMemoryAdapter();
  adapter.noteDistributions.set('1:42', { noteId: 1, userId: 42, tier: 1, notified: false });
  adapter.noteDistributions.set('1:43', { noteId: 1, userId: 43, tier: 0, notified: false });

  assert.equal(await adapter.claimNoteNotification(1, 42), true);
  assert.equal(await adapter.claimNoteNotification(1, 42), false, '二重 claim はできない');
  assert.equal(await adapter.claimNoteNotification(1, 43), false, 'tier 0 は claim 対象外');
  assert.equal(await adapter.releaseNoteNotification(1, 42), true);
  assert.equal(adapter.noteDistributions.get('1:42').notified, false);
  assert.equal(await adapter.releaseNoteNotification(1, 42), false, '未 claim の解放は false');
  assert.equal(await adapter.claimNoteNotification(1, 42), true, '解放後は再 claim できる');

  assert.equal(await adapter.claimReputationNotice('note-rejected:1'), true);
  assert.equal(await adapter.claimReputationNotice('note-rejected:1'), false);
  assert.equal(await adapter.releaseReputationNotice('note-rejected:1'), true);
  assert.equal(await adapter.releaseReputationNotice('note-rejected:1'), false);
  assert.equal(await adapter.claimReputationNotice('note-rejected:1'), true, '解放後は再 claim できる');

  seedNegativeReasons(adapter);
  assert.deepEqual(
    await adapter.listNoteNegativeReasons(1, [11, 12, 13]),
    ['わかりにくい', '偏っている'],
    '独立票以外（関係者 98/99）の理由「ソースがない」を含まない',
  );
  assert.deepEqual(
    await adapter.listNoteNegativeReasons(1),
    ['わかりにくい', 'ソースがない', '偏っている'],
    '第2引数なしでは従来どおり全票を集計する',
  );
  assert.deepEqual(await adapter.listNoteNegativeReasons(1, []), [], '空集合では理由なし');
});

test('G-1/G-2 evaluate: InMemory 実アダプタの claim 解放で却下通知が再試行で届き、理由は独立票のみ', async () => {
  const NOTE_AUTHOR = 100;
  const POST_AUTHOR = 200;
  const mem = new InMemoryAdapter();
  // 却下票を付けた独立ユーザー 41..45 の理由と、投票者ですらない 99 の後出し理由。
  for (const userId of [41, 42, 43, 44, 45]) {
    mem.noteRatings.set(`1:${userId}`, { noteId: 1, userId, helpful: false });
  }
  mem.noteRatings.set('1:99', { noteId: 1, userId: 99, helpful: false });
  const memReasons = [[41, 'unclear'], [42, 'unclear'], [43, 'biased'], [99, 'missing_source']];
  for (const [userId, code] of memReasons) {
    mem.noteRatingReasons.set(`1:${userId}:${code}`, { noteId: 1, userId, code });
  }

  const votes = [41, 42, 43, 44, 45].map((userId, i) => ({
    userId, helpful: false, castAt: `2026-01-0${i + 2}T00:00:00.000Z`,
  }));
  const manifest = {
    basis: 'admission-evidence', complete: true, version: 'v1', evidenceRef: 'note:1:relations:v1',
    coveredUserIds: [...votes.map((v) => v.userId), NOTE_AUTHOR, POST_AUTHOR].sort((a, b) => a - b),
    edges: [],
  };
  const evidence = {
    version: 1,
    ratings: votes.map((v) => ({ userId: v.userId, helpful: v.helpful, weight: 1, revision: 1, castAt: v.castAt })),
    admissions: votes.map((v) => ({
      userId: v.userId, revision: 1, admittedAt: v.castAt, authorized: true, legacy: false,
      weight: 1, evidenceRef: `note:1:vote:${v.userId}:revision:1`, relationManifest: manifest,
    })),
  };
  const state = {
    note: { id: 1, postId: 10, userId: NOTE_AUTHOR, status: 'limited', createdAt: '2026-01-01T00:00:00.000Z' },
    notifications: [],
    failNotificationTimes: 1,
  };
  const db = {
    async getNote(id) { return Number(id) === 1 ? { ...state.note } : null; },
    async getPostById() { return { id: 10, userId: POST_AUTHOR, createdAt: '2026-01-01T00:00:00.000Z' }; },
    async getNoteVoteEvidence() { return evidence; },
    async getNoteConsensusHistories() { return []; },
    async listNoteDistributionsByNote() { return []; },
    async getReputationProfile() { return {}; },
    async setStoredTrustRank() { return true; },
    async getTrustBasisProfile() { return { trust: { score: 0, successes: 0 } }; },
    async replaceReputationEvents(scope, events, evaluation = null) {
      if (evaluation) state.note.status = evaluation.status;
      return true;
    },
    // claim / release / 理由集計は InMemory 実アダプタへ委譲する。
    claimReputationNotice: (key) => mem.claimReputationNotice(key),
    releaseReputationNotice: (key) => mem.releaseReputationNotice(key),
    listNoteNegativeReasons: (noteId, userIds) => mem.listNoteNegativeReasons(noteId, userIds),
    async createNotification(data) {
      if (state.failNotificationTimes > 0) { state.failNotificationTimes -= 1; throw new Error('notification store unavailable'); }
      state.notifications.push(data);
      return { id: state.notifications.length, ...data };
    },
    async upsertNoteDistribution() { return true; },
    async listNotesByPost() { return [{ ...state.note }]; },
    async getReputationEvidence() { return []; },
    async listPositivePostUsers() { return []; },
  };

  const first = await notesService.evaluate(1, db);
  assert.equal(first.status, 'rejected');
  assert.equal(state.notifications.length, 0, '1回目は通知作成が失敗する');
  assert.equal(mem.reputationNoticeClaims.has('note-rejected:1'), false, '失敗で claim が解放される');

  await notesService.evaluate(1, db);
  assert.equal(state.notifications.length, 1, '再評価で通知が届く');
  assert.equal(state.notifications[0].type, 'note_rate');
  assert.ok(state.notifications[0].message.includes('わかりにくい'), '独立票の理由が入る');
  assert.ok(!state.notifications[0].message.includes('ソースがない'), '独立票以外の理由は入らない');
  assert.equal(mem.reputationNoticeClaims.has('note-rejected:1'), true, '成功後は claim が保持される');
});

let PGlite = null;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try { ({ PGlite } = require(candidate)); break; } catch (_) { /* try next */ }
}

test('G-1/G-2 Postgres (PGlite): claim/release と否定理由フィルタ', { skip: PGlite ? false : 'PGlite が見つからないためスキップ' }, async () => {
  const sql = new PGlite();
  try {
    await sql.exec(`
      CREATE TABLE note_distribution(note_id INTEGER NOT NULL, user_id INTEGER NOT NULL, tier INTEGER NOT NULL DEFAULT 1, notified BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY(note_id, user_id));
      CREATE TABLE reputation_notice_claims(notice_key TEXT PRIMARY KEY);
      CREATE TABLE note_reason_tag_defs(code TEXT PRIMARY KEY, side TEXT NOT NULL, label_ja TEXT NOT NULL);
      CREATE TABLE note_ratings(note_id INTEGER NOT NULL, user_id INTEGER NOT NULL, helpful BOOLEAN NOT NULL, PRIMARY KEY(note_id, user_id));
      CREATE TABLE note_rating_reasons(note_id INTEGER NOT NULL, user_id INTEGER NOT NULL, code TEXT NOT NULL, PRIMARY KEY(note_id, user_id, code));
      INSERT INTO note_distribution VALUES(1, 42, 1, FALSE), (1, 43, 0, FALSE);
      INSERT INTO note_reason_tag_defs VALUES
        ('unclear', 'negative', 'わかりにくい'),
        ('biased', 'negative', '偏っている'),
        ('missing_source', 'negative', 'ソースがない');
      INSERT INTO note_ratings VALUES(1, 11, FALSE), (1, 12, FALSE), (1, 13, FALSE), (1, 98, FALSE), (1, 99, FALSE), (1, 14, TRUE);
      INSERT INTO note_rating_reasons VALUES
        (1, 11, 'unclear'), (1, 12, 'unclear'), (1, 13, 'biased'),
        (1, 99, 'missing_source'), (1, 98, 'missing_source'), (1, 14, 'unclear');
    `);
    const adapter = Object.create(PostgresAdapter.prototype);
    adapter.pool = { query: (text, params) => sql.query(text, params) };

    assert.equal(await adapter.claimNoteNotification(1, 42), true);
    assert.equal(await adapter.claimNoteNotification(1, 42), false);
    assert.equal(await adapter.claimNoteNotification(1, 43), false, 'tier 0 は claim 対象外');
    assert.equal(await adapter.releaseNoteNotification(1, 42), true);
    assert.equal(await adapter.releaseNoteNotification(1, 42), false);
    assert.equal(await adapter.claimNoteNotification(1, 42), true, '解放後は再 claim できる');

    assert.equal(await adapter.claimReputationNotice('note-rejected:1'), true);
    assert.equal(await adapter.claimReputationNotice('note-rejected:1'), false);
    assert.equal(await adapter.releaseReputationNotice('note-rejected:1'), true);
    assert.equal(await adapter.releaseReputationNotice('note-rejected:1'), false);
    assert.equal(await adapter.claimReputationNotice('note-rejected:1'), true);

    assert.deepEqual(await adapter.listNoteNegativeReasons(1, [11, 12, 13]), ['わかりにくい', '偏っている']);
    assert.deepEqual(await adapter.listNoteNegativeReasons(1), ['わかりにくい', 'ソースがない', '偏っている']);
    assert.deepEqual(await adapter.listNoteNegativeReasons(1, []), []);
  } finally {
    await sql.close();
  }
});

test('G-1/G-2 D1: アダプタの経路と Worker のハンドラ契約', async () => {
  const adapter = Object.create(D1Adapter.prototype);
  const writes = [];
  const reads = [];
  adapter._write = async (p, body) => { writes.push([p, body]); return true; };
  adapter._read = async (p) => { reads.push(p); return []; };

  assert.equal(await adapter.releaseNoteNotification(1, 42), true);
  assert.deepEqual(writes[0], ['/reputation/release-note-notification', { noteId: 1, userId: 42 }]);
  assert.equal(await adapter.releaseReputationNotice('note-rejected:1'), true);
  assert.deepEqual(writes[1], ['/reputation/release-notice', { key: 'note-rejected:1' }]);

  await adapter.listNoteNegativeReasons(1, [11, 12]);
  assert.equal(reads[0], '/community-notes/1/negative-reasons?userIds=11%2C12');
  await adapter.listNoteNegativeReasons(1);
  assert.equal(reads[1], '/community-notes/1/negative-reasons', '第2引数なしでは従来の URL のまま');

  const source = fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/src/index.js'), 'utf8');
  assert.ok(source.includes("pathname==='/reputation/release-note-notification'"), 'Worker に release-note-notification がある');
  assert.ok(source.includes('UPDATE note_distribution SET notified=0 WHERE note_id=? AND user_id=? AND notified=1'));
  assert.ok(source.includes("pathname==='/reputation/release-notice'"), 'Worker に release-notice がある');
  assert.ok(source.includes('DELETE FROM reputation_notice_claims WHERE notice_key=?'));
  const negativeHandler = source.slice(source.indexOf('/negative-reasons$/.test(pathname)'));
  assert.ok(negativeHandler.slice(0, 1600).includes("url.searchParams.get('userIds')"), 'Worker が userIds を読む');
  assert.ok(negativeHandler.slice(0, 1600).includes('r.user_id IN ('), 'Worker が user_id で絞る');
});

test('G-2 両側タグ: helpful=true の票に付いた negative 理由も否定理由に集計し、positive タグは混ぜない（InMemory）', async () => {
  const adapter = new InMemoryAdapter();
  adapter.noteRatings.set('1:11', { noteId: 1, userId: 11, helpful: true });
  adapter.noteRatings.set('1:12', { noteId: 1, userId: 12, helpful: false });
  adapter.noteRatings.set('1:13', { noteId: 1, userId: 13, helpful: true });
  adapter.noteRatingReasons.set('1:11:unclear', { noteId: 1, userId: 11, code: 'unclear' });
  adapter.noteRatingReasons.set('1:11:clear', { noteId: 1, userId: 11, code: 'clear' });
  adapter.noteRatingReasons.set('1:12:biased', { noteId: 1, userId: 12, code: 'biased' });
  adapter.noteRatingReasons.set('1:13:clear', { noteId: 1, userId: 13, code: 'clear' });
  adapter.noteRatingReasons.set('1:14:outdated', { noteId: 1, userId: 14, code: 'outdated' }); // 票のないユーザー
  assert.deepEqual(
    await adapter.listNoteNegativeReasons(1, [11, 12, 13]),
    ['わかりにくい', '偏っている'],
    'helpful=true の negative タグも集計し、positive タグ（clear）は入れない',
  );
  assert.ok(!(await adapter.listNoteNegativeReasons(1)).includes('わかりやすい'), '第2引数なしでも positive タグは否定理由に混ざらない');
});

test('G-2 両側タグ: D1 Worker は helpful=true の票に付いた negative 理由も返す', async () => {
  const sqlite = new DatabaseSync(':memory:');
  try {
    sqlite.exec(`
      CREATE TABLE note_reason_tag_defs(code TEXT PRIMARY KEY, side TEXT NOT NULL, label_ja TEXT NOT NULL);
      CREATE TABLE note_ratings(note_id INTEGER NOT NULL, user_id INTEGER NOT NULL, helpful INTEGER NOT NULL, PRIMARY KEY(note_id, user_id));
      CREATE TABLE note_rating_reasons(note_id INTEGER NOT NULL, user_id INTEGER NOT NULL, code TEXT NOT NULL, PRIMARY KEY(note_id, user_id, code));
      INSERT INTO note_reason_tag_defs VALUES
        ('unclear', 'negative', 'わかりにくい'),
        ('biased', 'negative', '偏っている'),
        ('clear', 'positive', 'わかりやすい'),
        ('outdated', 'create', '情報が古い');
      INSERT INTO note_ratings VALUES(1, 11, 1), (1, 12, 0), (1, 13, 1);
      INSERT INTO note_rating_reasons VALUES
        (1, 11, 'unclear'), (1, 11, 'clear'),
        (1, 12, 'biased'),
        (1, 13, 'clear'), (1, 13, 'outdated');
    `);
    const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
    const worker = (await import(workerUrl)).default;
    const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
    async function call(requestPath) {
      const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
        method: 'GET', headers: { Authorization: 'Bearer test-token' },
      }), env, {});
      return { status: response.status, body: await response.json() };
    }
    const all = await call('/community-notes/1/negative-reasons');
    assert.equal(all.status, 200);
    assert.deepEqual(all.body, ['わかりにくい', '偏っている'], 'helpful=true の unclear も返し、positive/create は返さない');
    const selected = await call('/community-notes/1/negative-reasons?userIds=11,12');
    assert.equal(selected.status, 200);
    assert.deepEqual(selected.body, ['わかりにくい', '偏っている'], 'userIds で絞った場合も同じ');
  } finally {
    await sqlite.close();
  }
});

test('G-2 両側タグ: Postgres の否定理由 SQL は helpful の向きで絞らず、side=negative だけを集計する', async () => {
  const source = fs.readFileSync(path.join(__dirname, 'reputation.js'), 'utf8');
  const start = source.indexOf('Adapter.prototype.listNoteNegativeReasons = async function(noteId,userIds) {\n    if (Array.isArray(userIds)) {\n      const {rows}=await this.pool.query(');
  assert.ok(start >= 0, 'Postgres の listNoteNegativeReasons がある');
  const end = source.indexOf('Adapter.prototype.getReputationEvidence', start);
  const block = source.slice(start, end);
  assert.ok(!block.includes('NOT v.helpful'), 'helpful=false の票だけに絞らない');
  assert.equal((block.match(/d.side='negative'/g) || []).length, 2, '両クエリとも side=negative で絞る');
  assert.ok(block.includes('JOIN note_ratings v ON v.note_id=r.note_id AND v.user_id=r.user_id'), '票を付けた人の理由だけを集計する');
});

test('統合: reviewer outcome は trust ディメンションで確定し、旧ディメンションは書けない', async () => {
  const adapter = new InMemoryAdapter();
  adapter.users.set(11, { id: 11 });
  adapter.users.set(22, { id: 22 });
  const today = new Date().toISOString().slice(0, 10);
  await adapter.replaceReputationEvents('note:5', [
    { key: 'reviewer:11', userId: 11, dimension: 'trust', amount: 1, successes: 1, day: today, cap: null, metadata: { authorId: 22, ratedAt: `${today}T00:00:00.000Z` } },
  ]);
  const profile = await adapter.getReputationProfile(11);
  assert.equal(profile.trust.score, 1);
  assert.equal(profile.trust.successes, 1);
  assert.equal(profile.writer, undefined);
  assert.equal(profile.reviewer, undefined);
  await assert.rejects(adapter.replaceReputationEvents('note:6', [
    { key: 'writer', userId: 11, dimension: 'writer', amount: 2, successes: 1, day: '2026-01-02', cap: null, metadata: {} },
  ]));
});

test('統合: basis は独立ゲートを満たさない note 由来の正の額を数えない', async () => {
  const adapter = new InMemoryAdapter();
  adapter.users.set(11, { id: 11 });
  const today = new Date().toISOString().slice(0, 10);
  await adapter.replaceReputationEvents('note:7', [
    { key: 'writer', userId: 11, dimension: 'trust', amount: 2, successes: 1, day: today, cap: null, metadata: { independentWriter: false } },
  ]);
  await adapter.replaceReputationEvents('note:8', [
    { key: 'writer', userId: 11, dimension: 'trust', amount: 3, successes: 1, day: today, cap: null, metadata: { independentWriter: true } },
  ]);
  const full = await adapter.getReputationProfile(11);
  assert.equal(full.trust.score, 5);
  const basis = await adapter.getTrustBasisProfile(11);
  assert.equal(basis.trust.score, 3);
  assert.equal(basis.trust.successes, 1);
  const basisExcluded = await adapter.getTrustBasisProfile(11, { excludeScope: 'note:8' });
  assert.equal(basisExcluded.trust.score, 0);
});

// 投稿への反応による TrustScore の上下。反応が少ない環境でも証拠を捨てず、
// 重み付けした証拠量に対して飽和する形で加点することの回帰テスト。
async function trustUser(adapter, { ageDays = 60, trust = 0 } = {}) {
  const user = await adapter.createUser({ name: 'user' });
  adapter.users.get(user.id).created_at = new Date(Date.now() - ageDays * 86400000);
  if (trust) await adapter.replaceReputationEvents(`seed:${user.id}`, [reputation.event('seed', user.id, 'trust', trust)]);
  return user;
}

async function authorTrust(adapter, authorId) {
  const profile = await adapter.getReputationProfile(authorId);
  return Number(profile.trust?.score || 0);
}

test('TrustScore: 反応が1〜2件でも信頼できる反応でスコアが動く', async () => {
  const adapter = new InMemoryAdapter();
  const author = await trustUser(adapter);
  const post = await adapter.createPost({ userId: author.id, content: 'hello' });

  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  assert.equal(await authorTrust(adapter, author.id), 0, '反応ゼロでは変化しない');

  const fan1 = await trustUser(adapter);
  await adapter.toggleLike(fan1.id, post.id);
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  const one = await authorTrust(adapter, author.id);
  assert.ok(Math.abs(one - 2.5) < 1e-9, `証拠量1で 2.5 点（${one}）`);

  const fan2 = await trustUser(adapter);
  await adapter.toggleLike(fan2.id, post.id);
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  const two = await authorTrust(adapter, author.id);
  assert.ok(Math.abs(two - 4) < 1e-9, `証拠量2で 4 点（${two}）`);
  assert.ok(two > one);
});

test('TrustScore: 自分の反応を上限の外に置き、いいねとスターを一人分にまとめる', async () => {
  const adapter = new InMemoryAdapter();
  const author = await trustUser(adapter);
  const post = await adapter.createPost({ userId: author.id, content: 'hello' });
  const users = [author];
  for (let index = 0; index < 12; index++) users.push(await trustUser(adapter));
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('CREATE TABLE likes(user_id INTEGER,post_id INTEGER,created_at TEXT DEFAULT CURRENT_TIMESTAMP); CREATE TABLE stars(user_id INTEGER,post_id INTEGER,created_at TEXT DEFAULT CURRENT_TIMESTAMP)');
  for (const user of users) {
    await adapter.toggleLike(user.id, post.id);
    await adapter.toggleStar(user.id, post.id);
    sqlite.prepare('INSERT INTO likes(user_id,post_id) VALUES(?,?)').run(user.id,post.id);
    sqlite.prepare('INSERT INTO stars(user_id,post_id) VALUES(?,?)').run(user.id,post.id);
  }
  const first = await adapter.listPositivePostUsers(post.id,4,author.id);
  const again = await adapter.listPositivePostUsers(post.id,4,author.id);
  const { positivePostSampleQuery, positivePostSampleOffset } = require('./reputation');
  const sqliteIds = sqlite.prepare(positivePostSampleQuery('sqlite'))
    .all(post.id,author.id,positivePostSampleOffset(post.id),4).map(row => row.user_id);
  assert.deepEqual(again,first);
  assert.deepEqual(sqliteIds,first);
  assert.equal(first.length,4);
  assert.equal(new Set(first).size,first.length);
  assert.ok(!first.includes(author.id));
  const distinctSamples = new Set([first.join(',')]);
  for (let probe = 0; probe < 8; probe++) {
    const otherPost = await adapter.createPost({ userId: author.id, content: 'probe ' + probe });
    for (const user of users) await adapter.toggleLike(user.id, otherPost.id);
    distinctSamples.add((await adapter.listPositivePostUsers(otherPost.id, 4, author.id)).join(','));
  }
  assert.ok(distinctSamples.size > 1);
  assert.ok(Math.abs((await reputation.computePostTrust(adapter,post.id)).positive-8)<1e-9);
});

test('TrustScore: 公開投稿では反応者ごとの閲覧関係を取得し直さずブロックを守る', async () => {
  const adapter = new InMemoryAdapter();
  const author = await trustUser(adapter);
  const eligible = await trustUser(adapter);
  const blocked = await trustUser(adapter);
  adapter.users.get(author.id).block = [String(blocked.id)];
  const post = await adapter.createPost({ userId: author.id, content: 'hello' });
  await adapter.toggleLike(eligible.id,post.id);
  await adapter.toggleLike(blocked.id,post.id);
  let lookups=0;
  const getViewerRelationshipSnapshot=adapter.getViewerRelationshipSnapshot.bind(adapter);
  adapter.getViewerRelationshipSnapshot=(...args)=>{lookups++;return getViewerRelationshipSnapshot(...args);};
  const computed=await reputation.computePostTrust(adapter,post.id);
  assert.equal(computed.positive,2.5);
  assert.equal(lookups,0);
});

test('TrustScore: 若いアカウントの反応は部分的に数える', async () => {
  const adapter = new InMemoryAdapter();
  const author = await trustUser(adapter);
  const post = await adapter.createPost({ userId: author.id, content: 'hello' });
  const young = await trustUser(adapter, { ageDays: 15 });
  await adapter.toggleLike(young.id, post.id);
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  const score = await authorTrust(adapter, author.id);
  assert.ok(Math.abs(score - 10 / 7) < 1e-9, `15日目の反応は重み 0.5、証拠量 0.5 で 10/7 点（${score}）`);
});

test('TrustScore: 軽い反応の多数より重い反応の少数が重い', async () => {
  const adapterLow = new InMemoryAdapter();
  const authorLow = await trustUser(adapterLow);
  const postLow = await adapterLow.createPost({ userId: authorLow.id, content: 'a' });
  for (let i = 0; i < 6; i++) {
    const fan = await trustUser(adapterLow, { ageDays: 7.5 });
    await adapterLow.toggleLike(fan.id, postLow.id);
  }
  await reputation.syncPostTrust(adapterLow, postLow.id, { immediate: true });
  const low = await authorTrust(adapterLow, authorLow.id);
  assert.ok(Math.abs(low - 10 / 3) < 1e-6, `重み 0.25 の6件は証拠量 1.5（${low}）`);

  const adapterHigh = new InMemoryAdapter();
  const authorHigh = await trustUser(adapterHigh);
  const postHigh = await adapterHigh.createPost({ userId: authorHigh.id, content: 'b' });
  for (let i = 0; i < 2; i++) {
    const fan = await trustUser(adapterHigh);
    await adapterHigh.toggleLike(fan.id, postHigh.id);
  }
  await reputation.syncPostTrust(adapterHigh, postHigh.id, { immediate: true });
  const high = await authorTrust(adapterHigh, authorHigh.id);
  assert.ok(Math.abs(high - 4) < 1e-9, `重み 1 の2件は証拠量2（${high}）`);
  assert.ok(high > low, '重い反応の少数が軽い反応の多数を上回る');
});

test('TrustScore: 関係のある反応者はまとめて逓減する', async () => {
  const adapter = new InMemoryAdapter();
  const author = await trustUser(adapter);
  const post = await adapter.createPost({ userId: author.id, content: 'hello' });
  const a = await trustUser(adapter);
  const b = await trustUser(adapter);
  await adapter.toggleFollow(a.id, b.id);
  await adapter.toggleLike(a.id, post.id);
  await adapter.toggleLike(b.id, post.id);
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  const score = await authorTrust(adapter, author.id);
  assert.ok(Math.abs(score - 10 / 3) < 1e-9, `同じかたまりの2件は証拠量 1+1/2（${score}）`);
});

test('TrustScore: 公開ノートの減点は加点と別に付き、モデレーション済みの投稿も加点する', async () => {
  const adapter = new InMemoryAdapter();
  const author = await trustUser(adapter);
  const noteAuthor = await trustUser(adapter);
  const post = await adapter.createPost({ userId: author.id, content: 'hello' });
  const fan = await trustUser(adapter);
  await adapter.toggleLike(fan.id, post.id);
  await adapter.createNote({ postId: post.id, userId: noteAuthor.id, content: 'note', status: 'public' });
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  assert.equal(await authorTrust(adapter, author.id), -0.5, '公開ノートがある投稿は反応の加点 2.5 と減点 -3 が両方付く');
  const penaltyEvents = await adapter.getReputationEvidence(author.id, 'post-trust-penalty:');
  assert.equal(penaltyEvents.length, 1, '減点は post-trust-penalty 側に残る');
  assert.equal(penaltyEvents[0].amount, -3);

  const adapter2 = new InMemoryAdapter();
  const author2 = await trustUser(adapter2);
  const post2 = await adapter2.createPost({ userId: author2.id, content: 'hello' });
  const fan2 = await trustUser(adapter2);
  await adapter2.toggleLike(fan2.id, post2.id);
  await adapter2.replaceReputationEvents(`moderation-post:${post2.id}:seed`, [reputation.event('moderation', author2.id, 'trust', -1)]);
  await reputation.syncPostTrust(adapter2, post2.id, { immediate: true });
  assert.equal(await authorTrust(adapter2, author2.id), 1.5, 'モデレーションの記録 -1 に投稿の加点 2.5 が付く');
});

test('TrustScore: スコアの下限は-100で、下限の反応者も下限の重みで数える', async () => {
  const adapter = new InMemoryAdapter();
  const author = await trustUser(adapter);
  const post = await adapter.createPost({ userId: author.id, content: 'hello' });
  const floored = await trustUser(adapter, { trust: -100 });
  await adapter.replaceReputationEvents(`seed-extra:${floored.id}`, [reputation.event('seed', floored.id, 'trust', -20)]);
  assert.equal(await authorTrust(adapter, floored.id), -100, 'スコアは-100で止まる');
  await adapter.toggleLike(floored.id, post.id);
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  const flooredScore = await authorTrust(adapter, author.id);
  assert.ok(Math.abs(flooredScore - 10 * 0.25 / 3.25) < 1e-9, `下限の反応者は重み 0.25 で証拠量 0.25（${flooredScore}）`);

  const half = await trustUser(adapter, { trust: -25 });
  await adapter.toggleLike(half.id, post.id);
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  const score = await authorTrust(adapter, author.id);
  assert.ok(Math.abs(score - 10 * 0.75 / 3.75) < 1e-9, `-25 の反応者は重み 0.5、下限の反応者は 0.25 で証拠量 0.75（${score}）`);
});

test('TrustScore: 反応が成立しない場合はゼロのまま壊れない', async () => {
  const adapter = new InMemoryAdapter();
  const author = await trustUser(adapter);
  const post = await adapter.createPost({ userId: author.id, content: 'hello' });

  await adapter.toggleLike(author.id, post.id);
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  assert.equal(await authorTrust(adapter, author.id), 0, '自分の反応は数えない');

  const fresh = await adapter.createUser({ name: 'fresh' });
  await adapter.toggleLike(fresh.id, post.id);
  await reputation.syncPostTrust(adapter, post.id, { immediate: true });
  const score = await authorTrust(adapter, author.id);
  assert.ok(Number.isFinite(score) && score >= 0 && score < 0.01, `作りたてのアカウントの反応はほぼゼロ（${score}）`);

  await reputation.syncPostTrust(adapter, 999999, { immediate: true });
  assert.ok(Number.isFinite(await authorTrust(adapter, author.id)), '存在しない投稿でも壊れない');
});

test('TrustScore: 古いイベントは指数減衰で薄まる', async () => {
  const adapter = new InMemoryAdapter();
  const user = await trustUser(adapter);
  const today = new Date();
  const old = new Date(today.getTime() - 180 * 86400000).toISOString().slice(0, 10);
  await adapter.replaceReputationEvents(`seed:${user.id}`, [
    reputation.event('old', user.id, 'trust', 10, 0, old),
    reputation.event('new', user.id, 'trust', 10),
  ]);
  const score = await authorTrust(adapter, user.id);
  assert.ok(Math.abs(score - (10 * Math.exp(-2) + 10)) < 1e-9, `180日前の 10 は ${10 * Math.exp(-2)} まで減衰する（${score}）`);
  const basis = await adapter.getTrustBasisProfile(user.id);
  assert.ok(Math.abs(basis.trust.score - (10 * Math.exp(-2) + 10)) < 1e-9, 'basis 側も同じ減衰');
});

test('TrustScore: Nuisance の保存ランクは -25 で留まり -20 で出る', async () => {
  const adapter = new InMemoryAdapter();
  const { trustRank } = require('../../utils/reputationPolicy');
  const user = await trustUser(adapter);
  await adapter.replaceReputationEvents(`seed:${user.id}`, [reputation.event('seed', user.id, 'trust', -35)]);
  assert.equal(await reputation.refreshStoredRank(adapter, user.id), 'Nuisance');
  assert.equal((await adapter.getReputationProfile(user.id)).trust.rank, 'Nuisance');
  assert.equal(trustRank(await adapter.getReputationProfile(user.id), reputation.policy), 'Nuisance');

  await adapter.replaceReputationEvents(`seed2:${user.id}`, [reputation.event('seed', user.id, 'trust', 10)]);
  assert.equal(await reputation.refreshStoredRank(adapter, user.id), 'Nuisance', '-25 では Nuisance に留まる');
  await adapter.replaceReputationEvents(`seed3:${user.id}`, [reputation.event('seed', user.id, 'trust', 5)]);
  assert.equal(await reputation.refreshStoredRank(adapter, user.id), 'Neutral', '-20 で Neutral に戻る');
  assert.equal((await adapter.getReputationProfile(user.id)).trust.rank, 'Neutral');
});

test('TrustScore: setTrustRank の往復で保存ランクも付いてくる', async () => {
  const adapter = new InMemoryAdapter();
  const { trustRank } = require('../../utils/reputationPolicy');
  const user = await trustUser(adapter);
  await adapter.replaceReputationEvents(`seed:${user.id}`, [reputation.event('seed', user.id, 'trust', -50)]);
  await reputation.refreshStoredRank(adapter, user.id);
  assert.equal(trustRank(await adapter.getReputationProfile(user.id), reputation.policy), 'Nuisance');

  const toNeutral = await reputation.setTrustRank(adapter, user.id, 'Neutral');
  assert.equal(toNeutral.rank, 'Neutral');
  assert.equal((await adapter.getReputationProfile(user.id)).trust.rank, 'Neutral');

  const toNuisance = await reputation.setTrustRank(adapter, user.id, 'Nuisance');
  assert.equal(toNuisance.rank, 'Nuisance');
  assert.equal((await adapter.getReputationProfile(user.id)).trust.rank, 'Nuisance');
  assert.ok(toNuisance.score <= -30, 'Nuisance 帯のスコアに収まる');
});

test('TrustScore D1: 減衰したスコアと保存ランクが Worker 経由で返る', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, settings TEXT DEFAULT '{}', block TEXT DEFAULT '[]');
    CREATE TABLE reputation_events (scope TEXT NOT NULL, event_key TEXT NOT NULL, user_id INTEGER NOT NULL, dimension TEXT NOT NULL, amount REAL NOT NULL, successes INTEGER NOT NULL DEFAULT 0, day TEXT NOT NULL, cap REAL NOT NULL, metadata TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(scope,event_key));
    CREATE TABLE reputation_daily (user_id INTEGER NOT NULL, dimension TEXT NOT NULL, day TEXT NOT NULL, positive REAL NOT NULL DEFAULT 0, negative REAL NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0, cap REAL NOT NULL, uncapped_positive REAL NOT NULL DEFAULT 0, uncapped_successes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,dimension,day));
    CREATE TABLE reputation_profiles (user_id INTEGER NOT NULL, dimension TEXT NOT NULL, score REAL NOT NULL DEFAULT 0, successes INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(user_id,dimension));
    CREATE TABLE reputation_scopes(scope TEXT PRIMARY KEY, version INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE trust_ranks (user_id INTEGER PRIMARY KEY, rank TEXT NOT NULL, updated_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP);
  `);
  const today = new Date().toISOString().slice(0, 10);
  const old = new Date(Date.now() - 180 * 86400000).toISOString().slice(0, 10);
  const future = new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10);
  sqlite.prepare('INSERT INTO users(id) VALUES(?)').run(11);
  const insDaily = sqlite.prepare('INSERT INTO reputation_daily(user_id,dimension,day,positive,negative,successes,cap,uncapped_positive,uncapped_successes) VALUES(?,?,?,?,?,?,?,?,?)');
  insDaily.run(11, 'trust', today, 10, 0, 1, -1, 10, 1);
  insDaily.run(11, 'trust', old, 10, 0, 1, -1, 10, 1);
  insDaily.run(11, 'trust', future, 5, 0, 1, -1, 5, 1);
  sqlite.prepare('INSERT INTO trust_ranks(user_id,rank) VALUES(?,?)').run(11, 'Nuisance');
  const insEvent = sqlite.prepare('INSERT INTO reputation_events(scope,event_key,user_id,dimension,amount,successes,day,cap,metadata) VALUES(?,?,?,?,?,?,?,?,?)');
  insEvent.run('seed:1', 'a', 11, 'trust', 10, 1, today, -1, '{}');
  insEvent.run('seed:2', 'b', 11, 'trust', 10, 1, old, -1, '{}');
  insEvent.run('seed:3', 'c', 11, 'trust', 5, 1, future, -1, '{}');

  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  async function call(method, requestPath, body) {
    const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
      method, headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, {});
    return { status: response.status, body: await response.json() };
  }
  const expected = 15 + 10 * Math.exp(-2);
  const profile = await call('GET', '/reputation/11');
  assert.equal(profile.status, 200);
  assert.ok(Math.abs(profile.body.trust.score - expected) < 1e-6, `減衰後のスコア（${profile.body.trust.score}）`);
  assert.equal(profile.body.trust.rank, 'Nuisance');
  const basis = await call('GET', '/reputation/11?trustBasis=1');
  assert.ok(Math.abs(basis.body.trust.score - expected) < 1e-6, 'basis 側も同じ減衰');
  const saved = await call('POST', '/reputation/stored-rank', { userId: 11, rank: 'Neutral' });
  assert.equal(saved.status, 200);
  assert.equal(saved.body, true);
  const after = await call('GET', '/reputation/11');
  assert.equal(after.body.trust.rank, 'Neutral');
  const bad = await call('POST', '/reputation/stored-rank', { userId: 11, rank: 'bogus' });
  assert.equal(bad.status, 400);
});
