'use strict';

// コミュニティノートの回帰テスト（API 経由）。
// 1. 投稿の作者には、自分の投稿に付いた他人の非公開ノート（limited/review/rejected）が
//    一覧・一括取得のどちらでも返らず、評価ボタンの対象にもならない。
//    public ノートと自分のノートは従来どおり読める。
// 2. 評価理由タグは positive と negative を同時に付けられる（「ここはいいけどここはダメ」）。
//    片側だけ送る従来クライアントのリクエストもそのまま通る。

process.env.NOTE_EVALUATION_HMAC_SECRET = process.env.NOTE_EVALUATION_HMAC_SECRET || 'test-secret-key-for-notes-author-1234567890';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const notesService = require('../services/CommunityNoteService');
const reputation = require('../services/ReputationService');
const notesRouter = require('./notes');

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('', notesRouter);
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

async function authHeaders(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

async function setup() {
  const db = new InMemoryAdapter();
  let nextUserId = 1;
  db._allocateUserId = () => nextUserId++;
  const mk = async (name) => db.createUser({ scid: `cv-${name}`, name, auth_provider: 'scratch' });
  const postAuthor = await mk('post-author');
  const pubAuthor = await mk('pub-author');
  const limAuthor = await mk('lim-author');
  const revAuthor = await mk('rev-author');
  const rejAuthor = await mk('rej-author');
  const third = await mk('third');
  const post = await db.createPost({ userId: postAuthor.id, content: 'target post' });
  const mkNote = (author, status) => db.createNote({
    postId: post.id, userId: author.id, content: `note ${status}`, status, postLimit: 100,
  });
  const pub = await mkNote(pubAuthor, 'public');
  const lim = await mkNote(limAuthor, 'limited');
  const rev = await mkNote(revAuthor, 'review');
  const rej = await mkNote(rejAuthor, 'rejected');
  // 投稿作者を報告と同じ条件（Credible・自分の投稿にエンゲージ済み）にする。
  // 修正前はこの条件で limited / review のサンプルを通過して見えてしまっていた。
  await db.replaceReputationEvents(`seed:${postAuthor.id}`, [0, 1, 2].map((i) => (
    reputation.event(`seed${i}`, postAuthor.id, 'trust', 100)
  )));
  await db.toggleLike(postAuthor.id, post.id);
  let authorKey = null;
  for (let i = 0; i < 200000 && !authorKey; i += 1) {
    const candidate = `author-key-${i}`;
    // Credible（noteVisibility 0.25）・エンゲージ済みの通過率: limited 0.4375 / review 0.625。
    if (notesService.sample(lim, postAuthor.id, candidate) < 0.4375
      && notesService.sample(rev, postAuthor.id, candidate) < 0.625) authorKey = candidate;
  }
  assert.ok(authorKey, '投稿作者用の選択キーが見つかる');
  let nonReviewerKey;
  for (let i = 0; i < 1000 && !nonReviewerKey; i += 1) {
    const candidate = `non-reviewer-${i}`;
    if (!await notesService.computeNoteRelevance(db, rev, limAuthor.id, false, true, candidate)) nonReviewerKey = candidate;
  }
  assert.ok(nonReviewerKey);
  db.noteSelectionKeys = new Map([[postAuthor.id, authorKey], [limAuthor.id, nonReviewerKey]]);
  const server = await startApp(db);
  const headers = {
    postAuthor: await authHeaders(db, postAuthor.id),
    limAuthor: await authHeaders(db, limAuthor.id),
    third: await authHeaders(db, third.id),
  };
  return {
    db, server, post, pub, lim, rev, rej, headers,
    users: { postAuthor, pubAuthor, limAuthor, revAuthor, rejAuthor, third },
  };
}

async function getJson(url, headers, options = {}) {
  const res = await fetch(url, { ...options, headers: { ...headers, ...(options.headers || {}) } });
  const body = await res.json();
  return { res, body };
}

test('ノート一覧: 投稿作者には他人の limited / review / rejected が返らず、public だけが返る', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const base = `http://127.0.0.1:${ctx.server.address().port}`;

  const author = await getJson(`${base}/posts/${ctx.post.id}/notes`, ctx.headers.postAuthor);
  assert.equal(author.res.status, 200, JSON.stringify(author.body));
  assert.deepEqual(author.body.notes.map((n) => Number(n.id)), [Number(ctx.pub.id)], '投稿作者に返るのは public ノートだけ');
  assert.equal(author.body.eligible, false, '投稿作者に評価対象の非公開ノートはない');

  // ノート作者本人は自分の limited ノートを従来どおり読める。
  const limAuthor = await getJson(`${base}/posts/${ctx.post.id}/notes`, ctx.headers.limAuthor);
  assert.equal(limAuthor.res.status, 200, JSON.stringify(limAuthor.body));
  const limAuthorIds = limAuthor.body.notes.map((n) => Number(n.id));
  assert.ok(limAuthorIds.includes(Number(ctx.lim.id)), 'ノート作者本人には自分の limited ノートが返る');
  assert.ok(!limAuthorIds.includes(Number(ctx.rev.id)), '他人の review ノートは返らない');
});

test('ノート一括取得: 投稿作者には他人の非公開ノートが返らない', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const base = `http://127.0.0.1:${ctx.server.address().port}`;
  const { res, body } = await getJson(`${base}/notes/bulk`, ctx.headers.postAuthor, {
    method: 'POST',
    body: JSON.stringify({ post_ids: [ctx.post.id] }),
  });
  assert.equal(res.status, 200, JSON.stringify(body));
  const entry = body.notes_by_post[ctx.post.id];
  assert.ok(entry, '投稿のエントリがある');
  assert.deepEqual(entry.notes.map((n) => Number(n.id)), [Number(ctx.pub.id)], '投稿作者に返るのは public ノートだけ');
  assert.equal(entry.eligible, false);
});

test('評価: 投稿作者は自分の投稿のノートを評価できない（非公開は見えず、公開は 403）', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const base = `http://127.0.0.1:${ctx.server.address().port}`;

  const hidden = await getJson(`${base}/notes/${ctx.lim.id}/ratings`, ctx.headers.postAuthor, {
    method: 'POST',
    body: JSON.stringify({ helpful: true }),
  });
  assert.equal(hidden.res.status, 404, '投稿作者には limited ノート自体が見えない');

  const visible = await getJson(`${base}/notes/${ctx.pub.id}/ratings`, ctx.headers.postAuthor, {
    method: 'POST',
    body: JSON.stringify({ helpful: true }),
  });
  assert.equal(visible.res.status, 403);
  assert.equal(visible.body.error, '対象投稿の作者は評価できません');
});

test('評価理由: positive と negative のタグを同時に保存でき、create 側のタグは弾く', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const base = `http://127.0.0.1:${ctx.server.address().port}`;
  const { db, pub, users: { third } } = ctx;

  const { res, body } = await getJson(`${base}/notes/${pub.id}/ratings`, ctx.headers.third, {
    method: 'POST',
    body: JSON.stringify({ helpful: true, reasons: ['clear', 'missing_source', 'false_info', 'bogus'] }),
  });
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.deepEqual(body.reasons, ['clear', 'missing_source'], 'positive と negative の両方を保存し、作成理由と未知コードは弾く');

  const stored = [...db.noteRatingReasons.values()]
    .filter((r) => Number(r.noteId) === Number(pub.id) && Number(r.userId) === Number(third.id))
    .map((r) => r.code)
    .sort();
  assert.deepEqual(stored, ['clear', 'missing_source'], 'DB にも両側のタグが残る');

  // 否定理由の集計に negative 側だけが入り、positive 側は混ざらない。
  const negative = await db.listNoteNegativeReasons(pub.id, [third.id]);
  assert.deepEqual(negative, ['ソースがない'], 'negative タグだけが否定理由に集計される');

  // 従来クライアント互換: 片側だけ送るリクエストもそのまま通る（保存内容は置き換わる）。
  const legacyPositive = await getJson(`${base}/notes/${pub.id}/ratings`, ctx.headers.third, {
    method: 'POST',
    body: JSON.stringify({ helpful: true, reasons: ['well_explained'] }),
  });
  assert.equal(legacyPositive.res.status, 200, JSON.stringify(legacyPositive.body));
  assert.deepEqual(legacyPositive.body.reasons, ['well_explained']);

  const legacyNegative = await getJson(`${base}/notes/${pub.id}/ratings`, ctx.headers.third, {
    method: 'POST',
    body: JSON.stringify({ helpful: false, reasons: ['unclear'] }),
  });
  assert.equal(legacyNegative.res.status, 200, JSON.stringify(legacyNegative.body));
  assert.deepEqual(legacyNegative.body.reasons, ['unclear']);

  // 向きと逆側のタグだけを送る場合も受け付ける（helpful は評価の向き、タグは要素の評価）。
  const mixed = await getJson(`${base}/notes/${pub.id}/ratings`, ctx.headers.third, {
    method: 'POST',
    body: JSON.stringify({ helpful: false, reasons: ['clear', 'biased'] }),
  });
  assert.equal(mixed.res.status, 200, JSON.stringify(mixed.body));
  assert.deepEqual(mixed.body.reasons, ['clear', 'biased']);

  const storedAfter = [...db.noteRatingReasons.values()]
    .filter((r) => Number(r.noteId) === Number(pub.id) && Number(r.userId) === Number(third.id))
    .map((r) => r.code)
    .sort();
  assert.deepEqual(storedAfter, ['biased', 'clear'], '保存はリクエストごとに置き換わる');

  // create 側のタグしか送らなければ何も保存されない。
  const createOnly = await getJson(`${base}/notes/${pub.id}/ratings`, ctx.headers.third, {
    method: 'POST',
    body: JSON.stringify({ helpful: true, reasons: ['false_info', 'outdated'] }),
  });
  assert.equal(createOnly.res.status, 200, JSON.stringify(createOnly.body));
  assert.deepEqual(createOnly.body.reasons, [], 'create タグは評価理由として保存されない');
});

test('ノート一括取得は投稿の閲覧条件をまとめて照会し、非公開の投稿とノートを除外する', async (t) => {
  const ctx = await setup();
  t.after(() => ctx.server.close());
  const { db, post, pub, users } = ctx;
  const group = await db.createGroup({
    id: '123e4567-e89b-42d3-a456-426614174009', ownerId: users.postAuthor.id, name: 'group', visibility: 'private',
  });
  await db.createGroupMembership({ groupId: group.id, userId: users.third.id, status: 'active' });
  const create = (fields) => db.createPost({ userId: users.postAuthor.id, content: 'post', ...fields });
  const grouped = await create({ groupId: group.id });
  const restricted = await create({ visibility: 'followers' });
  const blocked = await create({ userId: users.limAuthor.id });
  await db.toggleBlock(users.limAuthor.id, users.third.id);
  await db.createNote({ postId: grouped.id, userId: users.pubAuthor.id, content: 'group note', status: 'public' });
  const postIds = [restricted.id, grouped.id, blocked.id, post.id];
  const relationship = t.mock.method(db, 'getViewerRelationshipSnapshot');
  const bulk = () => getJson(`http://127.0.0.1:${ctx.server.address().port}/notes/bulk`, ctx.headers.third, {
    method: 'POST', body: JSON.stringify({ post_ids: postIds }),
  });

  const first = await bulk();
  assert.equal(first.res.status, 200);
  assert.deepEqual(first.body.missing_post_ids, [restricted.id, blocked.id]);
  assert.deepEqual(first.body.notes_by_post[grouped.id].notes.map(note => note.content), ['group note']);
  assert.ok(first.body.notes_by_post[post.id].notes.some(note => Number(note.id) === Number(pub.id)));
  assert.ok(!first.body.notes_by_post[post.id].notes.some(note => Number(note.id) === Number(ctx.lim.id)));
  assert.equal(relationship.mock.callCount(), 1);

  await db.updateGroupMembership(group.id, users.third.id, { status: 'left' });
  const second = await bulk();
  assert.equal(second.res.status, 200);
  assert.deepEqual(second.body.missing_post_ids, [restricted.id, grouped.id, blocked.id]);
});
