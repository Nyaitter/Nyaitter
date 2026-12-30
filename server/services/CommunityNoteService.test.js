'use strict';

// コミュニティノート評価の回帰テスト（サービス直接駆動）。
// H-D1: reviewer 成否は独立集合・重み付きでのみ決まること。
// D-M2: 通知作成の失敗で claim が消費されず、再試行で通知が届くこと。
// D-M3: 票が0件でも過去の reputation イベントを巻き戻せること。
// H-E2: 作成理由は文字列・{code}・{side, code} の全形式で保存対象になること。

process.env.NOTE_EVALUATION_HMAC_SECRET = process.env.NOTE_EVALUATION_HMAC_SECRET || 'test-secret-key-for-notes-1234567890';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const notesService = require('./CommunityNoteService');
const notesRoute = require('../routes/notes');
const { buildPolicy } = require('../utils/reputationPolicy');
const { containsProtectedStatus, publicSettings } = require('../utils/protectedStatus');

const NOTE_AUTHOR = 100;
const POST_AUTHOR = 200;

function makeDb({ noteStatus = 'limited', votes = [], edges = [], reasons = [], histories = [] } = {}) {
  const state = {
    note: { id: 1, postId: 10, userId: NOTE_AUTHOR, status: noteStatus, createdAt: '2026-01-01T00:00:00.000Z' },
    events: new Map(),
    applied: [],
    notifications: [],
    claims: new Set(),
    failNotificationTimes: 0,
  };
  const manifest = {
    basis: 'admission-evidence', complete: true, version: 'v1', evidenceRef: 'note:1:relations:v1',
    coveredUserIds: [...new Set([...votes.map((v) => v.userId), NOTE_AUTHOR, POST_AUTHOR])].sort((a, b) => a - b),
    edges,
  };
  const evidence = {
    version: 1,
    ratings: votes.map((v) => ({ userId: v.userId, helpful: v.helpful, weight: v.weight ?? 1, revision: 1, castAt: v.castAt })),
    admissions: votes.map((v) => ({
      userId: v.userId, revision: 1, admittedAt: v.castAt, authorized: true, legacy: false,
      weight: v.weight ?? 1, evidenceRef: `note:1:vote:${v.userId}:revision:1`, relationManifest: manifest,
    })),
  };
  const db = {
    async getNote(id) { return Number(id) === 1 ? { ...state.note } : null; },
    async getPostById() { return { id: 10, userId: POST_AUTHOR, createdAt: '2026-01-01T00:00:00.000Z' }; },
    async getNoteVoteEvidence() { return evidence; },
    async getNoteConsensusHistories() { return histories; },
    async listNoteDistributionsByNote() { return []; },
    async getReputationProfile() { return {}; },
    async setStoredTrustRank() { return true; },
    async getTrustBasisProfile() { return { trust: { score: 0, successes: 0 } }; },
    async replaceReputationEvents(scope, events, evaluation = null) {
      if (evaluation && evaluation.version !== evidence.version) return false;
      state.events.set(scope, events);
      if (evaluation) {
        state.note.status = evaluation.status;
        state.applied.push({ scope, events, evaluation });
      }
      return true;
    },
    async listNoteNegativeReasons() { return reasons; },
    async claimReputationNotice(key) { if (state.claims.has(key)) return false; state.claims.add(key); return true; },
    async releaseReputationNotice(key) { state.claims.delete(key); return true; },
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
  return { db, state };
}

function reviewerEvents(state) {
  return (state.events.get('note:1') || []).filter((e) => String(e.key).startsWith('reviewer:'));
}

test('H-D1: 関係者クラスタの後出し票だけでは reviewer イベントは決まらない', async () => {
  const cluster = [11, 12, 13, 14, 15];
  const edges = [];
  for (const a of cluster) for (const b of cluster) if (a < b) edges.push([a, b]);
  const votes = [
    { userId: 1, helpful: true, castAt: '2026-01-02T00:00:00.000Z' },
    ...cluster.map((userId) => ({ userId, helpful: true, castAt: '2026-01-03T00:00:00.000Z' })),
  ];
  const { db, state } = makeDb({ votes, edges });
  await notesService.evaluate(1, db);
  assert.equal(reviewerEvents(state).length, 0);
});

test('H-D1: 独立した後続票が揃えば reviewer イベントは従来どおり決まる', async () => {
  const votes = [
    { userId: 1, helpful: true, castAt: '2026-01-02T00:00:00.000Z' },
    ...[21, 22, 23, 24, 25].map((userId) => ({ userId, helpful: true, castAt: '2026-01-03T00:00:00.000Z' })),
  ];
  const { db, state } = makeDb({ votes });
  await notesService.evaluate(1, db);
  const own = reviewerEvents(state).filter((e) => e.key === 'reviewer:1');
  assert.equal(own.length, 1);
  assert.equal(own[0].amount, 1);
  assert.equal(own[0].successes, 1);
});

test('H-D1: 後続一致は件数ではなく重み付き比率で判定する', async () => {
  // 件数比率は 5/7 ≈ 0.714 で laterRatio(0.7) を超えるが、重み付きでは 5/7.6 ≈ 0.658 で中間帯に入る。
  const votes = [
    { userId: 1, helpful: true, castAt: '2026-01-02T00:00:00.000Z' },
    ...[31, 32, 33, 34, 35].map((userId) => ({ userId, helpful: true, weight: 1, castAt: '2026-01-03T00:00:00.000Z' })),
    ...[36, 37].map((userId) => ({ userId, helpful: false, weight: 1.3, castAt: '2026-01-03T00:00:00.000Z' })),
  ];
  const { db, state } = makeDb({ votes });
  await notesService.evaluate(1, db);
  assert.equal(reviewerEvents(state).filter((e) => e.key === 'reviewer:1').length, 0);
});

test('D-M3: 票が0件でも evaluate が止まらず、イベントを空に巻き戻せる', async () => {
  const { db, state } = makeDb({ noteStatus: 'public', votes: [] });
  const note = await notesService.evaluate(1, db);
  assert.ok(note);
  assert.equal(note.status, 'limited');
  assert.equal(state.applied.length, 1);
  assert.deepEqual(state.applied[0].events, []);
});

test('D-M2: 却下通知の作成が失敗しても claim が解放され、再試行で届く', async () => {
  const votes = [41, 42, 43, 44, 45].map((userId, i) => ({
    userId, helpful: false, castAt: `2026-01-0${i + 2}T00:00:00.000Z`,
  }));
  const { db, state } = makeDb({ votes, reasons: ['内容が不正確'] });
  state.failNotificationTimes = 1;
  const first = await notesService.evaluate(1, db);
  assert.equal(first.status, 'rejected');
  assert.equal(state.notifications.length, 0);
  assert.equal(state.claims.has('note-rejected:1'), false);
  await notesService.evaluate(1, db);
  assert.equal(state.notifications.length, 1);
  assert.equal(state.notifications[0].type, 'note_rate');
  assert.ok(state.notifications[0].message.includes('内容が不正確'));
});

test('H-E2: 作成理由は文字列・{code}・{side, code} 形式を受け付け、無効コードは除外する', () => {
  const allowed = new Set(['misleading', 'outdated', 'satire']);
  const codes = notesRoute.normalizeReasonCodes(
    ['misleading', { code: 'outdated' }, { side: 'create', code: 'satire', label: '風刺' }, 'bogus', { label: 'x' }, 42, { code: 'misleading' }],
    allowed,
  );
  assert.deepEqual(codes, ['misleading', 'outdated', 'satire']);
});

test('A-Low: sources は件数と長さに上限がある', () => {
  const many = Array.from({ length: 15 }, (_, i) => ({ url: `https://example.com/${i}`, title: 't' }));
  assert.equal(notesRoute.normalizeSources(many).length, 10);
  const longUrl = `https://example.com/${'a'.repeat(3000)}`;
  assert.equal(notesRoute.normalizeSources([{ url: longUrl }]).length, 0);
  assert.equal(notesRoute.normalizeSources([{ url: 'http://example.com/x' }]).length, 0);
});

test('D-Low: reputationPolicy の安全域検証', () => {
  assert.doesNotThrow(() => buildPolicy({}));
  assert.throws(() => buildPolicy({ notes: { penalty: 100 } }));
  assert.throws(() => buildPolicy({ notes: { minPublicSample: 500 } }));
  assert.throws(() => buildPolicy({
    trust: { Credible: { minScore: 1000 } },
  }));
});

test('D-Low: protectedStatus のキー漏れ対策', () => {
  assert.equal(containsProtectedStatus({ scores: 1 }), true);
  assert.equal(containsProtectedStatus({ successes: 1 }), true);
  assert.equal(containsProtectedStatus({ TrustScore: 1 }), true);
  assert.equal(containsProtectedStatus({ display_ranks: ['writer'] }), true);
  assert.equal(containsProtectedStatus({ profile: { note: 'hello' } }), false);
  assert.deepEqual(publicSettings({ TrustScore: 5, bio: 'hi' }), { bio: 'hi' });
});

// canRead 用の最小フェイク。閲覧者単位の取得回数を数える。
function makeCanReadDb() {
  const post = { id: 10, userId: POST_AUTHOR, createdAt: '2026-01-01T00:00:00.000Z' };
  const users = new Map([
    [1, { id: 1, settings: {}, block: [] }],
    [2, { id: 2, settings: {}, block: [] }],
    [3, { id: 3, settings: {}, block: [] }],
    [4, { id: 4, settings: {}, block: [] }],
    [NOTE_AUTHOR, { id: NOTE_AUTHOR, settings: {}, block: [4] }],
    [POST_AUTHOR, { id: POST_AUTHOR, settings: {}, block: [] }],
  ]);
  const notes = {
    pub: { id: 1, postId: 10, userId: NOTE_AUTHOR, status: 'public' },
    lim: { id: 2, postId: 10, userId: NOTE_AUTHOR, status: 'limited' },
    rev: { id: 3, postId: 10, userId: NOTE_AUTHOR, status: 'review' },
    rej: { id: 4, postId: 10, userId: NOTE_AUTHOR, status: 'rejected' },
  };
  // 閲覧者1はエンゲージ済みで関連サンプルを通過し、閲覧者3は通過せず候補選択へ進むキーを選ぶ。
  const findKey = (note, uid, wantBelow, rate) => {
    for (let i = 0; i < 100000; i++) {
      const key = `test-key-${i}`;
      if ((notesService.sample(note, uid, key) < rate) === wantBelow) return key;
    }
    throw new Error('key not found');
  };
  const keys = new Map([[1, findKey(notes.lim, 1, true, 0.25)], [3, findKey(notes.lim, 3, false, 0.5)]]);
  const counts = new Map();
  const track = (name, key) => counts.set(`${name}:${key}`, (counts.get(`${name}:${key}`) || 0) + 1);
  const db = {
    async getPostById() { return post; },
    async getUserById(id) { track('getUserById', id); return users.get(Number(id)) || null; },
    async getUsersByIds(ids) { return ids.map((id) => users.get(Number(id))).filter(Boolean); },
    async getFollowRelationshipSnapshot() { return { followingIds: new Set(), followerIds: new Set() }; },
    async getRatingsSummary(noteId, userId) {
      const rated = (Number(noteId) === 2 || Number(noteId) === 4) && Number(userId) === 2;
      return { myRating: rated ? true : null };
    },
    async hasUserEngagedWithPost(postId, userId) { return [1, 3].includes(Number(userId)); },
    async listEngagedUsersByPostPage(postId, { afterUserId = 0 } = {}) { return [1, 3].filter((id) => id > Number(afterUserId)); },
    async getReputationProfile(userId) { track('getReputationProfile', userId); return {}; },
    async getNoteSelectionKeys(ids) { if (ids.length === 1) track('getNoteSelectionKeys', ids[0]); return Object.fromEntries(ids.map((id) => [id, keys.get(Number(id)) || 'fixed-key'])); },
    async getSharedGroupMembership() { return { total: 0 }; },
    async getCommonFollowData() { return { commonIds: [], userCount: 0, authorCount: 0 }; },
  };
  return { db, post, notes, counts };
}

test('canRead: リクエスト共有キャッシュでも判定が一致し、閲覧者単位の取得が重複しない', async () => {
  const { db, post, notes, counts } = makeCanReadDb();
  const viewers = [1, 2, 3, 4, NOTE_AUTHOR, 999];
  const noteList = Object.values(notes);
  const plain = [];
  for (const note of noteList) for (const uid of viewers) plain.push(await notesService.canRead(db, note, uid, post));
  const plainProfile = counts.get('getReputationProfile:1') || 0;
  const plainKeys = counts.get('getNoteSelectionKeys:1') || 0;
  const plainUserFetches = counts.get('getUserById:1') || 0;
  assert.ok(plainProfile >= 2 && plainKeys >= 2);
  counts.clear();
  const cache = notesService.createReadCache();
  const cached = [];
  for (const note of noteList) for (const uid of viewers) cached.push(await notesService.canRead(db, note, uid, post, cache));
  assert.deepEqual(cached, plain);
  assert.equal(counts.get('getReputationProfile:1'), 1);
  assert.equal(counts.get('getNoteSelectionKeys:1'), 1);
  // 閲覧者自身の取得も、候補選択内の個別判定を除けば投稿単位で共有され、単発実行より減る。
  assert.ok((counts.get('getUserById:1') || 0) < plainUserFetches);
});

test('canRead: 事前投入した評価とブロック関係で個別取得を繰り返さない', async () => {
  const { db, post, notes } = makeCanReadDb();
  let ratingFetches = 0;
  let blockListFetches = 0;
  const origRatings = db.getRatingsSummary;
  const origUsersByIds = db.getUsersByIds;
  db.getRatingsSummary = async (...args) => { ratingFetches += 1; return origRatings(...args); };
  db.getUsersByIds = async (ids) => { blockListFetches += 1; return origUsersByIds(ids); };
  // 閲覧者2は lim と rej を評価済み。取得済みノートの myRating にその値が入る。
  const fetched = Object.values(notes).map((note) => ({
    ...note,
    myRating: (note.id === 2 || note.id === 4) ? true : null,
  }));
  const cache = notesService.createReadCache();
  await notesService.primeReadCache(db, cache, 2, fetched);
  // ブロック関係は著者分をまとめて1回だけ取る。
  assert.equal(blockListFetches, 1);
  const primed = [];
  for (const note of fetched) primed.push(await notesService.canRead(db, note, 2, post, cache));
  assert.equal(ratingFetches, 0);
  const plain = [];
  for (const note of Object.values(notes)) plain.push(await notesService.canRead(db, note, 2, post));
  assert.deepEqual(primed, plain);
});

test('canRead: エンゲージ判定は未評価の limited／review 分だけ一括で事前投入する', async () => {
  const { db, post, notes } = makeCanReadDb();
  let singleCalls = 0;
  const batchCalls = [];
  const origSingle = db.hasUserEngagedWithPost;
  db.hasUserEngagedWithPost = async (...args) => { singleCalls += 1; return origSingle(...args); };
  db.hasUserEngagedWithPosts = async (postIds, userId) => {
    batchCalls.push([...postIds]);
    return new Set(postIds.filter(() => [1, 3].includes(Number(userId))));
  };
  const fetched = [
    { ...notes.lim, myRating: null },
    { id: 11, postId: 11, userId: NOTE_AUTHOR, status: 'review', myRating: null },
    { id: 12, postId: 12, userId: NOTE_AUTHOR, status: 'limited', myRating: null },
    { id: 13, postId: 13, userId: NOTE_AUTHOR, status: 'public', myRating: null },
    { id: 14, postId: 14, userId: NOTE_AUTHOR, status: 'limited', myRating: true },
    { id: 15, postId: 15, userId: NOTE_AUTHOR, status: 'rejected', myRating: null },
  ];
  const cache = notesService.createReadCache();
  await notesService.primeReadCache(db, cache, 1, fetched);
  assert.deepEqual(batchCalls, [[10, 11, 12]]);
  const primed = await notesService.canRead(db, notes.lim, 1, post, cache);
  assert.equal(singleCalls, 0);
  const plain = await notesService.canRead(db, notes.lim, 1, post);
  assert.equal(primed, plain);
});

test('canRead: 関連度材料は著者全員分を1回の一括取得でまかなう', async () => {
  const authors = [101, 102, 103, 104, 105];
  const notes = authors.map((authorId, i) => ({
    id: 20 + i, postId: 30 + i, userId: authorId, status: 'limited', myRating: null,
    distributionKey: `bulk-${authorId}`,
  }));
  // 全ノートでサンプル判定を通過するキーを選ぶ。
  let key = null;
  for (let i = 0; i < 100000 && !key; i++) {
    const candidate = `bulk-key-${i}`;
    if (notes.every((note) => notesService.sample(note, 1, candidate) < 0.25)) key = candidate;
  }
  assert.ok(key);
  const relevanceRows = new Map(authors.map((authorId) => [authorId, {
    commonCount: 1, userCount: 10, authorCount: 10, sharedTotal: 0,
  }]));
  const makeDb = (withBulk, counts) => ({
    async getPostById(id) { return { id: Number(id), userId: POST_AUTHOR }; },
    async getUserById(id) { return { id: Number(id), settings: {}, block: [] }; },
    async getUsersByIds(ids) { return ids.map((id) => ({ id: Number(id), settings: {}, block: [] })); },
    async getFollowRelationshipSnapshot() { return { followingIds: new Set(), followerIds: new Set() }; },
    async getRatingsSummary() { return { myRating: null }; },
    async hasUserEngagedWithPost() { return true; },
    async hasUserEngagedWithPosts(postIds) { return new Set(postIds); },
    async getReputationProfile() { return {}; },
    async getNoteSelectionKeys(ids) { return Object.fromEntries(ids.map((id) => [id, key])); },
    async getSharedGroupMembership() { counts.single += 1; return { total: 0 }; },
    async getCommonFollowData() { counts.single += 1; return { commonCount: 1, userCount: 10, authorCount: 10 }; },
    ...(withBulk ? {
      async getNoteRelevanceData(userId, authorIds) {
        counts.bulk += 1;
        counts.bulkAuthors = [...authorIds].sort((a, b) => a - b);
        return relevanceRows;
      },
    } : {}),
  });
  const bulkCounts = { single: 0, bulk: 0, bulkAuthors: [] };
  const bulkDb = makeDb(true, bulkCounts);
  const cache = notesService.createReadCache();
  await notesService.primeReadCache(bulkDb, cache, 1, notes);
  const bulkResults = [];
  for (const note of notes) {
    bulkResults.push(await notesService.canRead(bulkDb, note, 1, { id: note.postId, userId: POST_AUTHOR }, cache));
  }
  assert.equal(bulkCounts.bulk, 1);
  assert.deepEqual(bulkCounts.bulkAuthors, authors);
  // 最初の2件は著者ごと、3件目から一括取得でまかなう。
  assert.equal(bulkCounts.single, 4);
  const plainCounts = { single: 0, bulk: 0, bulkAuthors: [] };
  const plainDb = makeDb(false, plainCounts);
  const plainResults = [];
  for (const note of notes) {
    plainResults.push(await notesService.canRead(plainDb, note, 1, { id: note.postId, userId: POST_AUTHOR }));
  }
  assert.deepEqual(bulkResults, plainResults);
  assert.ok(plainCounts.single > 0);
});

// 投稿の作者は、自分の投稿に付いた他人の非公開ノート（limited / review / rejected）を
// 閲覧できない。高信頼ランク・エンゲージ済み・サンプル通過でも除外される。
function makePostAuthorVisibilityDb() {
  const post = { id: 10, userId: POST_AUTHOR, createdAt: '2026-01-01T00:00:00.000Z' };
  const users = new Map([
    [1, { id: 1, settings: {}, block: [] }],
    [NOTE_AUTHOR, { id: NOTE_AUTHOR, settings: {}, block: [] }],
    [POST_AUTHOR, { id: POST_AUTHOR, settings: {}, block: [] }],
  ]);
  const notes = {
    pub: { id: 1, postId: 10, userId: NOTE_AUTHOR, status: 'public' },
    lim: { id: 2, postId: 10, userId: NOTE_AUTHOR, status: 'limited' },
    rev: { id: 3, postId: 10, userId: NOTE_AUTHOR, status: 'review' },
    rej: { id: 4, postId: 10, userId: NOTE_AUTHOR, status: 'rejected' },
  };
  const findKey = (uid, checks) => {
    for (let i = 0; i < 200000; i += 1) {
      const key = `author-key-${i}`;
      if (checks.every(([note, rate]) => notesService.sample(note, uid, key) < rate)) return key;
    }
    throw new Error('key not found');
  };
  // 投稿作者は Credible（trust score 300 → noteVisibility 0.25）。
  // エンゲージ済み limited の通過率は 0.25 + 0.75*0.25 = 0.4375、review は 0.5 + 0.5*0.25 = 0.625。
  // 第三者の閲覧者1は Neutral（noteVisibility 0）。
  const keys = new Map([
    [POST_AUTHOR, findKey(POST_AUTHOR, [[notes.lim, 0.4375], [notes.rev, 0.625]])],
    [1, findKey(1, [[notes.lim, 0.25], [notes.rev, 0.5]])],
  ]);
  const db = {
    async getPostById() { return post; },
    async getUserById(id) { return users.get(Number(id)) || null; },
    async getUsersByIds(ids) { return ids.map((id) => users.get(Number(id))).filter(Boolean); },
    async getFollowRelationshipSnapshot() { return { followingIds: new Set(), followerIds: new Set() }; },
    async getRatingsSummary(noteId, userId) {
      // 投稿作者が過去に評価した rejected ノートでも閲覧できないことを確認する。
      const rated = Number(noteId) === 4 && [1, POST_AUTHOR].includes(Number(userId));
      return { myRating: rated ? true : null };
    },
    async hasUserEngagedWithPost(postId, userId) { return [1, POST_AUTHOR].includes(Number(userId)); },
    async listEngagedUsersByPostPage(postId, { afterUserId = 0 } = {}) { return [1, POST_AUTHOR].filter((id) => id > Number(afterUserId)); },
    async getReputationProfile(userId) { return Number(userId) === POST_AUTHOR ? { trust: { score: 300 } } : {}; },
    async getNoteSelectionKeys(ids) { return Object.fromEntries(ids.map((id) => [id, keys.get(Number(id)) || 'fixed-key'])); },
    async getSharedGroupMembership() { return { total: 0 }; },
    async getCommonFollowData() { return { commonIds: [], userCount: 0, authorCount: 0 }; },
  };
  return { db, post, notes, keys };
}

test('投稿作者は他人の limited / review / rejected ノートを読めない（高信頼・エンゲージ済みでも）', async () => {
  const { db, post, notes, keys } = makePostAuthorVisibilityDb();
  for (const note of [notes.lim, notes.rev, notes.rej]) {
    assert.equal(await notesService.canRead(db, note, POST_AUTHOR, post), false, `${note.status} は投稿作者に非公開`);
    assert.equal(
      await notesService.computeNoteRelevance(db, note, POST_AUTHOR, true, note.status === 'review', keys.get(POST_AUTHOR), null, post),
      false,
      `${note.status} は関連度判定でも投稿作者に false`,
    );
    // post を渡さない直接呼び出しでも、投稿IDから作者を引いて false になる。
    assert.equal(
      await notesService.computeNoteRelevance(db, note, POST_AUTHOR, true, note.status === 'review', keys.get(POST_AUTHOR)),
      false,
      `${note.status} は post 未指定の関連度判定でも投稿作者に false`,
    );
    // 共有キャッシュ経由（一括取得の経路）でも同じ判定になる。
    const cache = notesService.createReadCache();
    assert.equal(await notesService.canRead(db, note, POST_AUTHOR, post, cache), false, `${note.status} はキャッシュ経由でも非公開`);
  }
  // 比較: 同じ条件でも投稿作者でなければサンプル・関連度を通過して読める。
  assert.equal(await notesService.canRead(db, notes.lim, 1, post), true, '第三者は limited を読める');
  assert.equal(await notesService.canRead(db, notes.rev, 1, post), true, '第三者は review を読める');
});

test('投稿作者は自分の投稿の public ノートと自分のノートを読める', async () => {
  const { db, post, notes } = makePostAuthorVisibilityDb();
  assert.equal(await notesService.canRead(db, notes.pub, POST_AUTHOR, post), true, 'public は投稿作者にも見える');
  assert.equal(await notesService.canRead(db, notes.pub, 1, post), true, 'public は第三者にも見える');
  const own = { id: 9, postId: 10, userId: POST_AUTHOR, status: 'limited' };
  assert.equal(await notesService.canRead(db, own, POST_AUTHOR, post), true, '自分のノートは読める');
  assert.equal(await notesService.canRead(db, notes.lim, NOTE_AUTHOR, post), true, 'ノート作者本人は自分の limited ノートを読める');
  assert.equal(await notesService.canRead(db, notes.rev, NOTE_AUTHOR, post), true, 'ノート作者本人は自分の review ノートを読める');
});

test('統合: 公開・却下の reputation イベントは trust ディメンションに一本化される', async () => {
  const helpfulVotes = [
    { userId: 1, helpful: true, castAt: '2026-01-02T00:00:00.000Z' },
    ...[21, 22, 23, 24, 25].map((userId) => ({ userId, helpful: true, castAt: '2026-01-03T00:00:00.000Z' })),
  ];
  const pub = makeDb({ votes: helpfulVotes });
  const publicNote = await notesService.evaluate(1, pub.db);
  assert.equal(publicNote.status, 'public');
  const pubEvents = pub.state.events.get('note:1') || [];
  const writerEvent = pubEvents.find((e) => e.key === 'writer');
  assert.equal(writerEvent.dimension, 'trust');
  assert.equal(writerEvent.amount, 2);
  assert.equal(writerEvent.successes, 1);
  assert.equal(writerEvent.metadata.independentWriter, true);
  assert.ok(pubEvents.filter((e) => String(e.key).startsWith('reviewer:')).every((e) => e.dimension === 'trust'));

  const rejectVotes = [41, 42, 43, 44, 45].map((userId, i) => ({
    userId, helpful: false, castAt: `2026-01-0${i + 2}T00:00:00.000Z`,
  }));
  const rej = makeDb({ votes: rejectVotes, reasons: [] });
  const rejectedNote = await notesService.evaluate(1, rej.db);
  assert.equal(rejectedNote.status, 'rejected');
  const rejEvents = rej.state.events.get('note:1') || [];
  assert.deepEqual(rejEvents.map((e) => [e.key, e.dimension, e.amount]), [['writer', 'trust', -2], ['rejected', 'trust', -2]]);
});

test('distributeTimeline は同じページの繰り返しでノート取得と配布判定を再実行しない', async () => {
  const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'tl-author' });
  const noteAuthor = await db.createUser({ name: 'tl-note-author' });
  const viewer = await db.createUser({ name: 'tl-viewer' });
  const post = await db.createPost({ userId: author.id, content: 'timeline target' });
  const note = await db.createNote({ postId: post.id, userId: noteAuthor.id, content: 'note', status: 'limited' });
  assert.ok(note?.id);

  let listCalls = 0;
  const origList = db.listNotesForPosts.bind(db);
  db.listNotesForPosts = async (...args) => { listCalls += 1; return origList(...args); };
  let selectionKeyCalls = 0;
  const origKeys = db.getNoteSelectionKeys.bind(db);
  db.getNoteSelectionKeys = async (...args) => { selectionKeyCalls += 1; return origKeys(...args); };

  notesService.invalidateTimelineNoteCache(post.id);
  for (let i = 0; i < 3; i += 1) {
    await notesService.distributeTimeline(db, [post.id], viewer.id);
  }
  assert.equal(listCalls, 1, '未確認の投稿だけを問い合わせ、2回目以降は保持した結果を使うこと');
  assert.equal(selectionKeyCalls, 1, '判定済みのノートは間引き期間中は再判定しないこと');

  // ノートの無いページでも、取得は最初の1回だけになる。
  const plain = await db.createPost({ userId: author.id, content: 'no notes here' });
  notesService.invalidateTimelineNoteCache(plain.id);
  listCalls = 0;
  for (let i = 0; i < 3; i += 1) {
    await notesService.distributeTimeline(db, [plain.id], viewer.id);
  }
  assert.equal(listCalls, 1);
});

test('削除したノートは同じ投稿へ作り直せる（他人の作成クレームは残る）', async () => {
  const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
  const db = new InMemoryAdapter();
  const postAuthor = await db.createUser({ name: 'r97-post-author' });
  const first = await db.createUser({ name: 'r97-first' });
  const second = await db.createUser({ name: 'r97-second' });
  const post = await db.createPost({ userId: postAuthor.id, content: 'target' });
  const note = await db.createNote({ postId: post.id, userId: first.id, content: 'one', status: 'limited' });
  await db.createNote({ postId: post.id, userId: second.id, content: 'other', status: 'limited' });

  assert.equal(await notesService.deleteNote(db, note, { retract: false }), true);
  const again = await db.createNote({ postId: post.id, userId: first.id, content: 'two', status: 'limited' });
  assert.ok(again?.id, '所有者の削除後は同じ投稿へ作り直せる');
  await assert.rejects(
    db.createNote({ postId: post.id, userId: second.id, content: 'three', status: 'limited' }),
    (error) => error.statusCode === 409,
    '他人の作成クレームは削除されない',
  );

  assert.equal(await notesService.deleteNote(db, again, { retract: true, adminId: postAuthor.id }), true);
  const third = await db.createNote({ postId: post.id, userId: first.id, content: 'three', status: 'limited' });
  assert.ok(third?.id, '管理者の削除後も同じ投稿へ作り直せる');
});


test('高い賛成率でも過去に反対傾向を示した複数の評価者が支持しなければ審査を続ける', async () => {
  const votes=Array.from({length:12},(_,i)=>({userId:i+1,helpful:i<10,castAt:'2026-01-03T00:00:00.000Z'}));
  const histories=[];
  for(let n=1;n<=4;n++)for(let i=1;i<=12;i++)histories.push({
    noteId:n,postId:n+50,noteAuthor:n+500,userId:i,helpful:i<=10,
  });
  const contested=makeDb({votes,histories});
  assert.equal((await notesService.evaluate(1,contested.db)).status,'review');
  assert.equal((contested.state.events.get('note:1')||[]).some(v=>v.key==='writer'),false);
  const agreed=makeDb({votes:votes.map(v=>({...v,helpful:true})),histories});
  assert.equal((await notesService.evaluate(1,agreed.db)).status,'public');
});
