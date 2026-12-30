'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const ConnectionManager = require('./ConnectionManager');

function fakeSocket() {
  return {
    readyState: 1,
    bufferedAmount: 0,
    sent: [],
    send(message) { this.sent.push(message); },
    terminate() {},
  };
}

test('認証単位の上限では同じ認証の最古の接続と購読だけを外す', () => {
  const manager = new ConnectionManager();
  manager.maxConnectionsPerUser = 2;
  const groupId = '123e4567-e89b-42d3-a456-426614174002';
  const spaceId = '123e4567-e89b-42d3-a456-426614174003';
  const channelId = '123e4567-e89b-42d3-a456-426614174004';
  const closed = [];
  const session = fakeSocket();
  const otherApp = fakeSocket();
  const first = fakeSocket();
  const second = fakeSocket();
  const third = fakeSocket();
  first.close = (code) => { closed.push(code); };

  manager.register(1, session);
  manager.register(1, otherApp, 'app:2', { tokenType: 'app' });
  manager.register(1, first, 'app:1', { tokenType: 'app' });
  manager.register(1, second, 'app:1', { tokenType: 'app' });
  manager.setPostSubscriptions(1, first, [42]);
  manager.subscribeTimeline(1, first, `group:${groupId}`);
  manager.subscribeToSpace(1, spaceId);
  manager.joinSpaceVoice(1, spaceId, channelId, first);
  manager.joinConnect(1, 'test-instance', first);

  manager.register(1, third, 'app:1', { tokenType: 'app' });
  assert.deepEqual(closed, [1008]);
  assert.deepEqual([...manager.connectionsByUser.get(1)], [session, otherApp, second, third]);
  assert.equal(manager.socketsByPostId.has(42), false);
  assert.equal(manager.socketsByTimelineStream.has(`group:${groupId}`), false);
  assert.deepEqual(manager.getSpaceVoiceRoster(spaceId, channelId), []);
  assert.deepEqual(manager.getConnectRoster('test-instance'), []);
  assert.deepEqual([...manager.spaceSubscriptionsByUser.get(1)], [spaceId]);

  manager.unregister(1, second);
  const fourth = fakeSocket();
  manager.register(1, fourth, 'app:1', { tokenType: 'app' });
  assert.deepEqual([...manager.connectionsByUser.get(1)], [session, otherApp, third, fourth]);
});

test('本人の接続確認は別の認証のソケットを読み取らない', () => {
  const manager = new ConnectionManager();
  let appChecks = 0;
  for (let index = 0; index < 100; index += 1) {
    const socket = fakeSocket();
    Object.defineProperty(socket, 'readyState', {
      get() { appChecks += 1; return 1; },
    });
    manager.register(1, socket, `app:${index}`, { tokenType: 'app' });
  }
  const session = fakeSocket();
  manager.register(1, session, 'session');
  assert.equal(manager.hasActiveSessionConnection(1), true);
  session.readyState = 3;
  assert.equal(manager.hasActiveSessionConnection(1), false);
  assert.equal(manager.connectionsByUser.get(1).size, 100);
  assert.equal(appChecks, 0);
});

test('ハートビートは途中の接続を外しても残りの接続を確認する', (t) => {
  const manager = new ConnectionManager();
  let heartbeat;
  t.mock.method(globalThis, 'setInterval', (callback) => {
    heartbeat = callback;
    return { unref() {} };
  });
  const events = [];
  const closed = fakeSocket();
  const live = fakeSocket();
  const failed = fakeSocket();
  const last = fakeSocket();
  closed.terminate = () => events.push('closed');
  live.ping = () => events.push('live');
  failed.ping = () => { throw new Error('ping failed'); };
  failed.terminate = () => events.push('failed');
  last.ping = () => events.push('last');
  for (const socket of [closed, live, failed, last]) manager.register(1, socket);
  closed.readyState = 3;

  manager.startHeartbeat();
  heartbeat();
  assert.deepEqual(events, ['closed', 'live', 'failed', 'last']);
  assert.deepEqual([...manager.connectionsByUser.get(1)], [live, last]);
});

test('broadcastToSpace はメンバーが200人を超えても全員へ配信する', async () => {
  const manager = new ConnectionManager();
  const memberCount = 250;
  const members = Array.from({ length: memberCount }, (_, i) => ({ userId: i + 1 }));
  const sockets = new Map();
  for (const member of members) {
    const socket = fakeSocket();
    sockets.set(member.userId, socket);
    manager.register(member.userId, socket);
  }
  const dbAdapter = {
    async listSpaceMembers(spaceId, { limit = 100, offset = 0 } = {}) {
      const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 200));
      return members.slice(offset, offset + safeLimit);
    },
  };
  const delivered = await manager.broadcastToSpace('space-1', dbAdapter, { type: 'space_member_left' });
  assert.equal(delivered, memberCount);
  for (const member of members) {
    assert.equal(sockets.get(member.userId).sent.length, 1);
  }
});

test('unregister は残っている接続のスペース購読を消さず、最後の切断で消す', () => {
  const manager = new ConnectionManager();
  const socketA = fakeSocket();
  const socketB = fakeSocket();
  manager.register(7, socketA);
  manager.register(7, socketB);
  manager.subscribeToSpace(7, '123e4567-e89b-42d3-a456-426614174000');

  manager.unregister(7, socketA);
  assert.deepEqual([...(manager.spaceSubscriptionsByUser.get(7) || [])], ['123e4567-e89b-42d3-a456-426614174000']);

  manager.unregister(7, socketB);
  assert.equal(manager.spaceSubscriptionsByUser.has(7), false);
});

test('revalidateGroupStreamSubscriptions は参加状態を失った接続のグループ購読だけを外す', async () => {
  const manager = new ConnectionManager();
  const activeSocket = fakeSocket();
  const bannedSocket = fakeSocket();
  const leftSocket = fakeSocket();
  manager.register(11, activeSocket);
  manager.register(12, bannedSocket);
  manager.register(13, leftSocket);
  manager.subscribeTimeline(11, activeSocket, 'group:123e4567-e89b-42d3-a456-426614174002');
  manager.subscribeTimeline(12, bannedSocket, 'group:123e4567-e89b-42d3-a456-426614174002');
  manager.subscribeTimeline(13, leftSocket, 'group:123e4567-e89b-42d3-a456-426614174002');
  const statuses = new Map([[11, 'active'], [12, 'banned'], [13, 'pending']]);
  const dbAdapter = {
    async getGroupMembership(groupId, userId) {
      assert.equal(groupId, '123e4567-e89b-42d3-a456-426614174002');
      const status = statuses.get(userId);
      return status ? { status } : null;
    },
  };

  const removed = await manager.revalidateGroupStreamSubscriptions('123e4567-e89b-42d3-a456-426614174002', dbAdapter);
  assert.equal(removed, 2);

  const delivered = await manager.publishPostToGroupStream('123e4567-e89b-42d3-a456-426614174002', 99, { id: 42 });
  assert.equal(delivered, 1);
  assert.equal(activeSocket.sent.length, 1);
  assert.equal(bannedSocket.sent.length, 0);
  assert.equal(leftSocket.sent.length, 0);
});

test('revalidateGroupStreamSubscriptions はグループが消えた場合に全員の購読を外す', async () => {
  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(11, socket);
  manager.subscribeTimeline(11, socket, 'group:123e4567-e89b-42d3-a456-426614174002');
  const dbAdapter = { async getGroupMembership() { return null; } };

  const removed = await manager.revalidateGroupStreamSubscriptions('123e4567-e89b-42d3-a456-426614174002', dbAdapter);
  assert.equal(removed, 1);
  assert.equal(await manager.publishPostToGroupStream('123e4567-e89b-42d3-a456-426614174002', 99, { id: 42 }), 0);
  assert.equal(socket.sent.length, 0);
});

function timelineSetup(authorSettings = {}) {
  const manager = new ConnectionManager();
  const follows = new Set(['2:1', '1:2', '3:1', '5:1']);
  const users = new Map([1, 2, 3, 4, 5].map((id) => [
    id,
    { id, block: [], settings: id === 1 ? authorSettings : {} },
  ]));
  const dbAdapter = {
    async getFollowRelationshipSnapshot(viewerId, candidateIds) {
      const followingIds = [];
      const followerIds = [];
      for (const candidateId of candidateIds) {
        if (follows.has(`${viewerId}:${candidateId}`)) followingIds.push(candidateId);
        if (follows.has(`${candidateId}:${viewerId}`)) followerIds.push(candidateId);
      }
      return { followingIds, followerIds };
    },
    async getUsersByIds(ids) { return ids.map((id) => users.get(id)).filter(Boolean); },
    async getUserById(id) { return users.get(id) || null; },
    async getUserRecommendationProfile(userId) {
      return { follows: userId === 5 ? [1] : [], affinities: [], genreAffinities: [], blockedAuthors: [] };
    },
  };
  const sockets = {};
  const subscribe = (userId, stream) => {
    const socket = fakeSocket();
    manager.register(userId, socket);
    manager.subscribeTimeline(userId, socket, stream);
    sockets[userId] = socket;
  };
  subscribe(2, 'following');
  subscribe(3, 'following');
  subscribe(4, 'all');
  subscribe(5, 'foryou');
  return { manager, dbAdapter, sockets };
}

test('鍵ポストの合図は相互フォロワーにだけ届き、foryou には届かない', async () => {
  const { manager, dbAdapter, sockets } = timelineSetup();
  const post = { id: 100, userId: 1, lock: true };
  assert.equal(await manager.publishPostToFollowers(1, dbAdapter, post), 1);
  assert.equal(await manager.publishPostToForyouStream(1, dbAdapter, post), 0);
  assert.equal(sockets[2].sent.length, 1);
  assert.equal(sockets[3].sent.length, 0);
  assert.equal(sockets[4].sent.length, 0);
  assert.equal(sockets[5].sent.length, 0);
});

test('著者設定が鍵のポストも合図は相互フォロワーにだけ届く', async () => {
  const { manager, dbAdapter, sockets } = timelineSetup({ lock: true });
  const post = { id: 101, userId: 1, lock: false };
  assert.equal(await manager.publishPostToFollowers(1, dbAdapter, post), 1);
  assert.equal(sockets[2].sent.length, 1);
  assert.equal(sockets[3].sent.length, 0);
  assert.equal(sockets[4].sent.length, 0);
});

test('鍵ポストは複数接続の購読者にもフォロー関係の一括取得1回で配信する', async () => {
  const { manager, dbAdapter, sockets } = timelineSetup();
  const allowedApp = fakeSocket();
  const deniedApp = fakeSocket();
  manager.register(2, allowedApp, 'app:1', { tokenType: 'app', scopes: ['posts:read'] });
  manager.register(2, deniedApp, 'app:2', { tokenType: 'app', scopes: ['profile:read'] });
  manager.subscribeTimeline(2, allowedApp, 'following');
  manager.subscribeTimeline(2, deniedApp, 'following');

  const reads = [];
  const getSnapshot = dbAdapter.getFollowRelationshipSnapshot.bind(dbAdapter);
  dbAdapter.getFollowRelationshipSnapshot = async (authorId, candidateIds) => {
    reads.push([authorId, candidateIds]);
    return getSnapshot(authorId, candidateIds);
  };
  assert.equal(await manager.publishPostToFollowers(1, dbAdapter, { id: 105, userId: 1, lock: true }), 2);
  assert.deepEqual(reads, [[1, [2, 3]]]);
  assert.deepEqual(allowedApp.sent, sockets[2].sent);
  assert.equal(deniedApp.sent.length, 0);
  assert.equal(sockets[3].sent.length, 0);
});

test('フォロー関係の取得中に購読を解除した接続には合図を送らない', async () => {
  const { manager, dbAdapter, sockets } = timelineSetup();
  const getSnapshot = dbAdapter.getFollowRelationshipSnapshot.bind(dbAdapter);
  dbAdapter.getFollowRelationshipSnapshot = async (...args) => {
    manager.unsubscribeTimeline(sockets[2], 'following');
    return getSnapshot(...args);
  };
  assert.equal(await manager.publishPostToFollowers(1, dbAdapter, { id: 105, userId: 1 }), 1);
  assert.equal(sockets[2].sent.length, 0);
  assert.equal(sockets[3].sent.length, 1);
});

test('グループ購読の見直しは複数接続があっても利用者単位で資格を取得する', async () => {
  const manager = new ConnectionManager();
  const groupId = '123e4567-e89b-42d3-a456-426614174002';
  const stream = `group:${groupId}`;
  const member = fakeSocket();
  manager.register(1, member);
  manager.subscribeTimeline(1, member, stream);
  for (const userId of [2, 3]) {
    for (let i = 0; i < 10; i += 1) {
      const socket = fakeSocket();
      manager.register(userId, socket);
      manager.subscribeTimeline(userId, socket, stream);
    }
  }
  const reads = [];
  const db = {
    async getGroupMembership(id, userId) {
      assert.equal(id, groupId);
      reads.push(userId);
      if (userId === 3) throw new Error('lookup failed');
      return { status: userId === 1 ? 'active' : 'pending' };
    },
  };

  assert.equal(await manager.revalidateGroupStreamSubscriptions(groupId, db), 20);
  assert.deepEqual(reads, [1, 2, 3]);
  assert.deepEqual([...manager.socketsByTimelineStream.get(stream)], [member]);
});

test('公開ポストの合図はフォロー・おすすめへ届き、廃止したallには届かない', async () => {
  const { manager, dbAdapter, sockets } = timelineSetup();
  const post = { id: 102, userId: 1, lock: false };
  assert.equal(await manager.publishPostToFollowers(1, dbAdapter, post), 2);
  assert.equal(await manager.publishPostToForyouStream(1, dbAdapter, post), 1);
  for (const userId of [2, 3, 5]) assert.equal(sockets[userId].sent.length, 1);
  assert.equal(sockets[4].sent.length, 0);
  assert.equal(manager.socketsByTimelineStream.has('all'), false);
});

test('unregister で空になったボイスロスターはエントリごと消える', () => {
  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(7, socket);
  manager.joinSpaceVoice(7, '123e4567-e89b-42d3-a456-426614174000', '123e4567-e89b-42d3-a456-426614174001', socket);
  assert.equal(manager.spaceVoiceRosters.has('123e4567-e89b-42d3-a456-426614174000:123e4567-e89b-42d3-a456-426614174001'), true);
  manager.unregister(7, socket);
  assert.equal(manager.spaceVoiceRosters.has('123e4567-e89b-42d3-a456-426614174000:123e4567-e89b-42d3-a456-426614174001'), false);
});

test('購読見直しは索引済みの無関係なポストを DB へ要求せず、判定結果は従来どおり', async () => {
  const manager = new ConnectionManager();
  const posts = new Map([
    [1, { id: 1, userId: 10, groupId: null, lock: false }],
    [2, { id: 2, userId: 20, groupId: null, lock: false }],
    [3, { id: 3, userId: 20, groupId: 'g1', lock: false }],
    [4, { id: 4, userId: 30, groupId: 'g1', lock: false }],
  ]);
  const users = new Map([
    [10, { id: 10, settings: {}, block: [] }],
    [20, { id: 20, settings: { lock: true }, block: [] }],
    [30, { id: 30, settings: {}, block: [] }],
    [99, { id: 99, settings: {}, block: [] }],
  ]);
  let requestedIds = 0;
  const dbAdapter = {
    async getPostsByIds(ids) {
      requestedIds += ids.length;
      return ids.map((id) => posts.get(Number(id))).filter(Boolean);
    },
    async getUsersByIds(ids) { return ids.map((id) => users.get(Number(id))).filter(Boolean); },
    async getUserById(id) { return users.get(Number(id)) || null; },
    async getFollowRelationshipSnapshot() { return { followingIds: [], followerIds: [] }; },
    async getUserGroupIds() { return ['g1']; },
  };
  const socket = fakeSocket();
  manager.register(99, socket);
  manager.setPostSubscriptions(99, socket, [1, 2, 3, 4]);

  // 鍵設定の著者 20 のポストは、相互フォローでない閲覧者の購読が外れる。
  // 公開著者 10 のポストは残る。
  const removed = await manager.revalidateAuthorPostSubscriptions(20, dbAdapter);
  assert.equal(removed, 1);
  assert.equal(manager.socketsByPostId.has(2), false);
  assert.equal(manager.socketsByPostId.has(1), true);
  assert.equal(manager.socketsByPostId.has(3), true);

  // 索引が行き渡った後は、無関係な著者・グループの見直しで DB へ要求しない。
  requestedIds = 0;
  assert.equal(await manager.revalidateAuthorPostSubscriptions(777, dbAdapter), 0);
  assert.equal(requestedIds, 0);
  assert.deepEqual(await manager.getSubscribedGroupPostIds('g2', dbAdapter), []);
  assert.equal(requestedIds, 0);

  // 対象グループのポストは従来どおり返る。
  assert.deepEqual(await manager.getSubscribedGroupPostIds('g1', dbAdapter), [3, 4]);

  // 購読が無くなったポストは索引からも消え、再購読後は再び取得対象になる。
  manager.setPostSubscriptions(99, socket, [1]);
  assert.equal(manager.postMetaById.has(3), false);
  manager.setPostSubscriptions(99, socket, [1, 3]);
  requestedIds = 0;
  assert.deepEqual(await manager.getSubscribedGroupPostIds('g1', dbAdapter), [3]);
  assert.equal(requestedIds, 1);
});

test('購読の判定と登録の間に表示できなくなったポストは見直しで外れる', async () => {
  const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const viewer = await db.createUser({ name: 'viewer' });
  const post = await db.createPost({ userId: author.id, content: 'hello' });

  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(viewer.id, socket);
  // 判定時は表示できたポストを登録する。
  manager.setPostSubscriptions(viewer.id, socket, [post.id]);
  assert.ok(manager.socketsByPostId.get(Number(post.id))?.has(socket), '登録直後は購読がある');

  // 登録の直後に投稿者が閲覧者をブロックし、表示できなくなる。
  await db.toggleBlock(author.id, viewer.id);

  // 見直しを呼ばなければ購読は残ったままになる（競合の窓）。
  assert.ok(manager.socketsByPostId.get(Number(post.id))?.has(socket), '見直し前は購読が残っている');

  const removed = await manager.revalidatePostSubscriptions(post.id, db);
  assert.equal(removed, 1, '見直しで購読が外れる');
  assert.equal(manager.socketsByPostId.has(Number(post.id)), false, '購読が消えている');
});

test('フォロータイムラインの合図は遮断した相手のインポスター人格にも届かない', async () => {
  const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const parent = await db.createUser({ name: 'parent' });
  const imposter = await db.createUser({
    name: 'imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [] } },
  });
  const normal = await db.createUser({ name: 'normal' });
  // 著者は親を遮断している。インポスター人格は親と同一人物として扱う。
  await db.toggleBlock(author.id, parent.id);

  const manager = new ConnectionManager();
  const sockets = {};
  for (const user of [imposter, normal]) {
    const socket = fakeSocket();
    manager.register(user.id, socket);
    await db.toggleFollow(user.id, author.id);
    manager.subscribeTimeline(user.id, socket, 'following');
    sockets[user.id] = socket;
  }
  const post = await db.createPost({ userId: author.id, content: 'hello' });

  const delivered = await manager.publishPostToFollowers(author.id, db, post);
  assert.equal(delivered, 1, '通常の受信者にだけ届く');
  assert.equal(sockets[imposter.id].sent.length, 0, '遮断した相手の人格には届かない');
  assert.equal(sockets[normal.id].sent.length, 1, '通常の受信者には届く');
});

test('グループ配信は著者を遮断・ミュートしている相手に届かない', async () => {
  const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
  const db = new InMemoryAdapter();
  const groupId = '123e4567-e89b-42d3-a456-426614174003';
  const author = await db.createUser({ name: 'author' });
  const blocker = await db.createUser({ name: 'blocker' });
  const muter = await db.createUser({ name: 'muter' });
  const normal = await db.createUser({ name: 'normal' });
  await db.toggleBlock(blocker.id, author.id);
  await db.toggleMute(muter.id, author.id);

  const manager = new ConnectionManager();
  const sockets = {};
  for (const user of [blocker, muter, normal]) {
    const socket = fakeSocket();
    manager.register(user.id, socket);
    manager.subscribeTimeline(user.id, socket, `group:${groupId}`);
    sockets[user.id] = socket;
  }
  const post = await db.createPost({ userId: author.id, content: 'hello' });

  const delivered = await manager.publishPostToGroupStream(groupId, author.id, post, db);
  assert.equal(delivered, 1, '通常の受信者にだけ届く');
  assert.equal(sockets[blocker.id].sent.length, 0, '著者を遮断している相手には届かない');
  assert.equal(sockets[muter.id].sent.length, 0, '著者をミュートしている相手には届かない');
  assert.equal(sockets[normal.id].sent.length, 1, '通常の受信者には届く');
});

test('返信の合図は親ポストの購読者のうち著者を遮断・ミュートしている相手に届かない', async () => {
  const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const parentAuthor = await db.createUser({ name: 'parentAuthor' });
  const blocker = await db.createUser({ name: 'blocker' });
  const muter = await db.createUser({ name: 'muter' });
  const normal = await db.createUser({ name: 'normal' });
  await db.toggleBlock(blocker.id, author.id);
  await db.toggleMute(muter.id, author.id);

  const manager = new ConnectionManager();
  const parent = await db.createPost({ userId: parentAuthor.id, content: 'parent' });
  const sockets = {};
  for (const user of [blocker, muter, normal]) {
    const socket = fakeSocket();
    manager.register(user.id, socket);
    manager.setPostSubscriptions(user.id, socket, [parent.id]);
    sockets[user.id] = socket;
  }
  const reply = await db.createPost({ userId: author.id, content: 'reply', replyTo: parent.id });

  const delivered = await manager.publishPostReply(parent.id, reply, db);
  assert.equal(delivered, 1, '通常の受信者にだけ届く');
  assert.equal(sockets[blocker.id].sent.length, 0, '著者を遮断している相手には届かない');
  assert.equal(sockets[muter.id].sent.length, 0, '著者をミュートしている相手には届かない');
  assert.equal(sockets[normal.id].sent.length, 1, '通常の受信者には届く');
});

test('post_metrics はインプレッション平均と内訳と引用数を載せる', () => {
  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(99, socket);
  manager.setPostSubscriptions(99, socket, [42]);

  const delivered = manager.publishPostMetrics(42, {
    like_count: 3,
    impression_count: 10 / 3,
    impression_view_count: 5,
    impression_reaction_count: 3,
    impression_detail_count: 2,
    impression_raw_count: 12,
    quote_count: 1,
  });
  assert.equal(delivered, 1);
  assert.equal(socket.sent.length, 1);
  assert.deepEqual(JSON.parse(socket.sent[0]), {
    type: 'post_metrics',
    post_id: 42,
    like_count: 3,
    impression_count: 3.33,
    impression_view_count: 5,
    impression_reaction_count: 3,
    impression_detail_count: 2,
    impression_raw_count: 12,
    quote_count: 1,
  });
});

test('購読のないポストの配信では指標を読み取らない', () => {
  const manager = new ConnectionManager();
  let metricReads = 0;
  const metrics = new Proxy({ like_count: 1 }, {
    get(target, property) {
      metricReads += 1;
      return target[property];
    },
  });
  assert.equal(manager.publishPostMetrics(42, metrics), 0);
  assert.equal(metricReads, 0);
});

test('表示回数の配信は購読があるポストだけをまとめて取得する', async () => {
  const manager = new ConnectionManager();
  const member = fakeSocket();
  manager.register(1, member);
  manager.setPostSubscriptions(1, member, [42]);
  const denied = fakeSocket();
  manager.register(2, denied, 'app:1', { tokenType: 'app', scopes: ['profile:read'] });
  manager.setPostSubscriptions(2, denied, [42]);
  const allowed = fakeSocket();
  manager.register(3, allowed, 'app:2', { tokenType: 'app', scopes: ['read:posts'] });
  manager.setPostSubscriptions(3, allowed, [42]);
  const leaving = fakeSocket();
  manager.register(4, leaving);
  manager.setPostSubscriptions(4, leaving, [42]);
  const reads = [];
  const db = {
    async getPostMetricsBatch(ids) {
      reads.push(ids);
      manager.setPostSubscriptions(4, leaving, []);
      return ids.map((postId) => ({
        post_id: postId,
        impression_view_count: 10,
        impression_reaction_count: 2,
        impression_detail_count: 1,
        impression_raw_count: 99,
      }));
    },
  };
  await manager.publishRawImpressionMetrics(db, Array.from({ length: 100 }, (_, index) => index + 1));
  assert.deepEqual(reads, [[42]]);
  assert.deepEqual(member.sent.map(JSON.parse), [{
    type: 'post_metrics',
    post_id: 42,
    impression_count: 4.33,
    impression_view_count: 10,
    impression_reaction_count: 2,
    impression_detail_count: 1,
    impression_raw_count: 99,
  }]);
  assert.deepEqual(allowed.sent, member.sent);
  assert.deepEqual(denied.sent, []);
  assert.deepEqual(leaving.sent, []);
});

test('表示回数の個別取得も購読があるポストだけを読む', async () => {
  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(1, socket);
  manager.setPostSubscriptions(1, socket, [2, 101]);
  const reads = [];
  const db = {
    async getImpressionCounts(id) {
      reads.push(id);
      return { view: 1, reaction: 2, detail: 3, raw: 4 };
    },
  };
  await manager.publishRawImpressionMetrics(db, [1, 3]);
  assert.deepEqual(reads, []);
  await manager.publishRawImpressionMetrics(db, Array.from({ length: 101 }, (_, index) => index + 1));
  assert.deepEqual(reads, [2]);
  assert.deepEqual(socket.sent.map((value) => JSON.parse(value).post_id), [2]);
});

test('only subscribed editor connections receive the edit request ID', () => {
  const manager = new ConnectionManager();
  const writer = fakeSocket(), otherWriterTab = fakeSocket(), reader = fakeSocket(), notSubscribed = fakeSocket();
  manager.register(8, writer);
  manager.register(8, otherWriterTab);
  manager.register(9, reader);
  manager.register(8, notSubscribed);
  manager.setPostSubscriptions(8, writer, [42]);
  manager.setPostSubscriptions(8, otherWriterTab, [42]);
  manager.setPostSubscriptions(9, reader, [42]);
  const editRequestId = '72a08879-51c3-4800-89ab-031555780123';
  const base = { type: 'post_updated', post_id: 42 };
  assert.equal(manager.publishPostUpdated(42, { userId: 8, editRequestId }), 3);
  for (const socket of [writer, otherWriterTab]) {
    assert.deepEqual(JSON.parse(socket.sent[0]), { ...base, edit_request_id: editRequestId });
  }
  assert.deepEqual(JSON.parse(reader.sent[0]), base);
  assert.equal(notSubscribed.sent.length, 0);
  assert.equal(manager.publishPostUpdated(42), 3);
  for (const socket of [writer, otherWriterTab, reader]) assert.deepEqual(JSON.parse(socket.sent[1]), base);
});
