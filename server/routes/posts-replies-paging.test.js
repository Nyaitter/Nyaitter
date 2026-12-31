'use strict';

// 投稿詳細の返信一覧とスレッドで、表示できない返信が取得窓を占有しても
// 空ページにならず、表示可能な分だけを基準にページングできることの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const postsRouter = require('./posts');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function get(server, path, expectedStatus = 200) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`);
  const body = await res.json();
  assert.equal(res.status, expectedStatus, JSON.stringify(body));
  return body;
}

// kinds を古い順に作成する。一覧は新しい順（作成の逆順）になる。
async function setupReplies({ kinds }) {
  const db = new InMemoryAdapter();
  const rootAuthor = await db.createUser({ name: 'rooter' });
  const pub = await db.createUser({ name: 'pub' });
  const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
  const root = await db.createPost({ userId: rootAuthor.id, content: 'root', createdAt: new Date(BASE_TIME) });
  const pubReplies = [];
  let seq = 0;
  for (const kind of kinds) {
    seq += 1;
    const post = await db.createPost({
      userId: kind === 'l' ? locked.id : pub.id,
      content: `r${seq}`,
      replyTo: root.id,
      createdAt: new Date(BASE_TIME + seq * 1000),
    });
    if (kind === 'p') pubReplies.push(post);
  }
  return { db, root, pubReplies };
}

test('replies は鍵アカウントの返信が新しい側を占有しても空ページにならない', async (t) => {
  const { db, root, pubReplies } = await setupReplies({ kinds: ['p', 'l', 'l'] });
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/posts/${root.id}/replies?limit=2&offset=0`);
  assert.deepEqual(page.replies.map((p) => p.id), pubReplies.map((p) => p.id));
  assert.equal(page.has_more, false);
  assert.equal(page.next_cursor, null);
});

test('返信一覧とスレッドは読み込み済みの親投稿を可視性判定に再利用する', async (t) => {
  const { db, root, pubReplies } = await setupReplies({ kinds: ['p', 'l'] });
  const rootRead = t.mock.method(db, 'getPostById');
  const batch = t.mock.method(db, 'getPostsByIds');
  const server = await startApp(db);
  t.after(() => server.close());
  for (const endpoint of ['replies', 'thread?order=latest']) {
    rootRead.mock.resetCalls();
    batch.mock.resetCalls();
    const body = await get(server, `/posts/${root.id}/${endpoint}`);
    assert.deepEqual((body.list_page?.posts || body.replies).map((post) => post.id), pubReplies.map((post) => post.id));
    assert.equal(rootRead.mock.calls.filter((call) => Number(call.arguments[0]) === root.id).length, 1);
    assert.equal(batch.mock.calls.filter((call) => call.arguments[0].includes(root.id)).length, 0);
  }
});

test('replies は offset が表示可能な返信基準で全ページに到達できる', async (t) => {
  const { db, root, pubReplies } = await setupReplies({ kinds: ['p', 'l', 'p', 'l', 'p', 'p', 'l', 'p'] });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubReplies].reverse().map((p) => p.id);
  const seen = [];
  const hasMoreSeq = [];
  for (let offset = 0; offset < 6; offset += 2) {
    const page = await get(server, `/posts/${root.id}/replies?limit=2&offset=${offset}`);
    seen.push(...page.replies.map((p) => p.id));
    hasMoreSeq.push(page.has_more);
  }
  assert.deepEqual(seen, expected);
  assert.deepEqual(hasMoreSeq, [true, true, false]);
});

test('replies は再開カーソルで未返却の表示可能な返信を飛ばさない', async (t) => {
  const { db, root, pubReplies } = await setupReplies({ kinds: ['p', 'p', 'l', 'p'] });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubReplies].reverse().map((p) => p.id);
  const page1 = await get(server, `/posts/${root.id}/replies?limit=2&offset=0`);
  assert.deepEqual(page1.replies.map((p) => p.id), expected.slice(0, 2));
  assert.equal(page1.has_more, true);
  assert.ok(page1.next_cursor, '続きがある場合は再開カーソルが返る');
  const page2 = await get(server, `/posts/${root.id}/replies?limit=2&cursor=${encodeURIComponent(page1.next_cursor)}`);
  assert.deepEqual(page2.replies.map((p) => p.id), expected.slice(2));
  assert.equal(page2.has_more, false);
  assert.equal(page2.next_cursor, null);
});

test('replies は従来形式のカーソルをアダプタの再開位置として扱う', async (t) => {
  const { db, root, pubReplies } = await setupReplies({ kinds: ['p', 'p', 'p', 'p'] });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubReplies].reverse().map((p) => p.id);
  const firstWindow = await db.getReplyPostIds(root.id, 2, 0, { order: 'latest' });
  assert.ok(firstWindow.next_cursor);
  const page = await get(server, `/posts/${root.id}/replies?limit=2&cursor=${encodeURIComponent(firstWindow.next_cursor)}`);
  assert.deepEqual(page.replies.map((p) => p.id), expected.slice(2));
  assert.equal(page.has_more, false);
});

test('replies は popular 順でも表示可能な返信基準でページングできる', async (t) => {
  const { db, root, pubReplies } = await setupReplies({ kinds: ['p', 'l', 'p', 'l', 'p'] });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubReplies].reverse().map((p) => p.id);
  const seen = [];
  const hasMoreSeq = [];
  for (let offset = 0; offset < 4; offset += 2) {
    const page = await get(server, `/posts/${root.id}/replies?limit=2&offset=${offset}&order=popular`);
    seen.push(...page.replies.map((p) => p.id));
    hasMoreSeq.push(page.has_more);
  }
  assert.deepEqual(seen, expected);
  assert.deepEqual(hasMoreSeq, [true, false]);
  const page1 = await get(server, `/posts/${root.id}/replies?limit=2&offset=0&order=popular`);
  assert.ok(page1.next_cursor);
  const page2 = await get(server, `/posts/${root.id}/replies?limit=2&cursor=${encodeURIComponent(page1.next_cursor)}&order=popular`);
  assert.deepEqual(page2.replies.map((p) => p.id), expected.slice(2));
  assert.equal(page2.has_more, false);
});

test('replies は related 順でも表示可能な返信基準でページングできる', async (t) => {
  const { db, root, pubReplies } = await setupReplies({ kinds: ['p', 'l', 'p', 'l', 'p'] });
  const server = await startApp(db);
  t.after(() => server.close());
  const expected = [...pubReplies].reverse().map((p) => p.id);
  const seen = [];
  for (let offset = 0; offset < 4; offset += 2) {
    const page = await get(server, `/posts/${root.id}/replies?limit=2&offset=${offset}&order=related`);
    seen.push(...page.replies.map((p) => p.id));
  }
  assert.deepEqual(seen, expected);
});

test('replies は取得窓を超える非表示分が続いても後続に到達できる', async (t) => {
  const kinds = [...Array(30).fill('p'), ...Array(120).fill('l')];
  const { db, root, pubReplies } = await setupReplies({ kinds });
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/posts/${root.id}/replies?limit=30&offset=0`);
  assert.deepEqual(page.replies.map((p) => p.id), [...pubReplies].reverse().map((p) => p.id));
  assert.equal(page.has_more, false);
});

test('replies は返信が無い投稿では空ページを返し、存在しない投稿では 404 になる', async (t) => {
  const { db, root } = await setupReplies({ kinds: [] });
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/posts/${root.id}/replies?limit=2&offset=0`);
  assert.deepEqual(page.replies, []);
  assert.equal(page.has_more, false);
  await get(server, '/posts/999999/replies?limit=2&offset=0', 404);
});

async function setupThread() {
  const db = new InMemoryAdapter();
  const rootAuthor = await db.createUser({ name: 'rooter' });
  const pub = await db.createUser({ name: 'pub' });
  const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
  let seq = 0;
  const mk = async (author, replyTo) => {
    seq += 1;
    return db.createPost({
      userId: author.id,
      content: `t${seq}`,
      replyTo: replyTo || null,
      createdAt: new Date(BASE_TIME + seq * 1000),
    });
  };
  const root = await mk(rootAuthor, null);
  const a = await mk(pub, root.id);
  const b = await mk(locked, a.id);
  const c = await mk(pub, a.id);
  const d = await mk(pub, root.id);
  return { db, root, pub, locked, a, b, c, d, mk };
}

test('thread は鍵アカウントの返信が新しい側を占有しても空ページにならない', async (t) => {
  const { db, root, pubReplies } = await setupReplies({ kinds: ['p', 'l', 'l'] });
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/posts/${root.id}/thread?limit=2&offset=0`);
  assert.deepEqual(page.replies.map((p) => p.id), pubReplies.map((p) => p.id));
  assert.equal(page.has_more, false);
});

test('thread は入れ子の非表示返信をまたいで表示可能な返信をページングできる', async (t) => {
  const { db, root, a, c, d } = await setupThread();
  const server = await startApp(db);
  t.after(() => server.close());
  // 深さ優先の並びは D, A, C, B（鍵）。表示可能なのは D, A, C。
  const page1 = await get(server, `/posts/${root.id}/thread?limit=2&offset=0`);
  assert.deepEqual(page1.replies.map((p) => p.id), [d.id, a.id]);
  assert.equal(page1.has_more, true);
  assert.ok(page1.next_cursor);
  const page2 = await get(server, `/posts/${root.id}/thread?limit=2&cursor=${encodeURIComponent(page1.next_cursor)}`);
  assert.deepEqual(page2.replies.map((p) => p.id), [c.id]);
  assert.equal(page2.has_more, false);
  const pageOffset = await get(server, `/posts/${root.id}/thread?limit=2&offset=2`);
  assert.deepEqual(pageOffset.replies.map((p) => p.id), [c.id]);
  assert.equal(pageOffset.has_more, false);
});

test('thread は返信投稿を開いたときだけ祖先を取得する', async (t) => {
  const { db, root, a, c } = await setupThread();
  const readAncestors = t.mock.fn(async (postId) => postId === c.id ? [a, root] : []);
  db.getPostAncestors = readAncestors;
  const server = await startApp(db);
  t.after(() => server.close());

  const top = await get(server, `/posts/${root.id}/thread`);
  assert.deepEqual(top.ancestors, []);
  assert.equal(readAncestors.mock.callCount(), 0);

  const nested = await get(server, `/posts/${c.id}/thread`);
  assert.deepEqual(nested.ancestors.map((post) => post.id), [root.id, a.id]);
  assert.deepEqual(readAncestors.mock.calls.map((call) => call.arguments), [[c.id, 50]]);

  await db.deletePost(root.id, root.userId);
  const deleted = await get(server, `/posts/${root.id}/thread`);
  assert.equal(deleted.post.unknown, true);
  await get(server, '/posts/999999/thread', 404);
  assert.equal(readAncestors.mock.callCount(), 1);
});

test('thread は削除済みの親でも表示可能な返信があれば仮想表示し、無ければ 404 になる', async (t) => {
  const { db, root, a } = await setupThread();
  const server = await startApp(db);
  t.after(() => server.close());
  await db.deletePost(root.id, root.userId);
  const page = await get(server, `/posts/${root.id}/thread?limit=50&offset=0`);
  assert.equal(page.post.unknown, true);
  assert.ok(page.replies.some((p) => p.id === a.id));
  await get(server, '/posts/999999/thread', 404);
});
