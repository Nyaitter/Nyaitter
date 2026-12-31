'use strict';

// 候補136（スレッドの一覧先頭ページ）と候補140（関連投稿のカーソル再開）の回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const DatabaseAdapter = require('../adapters/database/DatabaseAdapter');
const D1Adapter = require('../adapters/database/d1/D1Adapter');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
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

async function setupThread({ directCount }) {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const root = await db.createPost({ userId: author.id, content: 'root', createdAt: new Date(BASE_TIME) });
  // 深い枝を最初に作る。深さ優先の返信窓の先頭側に入る。
  const r1 = await db.createPost({ userId: author.id, content: 'r1', replyTo: root.id, createdAt: new Date(BASE_TIME + 1000) });
  const r1a = await db.createPost({ userId: author.id, content: 'r1a', replyTo: r1.id, createdAt: new Date(BASE_TIME + 2000) });
  const r1a1 = await db.createPost({ userId: author.id, content: 'r1a1', replyTo: r1a.id, createdAt: new Date(BASE_TIME + 3000) });
  const direct = [r1];
  for (let i = 2; i <= directCount; i += 1) {
    direct.push(await db.createPost({
      userId: author.id,
      content: `d${i}`,
      replyTo: root.id,
      createdAt: new Date(BASE_TIME + (i + 2) * 1000),
    }));
  }
  return { db, root, chain: [r1, r1a, r1a1], direct };
}

async function setupRelated({ count }) {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const root = await db.createPost({ userId: author.id, content: 'root', tags: ['round100'], createdAt: new Date(BASE_TIME) });
  const related = [];
  for (let i = 1; i <= count; i += 1) {
    related.push(await db.createPost({
      userId: author.id,
      content: `rel${i}`,
      tags: ['round100'],
      createdAt: new Date(BASE_TIME + i * 1000),
    }));
  }
  return { db, root, related, author };
}

test('thread は order 指定で一覧の先頭ページを list_page で返す', async (t) => {
  const { db, root, chain, direct } = await setupThread({ directCount: 30 });
  const server = await startApp(db);
  t.after(() => server.close());
  const thread = await get(server, `/posts/${root.id}/thread?order=related&list_limit=20`);
  assert.ok(thread.list_page, 'list_page が返ること');
  assert.equal(thread.list_page.posts.length, 20);
  assert.equal(thread.list_page.order, 'related');
  assert.equal(thread.list_page.has_more, true);
  assert.ok(thread.list_page.next_cursor, '続きのカーソルが返ること');
  const firstList = await get(server, `/posts/${root.id}/replies?order=related&limit=20&offset=0`);
  assert.deepEqual(
    thread.list_page.posts.map((p) => p.id),
    firstList.replies.map((p) => p.id),
    'list_page は返信一覧の先頭ページと同じ並びになること',
  );
  const replyIds = thread.replies.map((p) => p.id);
  const listIds = thread.list_page.posts.map((p) => p.id);
  assert.equal(new Set([...replyIds, ...listIds]).size, replyIds.length + listIds.length, '重複がないこと');
  const allIds = [...replyIds, ...listIds].sort((a, b) => a - b);
  const expectedIds = [...direct, ...chain.slice(1)].map((p) => p.id).sort((a, b) => a - b);
  assert.deepEqual(allIds, expectedIds, 'replies と list_page を合わせると全返信になること');
  for (const post of chain.slice(1)) {
    assert.ok(replyIds.includes(post.id), '深い枝の投稿が replies に残ること');
  }
  for (const post of thread.list_page.posts) {
    assert.ok(direct.some((d) => d.id === post.id), 'list_page は直接の返信だけからなること');
  }
});

test('thread は list_page のカーソルで一覧の続きが欠けずに取れる', async (t) => {
  const { db, root, direct } = await setupThread({ directCount: 60 });
  const server = await startApp(db);
  t.after(() => server.close());
  const thread = await get(server, `/posts/${root.id}/thread?order=related&list_limit=20`);
  const seen = thread.list_page.posts.map((p) => p.id);
  let cursor = thread.list_page.next_cursor;
  while (cursor) {
    const page = await get(server, `/posts/${root.id}/replies?order=related&cursor=${encodeURIComponent(cursor)}`);
    seen.push(...page.replies.map((p) => p.id));
    cursor = page.next_cursor;
  }
  assert.deepEqual(seen, [...direct].reverse().map((p) => p.id), 'カーソルを辿ると直接の返信がすべて新しい順に取れること');
  assert.equal(new Set(seen).size, seen.length, '重複がないこと');
});

test('thread は order なしで list_page を返さない', async (t) => {
  const { db, root } = await setupThread({ directCount: 30 });
  const server = await startApp(db);
  t.after(() => server.close());
  const thread = await get(server, `/posts/${root.id}/thread`);
  assert.equal('list_page' in thread, false);
  assert.equal(thread.replies.length, 32);
});

test('thread は order=latest でも list_page を返す', async (t) => {
  const { db, root } = await setupThread({ directCount: 30 });
  const server = await startApp(db);
  t.after(() => server.close());
  const thread = await get(server, `/posts/${root.id}/thread?order=latest&list_limit=20`);
  const firstList = await get(server, `/posts/${root.id}/replies?order=latest&limit=20&offset=0`);
  assert.deepEqual(
    thread.list_page.posts.map((p) => p.id),
    firstList.replies.map((p) => p.id),
  );
});

test('直下返信が1件でも子孫を返し、一覧とは別のカーソルで続けられる', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const responder = await db.createUser({ name: 'responder' });
  const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
  let step = 0;
  const create = (userId, replyTo) => db.createPost({
    userId, replyTo, content: 'reply', createdAt: new Date(BASE_TIME + ++step * 1000),
  });
  const a = await create(author.id, null);
  const b = await create(responder.id, a.id);
  const c = await create(author.id, b.id);
  const d = await create(responder.id, c.id);
  await create(locked.id, c.id);

  const server = await startApp(db);
  t.after(() => server.close());
  const replyEdges = (page) => page.replies.map((post) => [post.id, post.reply_id, post.author.id]);

  const full = await get(server, `/posts/${a.id}/thread?order=related&list_limit=20`);
  assert.deepEqual(full.list_page.posts.map(({ id }) => id), [b.id]);
  assert.deepEqual(replyEdges(full), [[c.id, b.id, author.id], [d.id, c.id, responder.id]]);
  assert.equal(full.has_more, false);

  const first = await get(server, `/posts/${a.id}/thread?order=related&list_limit=20&limit=2`);
  assert.deepEqual(replyEdges(first), [[c.id, b.id, author.id]]);
  assert.equal(first.list_page.has_more, false);
  assert.equal(first.list_page.next_cursor, null);
  assert.equal(first.has_more, true);
  assert.ok(first.next_cursor);

  const next = await get(server, `/posts/${a.id}/thread?limit=2&cursor=${encodeURIComponent(first.next_cursor)}`);
  assert.deepEqual(replyEdges(next), [[d.id, c.id, responder.id]]);
  assert.equal(next.has_more, false);

  const child = await get(server, `/posts/${b.id}/thread?order=related&list_limit=20`);
  assert.deepEqual(child.list_page.posts.map(({ id }) => id), [c.id]);
  assert.deepEqual(replyEdges(child), [[d.id, c.id, responder.id]]);
});

test('投稿ID列が bigint でも、4段の鎖とその先の分岐を先頭から取得できる', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const responder = await db.createUser({ name: 'responder' });
  const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
  const children = new Map();
  let step = 0;
  const create = async (userId, parent = null) => {
    const replyTo = parent?.id ?? null;
    const post = await db.createPost({
      userId, replyTo, content: 'reply', createdAt: new Date(BASE_TIME + ++step * 1000),
    });
    if (parent) {
      if (!children.has(replyTo)) children.set(replyTo, []);
      children.get(replyTo).push(post.id);
    }
    return post;
  };
  const a = await create(author.id);
  const b = await create(responder.id, a);
  const c = await create(author.id, b);
  const d = await create(responder.id, c);
  const e = await create(author.id, d);
  const f = await create(responder.id, e);
  const g = await create(author.id, f);
  const h = await create(author.id, f);
  await create(locked.id, f);

  const postgres = new PostgresAdapter({});
  const spineStarts = [];
  postgres.pool = { async query(sql, args) {
    if (sql.includes('WITH RECURSIVE spine')) {
      if (sql.includes('$1::int, 0')) {
        throw Object.assign(new Error('Recursive query returns mismatched int and bigint columns'), { code: '42804' });
      }
      assert.match(sql, /SELECT COALESCE\(\(SELECT id FROM posts WHERE id = \$1\), \$1\), 0/);
      const [startId, depth] = args;
      spineStarts.push(startId);
      const rows = [{ id: String(startId) }];
      let current = startId;
      while (rows.length <= depth && (children.get(current) || []).length === 1) {
        current = children.get(current)[0];
        rows.push({ id: String(current) });
      }
      return { rows };
    }
    assert.match(sql, /unnest/);
    const [parentIds, limit] = args;
    return { rows: parentIds.flatMap((reply_to) =>
      (children.get(reply_to) || []).slice(0, limit).map((id) => ({ reply_to, id }))) };
  } };
  db.getThreadReplyPostIds = postgres.getThreadReplyPostIds.bind(postgres);

  const server = await startApp(db);
  t.after(() => server.close());
  const edges = (page) => page.replies.map((post) => [post.id, post.reply_id]);
  const childPage = await get(server, `/posts/${b.id}/thread?order=related`);
  assert.deepEqual(edges(childPage), [[d.id, c.id], [e.id, d.id], [f.id, e.id], [g.id, f.id], [h.id, f.id]]);
  assert.deepEqual(spineStarts, []);

  const rootPage = await get(server, `/posts/${a.id}/thread?order=related`);
  assert.deepEqual(rootPage.list_page.posts.map(({ id }) => id), [b.id]);
  assert.equal(rootPage.list_page.has_more, false);
  assert.equal(rootPage.has_more, false);
  assert.deepEqual(edges(rootPage), [[c.id, b.id], ...edges(childPage)]);
  assert.deepEqual(spineStarts, [e.id]);
});

test('スレッド走査エラーを直下返信だけの正常完了として返さない', async (t) => {
  const { db, root } = await setupThread({ directCount: 1 });
  db.getThreadReplyPostIds = async () => { throw new Error('Nested query unavailable'); };
  const getDirect = db.getReplyPostIds.bind(db);
  let recursiveFallbacks = 0;
  db.getReplyPostIds = (id, limit, offset, options) => {
    if (options == null) recursiveFallbacks += 1;
    return getDirect(id, limit, offset, options);
  };

  const server = await startApp(db);
  t.after(() => server.close());
  const failed = await get(server, `/posts/${root.id}/thread?order=related`, 500);
  assert.deepEqual(failed, { error: '投稿スレッドの取得に失敗しました' });
  assert.equal(recursiveFallbacks, 0);
});

test('スレッド走査を実装しないアダプタは直下返信を返せる', async (t) => {
  const { db, root, direct } = await setupThread({ directCount: 1 });
  const server = await startApp(db);
  t.after(() => server.close());
  for (const capability of [undefined, DatabaseAdapter.prototype.getThreadReplyPostIds]) {
    db.getThreadReplyPostIds = capability;
    const page = await get(server, `/posts/${root.id}/thread`);
    assert.deepEqual(page.replies.map(({ id }) => id), [direct[0].id]);
  }
});

test('D1 は現行 Worker のツリーを使い、旧 Worker の経路404だけ直下へ切り替える', async () => {
  const calls = [];
  let threadStatus = 200;
  let threadBody = { ids: [2, 3], has_more: false };
  const db = new D1Adapter({
    workerUrl: 'https://worker.test',
    authToken: 'fixture',
    retryAttempts: 0,
    fetch: async (url) => {
      const path = new URL(url).pathname;
      calls.push(path);
      if (path.endsWith('/thread-reply-ids')) {
        return Response.json(threadBody, { status: threadStatus });
      }
      assert.equal(path, '/posts/1/reply-ids');
      return Response.json({ ids: [2], has_more: false });
    },
  });

  assert.deepEqual(await db.getThreadReplyPostIds(1), { ids: [2, 3], has_more: false });
  assert.deepEqual(calls.splice(0), ['/posts/1/thread-reply-ids']);
  threadStatus = 404;
  assert.deepEqual(await db.getThreadReplyPostIds(1), { ids: [2], has_more: false });
  assert.deepEqual(calls.splice(0), ['/posts/1/thread-reply-ids', '/posts/1/reply-ids']);
  threadStatus = 500;
  await assert.rejects(db.getThreadReplyPostIds(1), { status: 500 });
  assert.deepEqual(calls.splice(0), ['/posts/1/thread-reply-ids']);
  threadStatus = 200;
  threadBody = {};
  await assert.rejects(db.getThreadReplyPostIds(1), /Invalid D1 thread reply page/);
  assert.deepEqual(calls, ['/posts/1/thread-reply-ids']);
});

test('related はカーソルで全ページに欠け・重複なく到達できる', async (t) => {
  const { db, root, related } = await setupRelated({ count: 45 });
  const server = await startApp(db);
  t.after(() => server.close());
  const cursorWalk = [];
  let cursor = null;
  let guard = 0;
  do {
    const path = cursor
      ? `/posts/${root.id}/related?limit=10&cursor=${encodeURIComponent(cursor)}`
      : `/posts/${root.id}/related?limit=10`;
    const page = await get(server, path);
    cursorWalk.push(...page.posts.map((p) => p.id));
    cursor = page.has_more ? page.next_cursor : null;
    assert.ok(!page.has_more || page.next_cursor, '続きがあるときはカーソルが返ること');
    guard += 1;
    assert.ok(guard < 20, 'ページ数が発散しないこと');
  } while (cursor);
  const offsetWalk = [];
  for (let offset = 0; offset < 45; offset += 10) {
    const page = await get(server, `/posts/${root.id}/related?limit=10&offset=${offset}`);
    offsetWalk.push(...page.posts.map((p) => p.id));
  }
  assert.deepEqual(cursorWalk, [...related].reverse().map((p) => p.id));
  assert.deepEqual(cursorWalk, offsetWalk, 'カーソル歩行と offset 歩行の順序が一致すること');
  assert.equal(new Set(cursorWalk).size, cursorWalk.length);
});

test('related はスクロール中の後方への追加が次のページに現れる', async (t) => {
  const { db, root, author } = await setupRelated({ count: 25 });
  const server = await startApp(db);
  t.after(() => server.close());
  const first = await get(server, `/posts/${root.id}/related?limit=20`);
  assert.equal(first.posts.length, 20);
  assert.equal(first.has_more, true);
  assert.ok(first.next_cursor);
  const newcomer = await db.createPost({ userId: author.id, content: 'new', tags: ['round100'], createdAt: new Date(BASE_TIME + 26000) });
  const oldTimer = await db.createPost({ userId: author.id, content: 'old', tags: ['round100'], createdAt: new Date(BASE_TIME) });
  const second = await get(server, `/posts/${root.id}/related?limit=20&cursor=${encodeURIComponent(first.next_cursor)}`);
  const secondIds = second.posts.map((p) => p.id);
  assert.ok(secondIds.includes(oldTimer.id), 'カーソルより後ろへの追加は次のページに現れること');
  assert.ok(!secondIds.includes(newcomer.id), '先頭への追加は続きには現れないこと');
  assert.equal(second.has_more, false);
  const seen = [...first.posts.map((p) => p.id), ...secondIds];
  assert.equal(new Set(seen).size, seen.length);
  assert.equal(seen.length, 26);
  const fresh = await get(server, `/posts/${root.id}/related?limit=30`);
  assert.equal(fresh.posts[0].id, newcomer.id, '取り直すと先頭への追加が現れること');
});

test('related は関与数が上がってカーソルを越えた投稿を続きでは飛ばし、取り直すと現れる', async (t) => {
  const { db, root, related } = await setupRelated({ count: 25 });
  const server = await startApp(db);
  t.after(() => server.close());
  const viewer = await db.createUser({ name: 'viewer' });
  const first = await get(server, `/posts/${root.id}/related?limit=20`);
  const belowCursor = related[4];
  await db.toggleStar(viewer.id, belowCursor.id);
  const second = await get(server, `/posts/${root.id}/related?limit=20&cursor=${encodeURIComponent(first.next_cursor)}`);
  const secondIds = second.posts.map((p) => p.id);
  assert.ok(!secondIds.includes(belowCursor.id), '関与数が上がってカーソルより前へ移った投稿は続きに出ないこと');
  assert.equal(secondIds.length, 4);
  const fresh = await get(server, `/posts/${root.id}/related?limit=30`);
  assert.equal(fresh.posts[0].id, belowCursor.id, '取り直すと関与数が上がった投稿が先頭に現れること');
});

test('related は offset 指定の従来のページングも使える', async (t) => {
  const { db, root, related } = await setupRelated({ count: 25 });
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/posts/${root.id}/related?limit=20&offset=20`);
  assert.deepEqual(page.posts.map((p) => p.id), related.slice(0, 5).reverse().map((p) => p.id));
  assert.equal(page.has_more, false);
  assert.equal(page.next_cursor, null);
});

test('related は不正なカーソルを 400 で返す', async (t) => {
  const { db, root } = await setupRelated({ count: 5 });
  const server = await startApp(db);
  t.after(() => server.close());
  await get(server, `/posts/${root.id}/related?cursor=rel3.bogus`, 400);
  for (const prefix of ['rel1.', 'rel2.']) {
    const previous = require('../utils/signedCursor').encodeSignedCursor(prefix, {s:123,c:new Date(BASE_TIME).toISOString(),i:2});
    const rejected = await get(server, `/posts/${root.id}/related?cursor=${previous}`, 400);
    assert.equal(rejected.code, 'INVALID_RELATED_CURSOR');
  }
});
