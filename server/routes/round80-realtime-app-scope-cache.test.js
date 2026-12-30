'use strict';

// 第80ラウンドC: 連携アプリのトークンは承認されたスコープの範囲でのみ
// リアルタイム配信を受けられる。スコープ外の接続が DM・通知・投稿の
// 合図を受け取ったり、本人の接続を追い出したり、プレゼンスや
// プッシュ抑止に使われたりしないことを確認する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const ConnectionManager = require('../services/realtime/ConnectionManager');

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    closed: false,
    send(message) { this.sent.push(JSON.parse(message)); },
    close() { this.closed = true; this.readyState = 3; },
    terminate() { this.readyState = 3; },
  };
}

function appPrincipal(scopes, id = 1) {
  return { tokenType: 'app', scopes, realtimeCredentialKey: `app-auth:${id}` };
}

test('スコープのないアプリ接続へ DM・通知・Connect のイベントを届けない', async () => {
  const manager = new ConnectionManager();
  const sessionSocket = fakeSocket();
  const appSocket = fakeSocket();
  const dmAppSocket = fakeSocket();
  manager.register(7, sessionSocket, 'session-hash', { tokenType: 'session' });
  manager.register(7, appSocket, 'app-auth:1', appPrincipal(['profile:read']));
  manager.register(7, dmAppSocket, 'app-auth:2', appPrincipal(['dm:read'], 2));

  manager.sendToUser(7, { type: 'dm_message', dm_id: '1', message: { content: 'secret' } });
  manager.sendToUser(7, { type: 'dm_unread_count', unread_count: 3 });
  manager.sendToUser(7, { type: 'notification_new', notification: { id: 1 }, unread_count: 1 });
  manager.sendToUser(7, { type: 'connect_invited', instance_id: 'x' });
  manager.sendToUser(7, { type: 'space_member_left', space_id: 's' });

  assert.deepEqual(sessionSocket.sent.map((event) => event.type), [
    'dm_message', 'dm_unread_count', 'notification_new', 'connect_invited', 'space_member_left',
  ]);
  assert.deepEqual(appSocket.sent, []);
  assert.deepEqual(dmAppSocket.sent.map((event) => event.type), ['dm_message', 'dm_unread_count']);
});

test('投稿・グループの合図は対応する読み取りスコープのあるアプリ接続にだけ届く', async () => {
  const manager = new ConnectionManager();
  const profileApp = fakeSocket();
  const postsApp = fakeSocket();
  manager.register(2, profileApp, 'app-auth:1', appPrincipal(['profile:read']));
  manager.register(3, postsApp, 'app-auth:2', appPrincipal(['posts:read'], 2));
  manager.subscribeTimeline(2, profileApp, 'following');
  manager.subscribeTimeline(3, postsApp, 'following');
  manager.setPostSubscriptions(2, profileApp, [42]);
  manager.setPostSubscriptions(3, postsApp, [42]);

  const dbAdapter = {
    async getUsersByIds(ids) { return ids.map((id) => ({ id, block: [], settings: {} })); },
    async getUserById(id) { return { id, block: [], settings: {} }; },
  };
  dbAdapter.getFollowRelationshipSnapshot = async () => ({ followerIds: [2, 3], followingIds: [] });
  await manager.publishPostToFollowers(9, dbAdapter, { id: 42 });
  manager.publishPostMetrics(42, { like_count: 1 });

  assert.deepEqual(profileApp.sent, []);
  assert.deepEqual(postsApp.sent.map((event) => event.type), ['timeline_post', 'post_metrics']);
});

test('アプリ接続の大量接続で本人のセッション接続を追い出さない', () => {
  const manager = new ConnectionManager();
  const sessionSocket = fakeSocket();
  manager.register(7, sessionSocket, 'session-hash', { tokenType: 'session' });
  for (let i = 0; i < 30; i += 1) {
    manager.register(7, fakeSocket(), 'app-auth:1', appPrincipal(['profile:read']));
  }
  assert.equal(sessionSocket.closed, false);
  assert.equal(sessionSocket.readyState, 1);
  // 同じアプリ同士では従来どおり上限で古い接続を閉じる。
  assert.equal(manager.connectionsByUser.get(7).size, 21);
});

test('アプリ接続だけではオンライン表示にも DM プッシュ抑止にもならない', () => {
  const manager = new ConnectionManager();
  const appSocket = fakeSocket();
  manager.register(7, appSocket, 'app-auth:1', appPrincipal(['profile:read']));

  assert.equal(manager.getPresenceStates([7], 60_000).get(7), 'offline');
  assert.equal(manager.hasActiveSessionConnection(7), false);
  assert.equal(manager.hasActiveConnection(7), true);

  const sessionSocket = fakeSocket();
  manager.register(7, sessionSocket, 'session-hash', { tokenType: 'session' });
  assert.equal(manager.getPresenceStates([7], 60_000).get(7), 'online');
  assert.equal(manager.hasActiveSessionConnection(7), true);
});

test('検索語のコロンでタイムラインキャッシュを取り違えない', async (t) => {
  const express = require('express');
  const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
  const postsRouter = require('./posts');
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  await db.createPost({ userId: author.id, content: 'zebra here' });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const { server, base } = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve({ server: s, base: `http://127.0.0.1:${s.address().port}` }));
  });
  t.after(() => server.close());

  const first = await fetch(`${base}/posts/page?mode=search&q=zebra&user_id=${encodeURIComponent('qq:')}`);
  assert.equal(first.status, 200);
  assert.equal((await first.json()).posts.length, 1);

  const second = await fetch(`${base}/posts/page?mode=search&q=${encodeURIComponent('zebra:qq')}`);
  assert.equal(second.status, 200);
  assert.equal((await second.json()).posts.length, 0);
});
