'use strict';

// ラウンド97 作業員C（候補87・88・89・80）の回帰テスト。
// 87: プロフィール投稿一覧のカーソルページング
// 88: 通知一覧のカーソルページング
// 89: タイムライン候補の段階でのブロック／ミュート著者除外
// 80: スレッド先祖取得の一括参照化

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');
const postsRouter = require('./posts');
const notificationsRouter = require('./notifications');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  app.use('/posts', postsRouter);
  app.use('/notifications', notificationsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function get(server, path, token) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

function countCalls(db, method) {
  const state = { calls: 0 };
  const orig = db[method].bind(db);
  db[method] = async (...args) => {
    state.calls += 1;
    return orig(...args);
  };
  return state;
}

// --- 87: プロフィール投稿一覧 ---

test('87: 深い offset でも投稿一覧は getProfilePostIds の窓走査で返る', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'profile87' });
  for (let i = 0; i < 5000; i += 1) {
    await db.createPost({ userId: author.id, content: `p${i}`, createdAt: new Date(BASE_TIME + i * 1000) });
  }
  const byUser = countCalls(db, 'getPostsByUserId');
  const byProfile = countCalls(db, 'getProfilePostIds');
  const server = await startApp(db);
  t.after(() => server.close());
  // offset は表示可能な投稿の件数で数えるため、深い位置では窓を辿る。
  // 旧経路の getPostsByUserId による全行走査（offset=4900 で50回・5000行）は使わない。
  const expectedWindows = { 0: 1, 3000: 31, 4900: 50 };
  for (const offset of [0, 3000, 4900]) {
    byUser.calls = 0;
    byProfile.calls = 0;
    const page = await get(server, `/users/${author.id}/posts?limit=30&offset=${offset}`);
    assert.equal(page.posts.length, 30);
    assert.equal(page.has_more, true);
    assert.equal(byUser.calls, 0, 'getPostsByUserId を使わないこと');
    assert.equal(byProfile.calls, expectedWindows[offset], `offset=${offset} は ID の窓走査で済むこと`);
  }
});

test('87: カーソル遍歴と offset 遍歴が同じ表示内容に到達する', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'profile87b' });
  const viewer = await db.createUser({ name: 'viewer87b' });
  await db.toggleFollow(viewer.id, author.id);
  await db.toggleFollow(author.id, viewer.id);
  const parent = await db.createPost({ userId: viewer.id, content: 'parent', createdAt: new Date(BASE_TIME) });
  const created = [];
  for (let i = 0; i < 6; i += 1) {
    // createdAt は作成順と単調にしておく（現実の投稿と同じ前提）。
    created.push(await db.createPost({ userId: author.id, content: `p${i}`, createdAt: new Date(BASE_TIME + (2 * i + 1) * 1000) }));
    created.push(await db.createPost({ userId: author.id, content: `r${i}`, replyTo: parent.id, createdAt: new Date(BASE_TIME + (2 * i + 2) * 1000) }));
  }
  created.push(await db.createPost({ userId: author.id, content: 'locked', lock: true, createdAt: new Date(BASE_TIME + 13000) }));
  const scheduled = await db.createPost({ userId: author.id, content: 'scheduled', scheduledAt: new Date(BASE_TIME + 10 ** 10), createdAt: new Date(BASE_TIME + 14000) });
  created.push(await db.createPost({ userId: author.id, content: 'locked2', lock: true, createdAt: new Date(BASE_TIME + 15000) }));
  const expectedNewest = [...created]
    .sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt) || b.id - a.id)
    .map((p) => p.id);
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const server = await startApp(db);
  t.after(() => server.close());

  const byCursor = [];
  let cursor = null;
  for (let i = 0; i < 20; i += 1) {
    const page = await get(server, `/users/${author.id}/posts?limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, session.token);
    byCursor.push(...page.posts.map((p) => p.id));
    if (!page.has_more) {
      assert.equal(page.next_cursor, null);
      break;
    }
    assert.ok(page.next_cursor, 'has_more=true のとき next_cursor がある');
    cursor = page.next_cursor;
  }
  assert.deepEqual(byCursor, expectedNewest);

  // offset は従来どおり表示可能な投稿の件数で数えるため、
  // 予約投稿をまたいでもカーソル遍歴と offset 遍歴は同じ表示内容になる。
  const byOffset = [];
  for (let offset = 0; offset < 20; offset += 2) {
    const page = await get(server, `/users/${author.id}/posts?limit=2&offset=${offset}`, session.token);
    byOffset.push(...page.posts.map((p) => p.id));
    if (!page.has_more) break;
  }
  assert.deepEqual(byOffset, byCursor);
  // 予約投稿はどちらの辿り方でも出ない。
  assert.ok(!byCursor.includes(scheduled.id));
  assert.ok(!byOffset.includes(scheduled.id));
});

test('87: mode=posts のとき返信だけの大量投稿に埋もれた通常投稿に届く', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'profile87c' });
  const parent = await db.createPost({ userId: author.id, content: 'parent', createdAt: new Date(BASE_TIME) });
  for (let i = 0; i < 5200; i += 1) {
    await db.createPost({ userId: author.id, content: `r${i}`, replyTo: parent.id, createdAt: new Date(BASE_TIME + (i + 1) * 1000) });
  }
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, `/users/${author.id}/posts?mode=posts&limit=30&offset=0`);
  assert.deepEqual(page.posts.map((p) => p.id), [parent.id]);
  assert.equal(page.has_more, false);
});

// --- 88: 通知一覧 ---

async function setupNotifications(count) {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'user88' });
  const from = await db.createUser({ name: 'from88' });
  const created = [];
  for (let i = 0; i < count; i += 1) {
    created.push(await db.createNotification({
      userId: user.id, type: 'mention', fromUserId: from.id,
      target: { kind: 'post', id: 1 }, createdAt: new Date(BASE_TIME + i * 1000),
    }));
  }
  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const server = await startApp(db);
  return { db, server, token: session.token, created };
}

test('88: カーソル遍歴と offset 遍歴が同じ通知列に到達する', async (t) => {
  const ctx = await setupNotifications(105);
  t.after(() => ctx.server.close());
  const byCursor = [];
  let cursor = null;
  for (let i = 0; i < 10; i += 1) {
    const page = await get(ctx.server, `/notifications?limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`, ctx.token);
    byCursor.push(...page.notifications.map((n) => n.id));
    if (!page.has_more) {
      assert.equal(page.next_cursor, null);
      break;
    }
    assert.ok(page.next_cursor, 'has_more=true のとき next_cursor がある');
    cursor = page.next_cursor;
  }
  assert.equal(byCursor.length, 105);
  assert.equal(new Set(byCursor).size, 105);

  const byOffset = [];
  for (let offset = 0; offset < 150; offset += 50) {
    const page = await get(ctx.server, `/notifications?limit=50&offset=${offset}`, ctx.token);
    byOffset.push(...page.notifications.map((n) => n.id));
    if (page.notifications.length < 50) break;
  }
  assert.deepEqual(byCursor, byOffset);
});

test('88: since とカーソルの併用で新しい通知だけに絞れる', async (t) => {
  const ctx = await setupNotifications(60);
  t.after(() => ctx.server.close());
  // 新しい方から10件だけ残る境界で絞る。
  const since = new Date(BASE_TIME + 49 * 1000).toISOString();
  const page = await get(ctx.server, `/notifications?limit=50&since=${encodeURIComponent(since)}`, ctx.token);
  assert.equal(page.notifications.length, 10);
  assert.deepEqual(
    page.notifications.map((n) => n.id),
    ctx.created.slice(50).map((n) => n.id).reverse(),
  );
  // カーソル経路でも since はクエリ側で絞られる。最初のページの続き
  // （i=9 以前）から since（i=6 以降）で絞ると i=6..9 の4件になる。
  const first = await get(ctx.server, '/notifications?limit=50', ctx.token);
  assert.equal(first.notifications.length, 50);
  assert.equal(first.has_more, true);
  assert.ok(first.next_cursor);
  const cursorPage = await get(ctx.server, `/notifications?limit=50&cursor=${encodeURIComponent(first.next_cursor)}&since=${encodeURIComponent(new Date(BASE_TIME + 5 * 1000).toISOString())}`, ctx.token);
  assert.deepEqual(
    cursorPage.notifications.map((n) => n.id),
    ctx.created.slice(6, 10).map((n) => n.id).reverse(),
  );
});

test('88: 不正なカーソルは 400 になる', async (t) => {
  const ctx = await setupNotifications(3);
  t.after(() => ctx.server.close());
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/notifications?cursor=bogus`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  assert.equal(res.status, 400);
});

test('88: カーソル未対応のアダプタではカーソル指定が 400 になる', async (t) => {
  const ctx = await setupNotifications(3);
  t.after(() => ctx.server.close());
  ctx.db.supportsNotificationCursor = false;
  const first = await get(ctx.server, '/notifications?limit=2', ctx.token);
  assert.equal(first.notifications.length, 2);
  const res = await fetch(`http://127.0.0.1:${ctx.server.address().port}/notifications?limit=2&cursor=${encodeURIComponent('notif1.aaaaaaaaaaaaaaaa')}`, {
    headers: { authorization: `Bearer ${ctx.token}` },
  });
  assert.equal(res.status, 400);
});

test('88: Postgres の通知取得はカーソルと since を WHERE へ入れる', async () => {
  const adapter = new PostgresAdapter({});
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      // SET LOCAL などの付随クエリは記録しない。
      if (String(sql).includes('WITH top_ids')) calls.push({ sql: String(sql), params });
      return { rows: [], rowCount: 0 };
    },
  };
  adapter._withTransaction = async (fn) => fn(adapter.pool);
  await adapter.getNotifications(42, 50, 0, {
    cursor: { createdAt: '2026-01-02T00:00:00.000Z', id: 123 },
    since: '2026-01-01T00:00:00.000Z',
  });
  assert.equal(calls.length, 1);
  const { sql, params } = calls[0];
  assert.ok(sql.includes('(n.created_at, n.id) < ($'), sql);
  assert.ok(sql.includes('n.created_at > $'), sql);
  // カーソル指定時は OFFSET が 0 になる。
  assert.equal(params[params.length - 1], 0);
  assert.equal(params[params.length - 2], 50);
  calls.length = 0;
  await adapter.getNotifications(42, 50, 2000, {});
  assert.equal(calls.length, 1);
  assert.ok(!calls[0].sql.includes('(n.created_at, n.id) < ('), calls[0].sql);
  assert.equal(calls[0].params[calls[0].params.length - 1], 2000);
});

// --- 89: タイムライン候補のブロック除外 ---

test('89: ブロック著者の投稿が多いタイムラインでも1回の候補取得で表示に届く', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer89' });
  const blocked = await db.createUser({ name: 'blocked89' });
  const visible = await db.createUser({ name: 'visible89' });
  await db.toggleBlock(viewer.id, blocked.id);
  const visibleIds = [];
  for (let i = 0; i < 35; i += 1) {
    const post = await db.createPost({ userId: visible.id, announcement: true, content: `v${i}`, createdAt: new Date(BASE_TIME + i * 1000) });
    visibleIds.push(post.id);
  }
  for (let i = 0; i < 2000; i += 1) {
    await db.createPost({ userId: blocked.id, announcement: true, content: `b${i}`, createdAt: new Date(BASE_TIME + 100000 + i * 1000) });
  }
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const fetches = countCalls(db, 'getTimelinePostIds');
  const server = await startApp(db);
  t.after(() => server.close());
  const page1 = await get(server, '/posts/page?mode=timeline&tab=announce&limit=30', session.token);
  assert.equal(page1.posts.length, 30);
  assert.equal(fetches.calls, 1, '候補取得は1回で済むこと');
  assert.ok(page1.posts.every((p) => p.author && Number(p.author.id) === visible.id));
  const page2 = await get(server, `/posts/page?mode=timeline&tab=announce&limit=30&cursor=${encodeURIComponent(page1.next_cursor)}`, session.token);
  assert.equal(page2.posts.length, 5);
  const seen = [...page1.posts, ...page2.posts].map((p) => Number(p.id));
  assert.deepEqual(new Set(seen), new Set(visibleIds));
});

test('89: ミュート著者も候補の段階で除かれる', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer89m' });
  const muted = await db.createUser({ name: 'muted89' });
  const visible = await db.createUser({ name: 'visible89m' });
  await db.toggleMute(viewer.id, muted.id);
  for (let i = 0; i < 10; i += 1) {
    await db.createPost({ userId: visible.id, announcement: true, content: `v${i}`, createdAt: new Date(BASE_TIME + i * 1000) });
  }
  for (let i = 0; i < 500; i += 1) {
    await db.createPost({ userId: muted.id, announcement: true, content: `m${i}`, createdAt: new Date(BASE_TIME + 100000 + i * 1000) });
  }
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const fetches = countCalls(db, 'getTimelinePostIds');
  const server = await startApp(db);
  t.after(() => server.close());
  const page = await get(server, '/posts/page?mode=timeline&tab=announce&limit=30', session.token);
  assert.equal(page.posts.length, 10);
  assert.equal(fetches.calls, 1);
});

test('89: Postgres のタイムライン取得はブロック著者を候補クエリで除く', async () => {
  const adapter = new PostgresAdapter({});
  adapter._blockCache = new Map([[7, { blocks: new Set([11, 13]), expiresAt: Date.now() + 60000 }]]);
  adapter._muteCache = new Map([[7, { mutes: new Set([17]), expiresAt: Date.now() + 60000 }]]);
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params: params || [] });
      if (String(sql).includes('FROM follows')) {
        return { rows: [{ author_id: 11 }, { author_id: 13 }, { author_id: 19 }], rowCount: 3 };
      }
      return { rows: [], rowCount: 0 };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  // tab=announce: お知らせに除外が入る。
  await adapter.getTimelinePostIds({ tab: 'announce', viewerId: 7, limit: 30 });
  assert.ok(calls.length >= 1);
  const allSql = calls.map((c) => c.sql).join('\n');
  const exclusions = allSql.match(/user_id <> ALL\(\$\d+::int\[\]\)/g) || [];
  assert.equal(exclusions.length, 1, 'お知らせ候補に除外があること');
  assert.ok(allSql.includes('announcement = TRUE'));
  const exclusionPlaceholder = /\$(\d+)::int\[\]/.exec(allSql);
  assert.ok(exclusionPlaceholder, '除外著者は配列パラメータで渡される');
  assert.deepEqual(calls[0].params[Number(exclusionPlaceholder[1]) - 1], [11, 13, 17]);
  calls.length = 0;
  // tab=following: 除外著者は著者一覧から落ちる。
  await adapter.getTimelinePostIds({ tab: 'following', viewerId: 7, limit: 30 });
  const followCall = calls.find((c) => c.sql.includes('unnest($1'));
  assert.ok(followCall, 'フォロー著者の取得があること');
  assert.deepEqual(followCall.params[0], [19]);
});

// --- 80: スレッド先祖取得 ---

test('80: 深いスレッドの先祖は一括参照で辿り、内容は従来どおり', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author80' });
  let parentId = null;
  let leafId = null;
  for (let i = 0; i < 21; i += 1) {
    const post = await db.createPost({ userId: author.id, content: `c${i}`, replyTo: parentId, createdAt: new Date(BASE_TIME + i * 1000) });
    parentId = post.id;
    leafId = post.id;
  }
  const byId = countCalls(db, 'getPostById');
  const byRefs = countCalls(db, 'getPostReferencesByIds');
  const server = await startApp(db);
  t.after(() => server.close());
  const thread = await get(server, `/posts/${leafId}/thread?limit=50`);
  assert.equal(thread.ancestors.length, 20);
  assert.deepEqual(thread.ancestors.map((p) => Number(p.id)), Array.from({ length: 20 }, (_, i) => i + 1));
  assert.equal(byId.calls, 1, '先祖の取得で getPostById は使わないこと（ルートの1回だけ）');
  assert.ok(byRefs.calls >= 1 && byRefs.calls <= 5, `一括参照は数回で済むこと (actual: ${byRefs.calls})`);
});

test('80: 途中で欠けた先祖チェーンは欠けたところで止まる', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author80b' });
  let parentId = null;
  const ids = [];
  for (let i = 0; i < 6; i += 1) {
    const post = await db.createPost({ userId: author.id, content: `c${i}`, replyTo: parentId, createdAt: new Date(BASE_TIME + i * 1000) });
    ids.push(post.id);
    parentId = post.id;
  }
  db.posts.delete(ids[2]);
  const server = await startApp(db);
  t.after(() => server.close());
  const thread = await get(server, `/posts/${ids[5]}/thread?limit=50`);
  assert.deepEqual(thread.ancestors.map((p) => Number(p.id)), [ids[3], ids[4]]);
});

test('80: 先祖が50件を超えるスレッドは50件で止まる', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author80c' });
  let parentId = null;
  let leafId = null;
  for (let i = 0; i < 61; i += 1) {
    const post = await db.createPost({ userId: author.id, content: `c${i}`, replyTo: parentId, createdAt: new Date(BASE_TIME + i * 1000) });
    parentId = post.id;
    leafId = post.id;
  }
  const server = await startApp(db);
  t.after(() => server.close());
  const thread = await get(server, `/posts/${leafId}/thread?limit=50`);
  assert.equal(thread.ancestors.length, 50);
  assert.deepEqual(thread.ancestors.map((p) => Number(p.id)), Array.from({ length: 50 }, (_, i) => i + 11));
});

test('107: Postgres のおすすめ候補取得は鍵・検索除外著者を候補クエリで除く', async () => {
  const adapter = new PostgresAdapter({});
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params: params || [] });
      return { rows: [], rowCount: 0 };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  // 親和度チャンネルを走らせるためキーワード親和性を用意する。
  const Cache = require('../utils/RefreshAheadCache');
  adapter._affinityCache = new Cache({freshMs:60000,staleMs:60000});
  await adapter._affinityCache.get(7,()=>({rows:[{keyword:'猫',score:5,updated_at:new Date()}]}));
  const page = await adapter.getRecommendedPostIds({ viewerId: 7, limit: 30 });
  assert.deepEqual(page.ids, []);
  // 主窓と親和度チャンネルは users 結合＋フォロー有無で可視性を絞る。
  const visibilityCalls = calls.filter((c) => c.sql.includes('LEFT JOIN users u ON u.id = p.user_id')
    && c.sql.includes('f.follower_id = $1'));
  assert.equal(visibilityCalls.length, 2, '主窓と親和度チャンネルの2クエリに可視性除外があること');
  for (const c of visibilityCalls) {
    assert.equal(c.params[0], 7, '$1 が閲覧者 ID であること');
    assert.ok(c.sql.includes('COALESCE(u.shadow, false)'), '検索除外著者を除くこと');
    assert.ok(c.sql.includes('COALESCE(p.lock, false)'), '鍵投稿を除くこと');
    assert.ok(c.sql.includes("(u.settings ->> 'lock')::boolean"), '鍵著者を除くこと');
  }
  // ゲストはフォロー判定なしで鍵・検索除外を除く。
  calls.length = 0;
  await adapter.getRecommendedPostIds({ viewerId: null, limit: 30 });
  const guestCalls = calls.filter((c) => c.sql.includes('LEFT JOIN users u ON u.id = p.user_id'));
  assert.ok(guestCalls.length >= 1, 'ゲストの候補クエリにも可視性除外があること');
  for (const c of guestCalls) {
    assert.ok(!c.sql.includes('f.follower_id'), 'ゲストの候補クエリにフォロー判定はないこと');
    assert.ok(c.sql.includes('COALESCE(u.shadow, false)'), 'ゲストも検索除外著者を除くこと');
  }
});
