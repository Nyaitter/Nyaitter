'use strict';

// 候補79・90: 返信一覧とグループ投稿一覧で、取得窓をまたいで1つの
// 可視性コンテキストを使い回すことの回帰テスト。使い回しても表示結果が
// 変わらないことと、関係・参加状態の再取得が窓の回数分だけ増えないことを確認する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');
const groupsRouter = require('./groups');
const { serializePostsByIds } = require('../utils/serialize');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);
const GROUP_ID = '123e4567-e89b-42d3-a456-426614174001';
const COUNTED = ['getViewerRelationshipSnapshot', 'getUserById', 'getPostAuthorsByIds', 'getUserGroupIds'];

function countCalls(db) {
  const counts = {};
  for (const method of COUNTED) {
    counts[method] = 0;
    const orig = db[method].bind(db);
    db[method] = async (...args) => { counts[method] += 1; return orig(...args); };
  }
  return counts;
}

async function startApp(db, router, mount) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use(mount, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function getJson(server, path, token) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

test('候補79: 返信一覧は窓をまたいで関係の取得を繰り返さず、表示結果も変わらない', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer79' });
  const rootAuthor = await db.createUser({ name: 'rooter79' });
  const locked = await db.createUser({ name: 'locked79', settings: { lock: true } });
  const pubs = [];
  for (let i = 0; i < 3; i += 1) pubs.push(await db.createUser({ name: `pub79-${i}` }));
  const root = await db.createPost({ userId: rootAuthor.id, content: 'root79', createdAt: new Date(BASE_TIME) });
  let seq = 0;
  const visibleIds = [];
  for (let i = 0; i < 8; i += 1) {
    seq += 1;
    const post = await db.createPost({ userId: pubs[i % 3].id, content: `r${seq}`, replyTo: root.id, createdAt: new Date(BASE_TIME + seq * 1000) });
    visibleIds.push(post.id);
  }
  for (let i = 0; i < 12; i += 1) {
    seq += 1;
    await db.createPost({ userId: locked.id, content: `r${seq}`, replyTo: root.id, createdAt: new Date(BASE_TIME + seq * 1000) });
  }
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const counts = countCalls(db);
  const server = await startApp(db, postsRouter, '/posts');
  t.after(() => server.close());
  const expected = [...visibleIds].reverse();

  // 1ページ目は窓4回（鍵返信だけの窓3回＋公開返信の窓1回）を辿る。
  // 関係の取得は新規の著者分だけになる: 鍵著者の窓1回、公開著者3人の窓1回、
  // 返信の直列化で1回の計3回。窓ごとに作り直すと5回になる。
  const page1 = await getJson(server, `/posts/${root.id}/replies?limit=2&offset=0`, session.token);
  assert.deepEqual(page1.replies.map((p) => p.id), expected.slice(0, 2));
  assert.equal(page1.has_more, true);
  assert.equal(counts.getViewerRelationshipSnapshot, 3);

  const seen = [...page1.replies.map((p) => p.id)];
  let cursor = page1.next_cursor;
  for (let guard = 0; guard < 10 && cursor; guard += 1) {
    const page = await getJson(server, `/posts/${root.id}/replies?limit=2&cursor=${encodeURIComponent(cursor)}`, session.token);
    seen.push(...page.replies.map((p) => p.id));
    cursor = page.next_cursor;
    if (!page.has_more) break;
  }
  assert.deepEqual(seen, expected);
});

test('候補90: グループ投稿一覧は窓をまたいで関係と参加状態の取得を繰り返さない', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer90' });
  const blocked = await db.createUser({ name: 'blocked90' });
  const other = await db.createUser({ name: 'other90' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: other.id, name: 'g90', visibility: 'open' });
  for (const user of [viewer, blocked, other]) {
    await db.createGroupMembership({ groupId: group.id, userId: user.id, status: 'active' });
  }
  await db.toggleBlock(viewer.id, blocked.id);
  let seq = 0;
  const visibleIds = [];
  for (let i = 0; i < 12; i += 1) {
    seq += 1;
    visibleIds.push((await db.createPost({ userId: other.id, content: `p${seq}`, groupId: group.id, createdAt: new Date(BASE_TIME + seq * 1000) })).id);
  }
  for (let i = 0; i < 36; i += 1) {
    seq += 1;
    await db.createPost({ userId: blocked.id, content: `p${seq}`, groupId: group.id, createdAt: new Date(BASE_TIME + seq * 1000) });
  }
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const counts = countCalls(db);
  const server = await startApp(db, groupsRouter, '/groups');
  t.after(() => server.close());
  const expected = [...visibleIds].reverse();

  // 1ページ目は窓4回（ブロック著者だけの窓3回＋見える投稿の窓1回）を辿る。
  // 関係は新規の著者分だけ、参加状態は最初の窓だけの計2回・1回になる。
  // 窓ごとに作り直すと各4回になる。著者の取得も新規分だけの2回になる。
  const page1 = await getJson(server, `/groups/${GROUP_ID}/posts?limit=3`, session.token);
  assert.deepEqual(page1.posts.map((p) => p.id), expected.slice(0, 3));
  assert.equal(page1.has_next, true);
  assert.equal(counts.getViewerRelationshipSnapshot, 2);
  assert.equal(counts.getUserGroupIds, 1);
  assert.equal(counts.getPostAuthorsByIds, 2);

  const seen = [...page1.posts.map((p) => p.id)];
  let cursor = page1.next_cursor;
  for (let guard = 0; guard < 20 && cursor; guard += 1) {
    const body = await getJson(server, `/groups/${GROUP_ID}/posts?${new URLSearchParams({ limit: '3', cursor })}`, session.token);
    seen.push(...body.posts.map((p) => p.id));
    cursor = body.next_cursor;
    if (!body.has_next) break;
  }
  assert.deepEqual(seen, expected);
});

test('候補90: serializePostsByIds は受け渡したコンテキストを拡張して返す', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer90b' });
  const blocked = await db.createUser({ name: 'blocked90b' });
  const other = await db.createUser({ name: 'other90b' });
  const group = await db.createGroup({ id: GROUP_ID, ownerId: other.id, name: 'g90b', visibility: 'open' });
  for (const user of [viewer, blocked, other]) {
    await db.createGroupMembership({ groupId: group.id, userId: user.id, status: 'active' });
  }
  await db.toggleBlock(viewer.id, blocked.id);
  const blockedPost = await db.createPost({ userId: blocked.id, content: 'b1', groupId: group.id, createdAt: new Date(BASE_TIME) });
  const visiblePost = await db.createPost({ userId: other.id, content: 'v1', groupId: group.id, createdAt: new Date(BASE_TIME + 1000) });
  const counts = countCalls(db);

  const firstOut = { context: null };
  const first = await serializePostsByIds(db, [blockedPost.id], viewer.id, null, null, null, { visibilityContextOut: firstOut });
  assert.equal(first.length, 0);
  assert.ok(firstOut.context);
  assert.ok(firstOut.context.relationshipAuthorIds.has(blocked.id));

  const secondOut = { context: null };
  const second = await serializePostsByIds(db, [visiblePost.id], viewer.id, null, null, firstOut.context, { visibilityContextOut: secondOut });
  assert.equal(second.length, 1);
  assert.equal(second[0].id, visiblePost.id);
  // 2回目は閲覧者を取り直さず、関係も新規の著者分だけ取得する。
  assert.equal(counts.getUserById, 1);
  assert.equal(counts.getViewerRelationshipSnapshot, 2);
  assert.ok(secondOut.context.relationshipAuthorIds.has(blocked.id));
  assert.ok(secondOut.context.relationshipAuthorIds.has(other.id));
  assert.ok(secondOut.context.activeGroupIds.has(GROUP_ID));

  // 受け口を渡さない従来の呼び出しは変わらない。
  const plain = await serializePostsByIds(db, [visiblePost.id], viewer.id, null, null);
  assert.equal(plain.length, 1);
  assert.equal(plain[0].id, visiblePost.id);
});
