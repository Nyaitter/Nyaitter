'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { startScheduledPostPublisher } = require('./ScheduledPostPublisher');

test('予約投稿を公開すると作成日時は予約日時になる', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler' });
  const scheduledAt = '2030-05-01T12:00:00.000Z';
  const post = await db.createPost({ userId: author.id, content: 'scheduled body', announcement: true, scheduledAt });
  assert.equal(post.scheduledAt, scheduledAt);
  assert.notEqual(post.createdAt, scheduledAt);

  const published = await db.publishScheduledPost(post.id, '2030-05-01T12:05:00.000Z');
  assert.ok(published);
  assert.equal(published.scheduledAt, null);
  assert.equal(published.createdAt, scheduledAt);
});

test('公開された予約投稿はタイムラインで作成日時の位置に入る', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler4' });
  const first = await db.createPost({ userId: author.id, content: 'first body', announcement: true });
  const scheduled = await db.createPost({
    userId: author.id,
    content: 'scheduled body', announcement: true,
    scheduledAt: '2020-01-01T00:00:00.000Z',
  });
  const latest = await db.createPost({ userId: author.id, content: 'latest body', announcement: true });

  const published = await db.publishScheduledPost(scheduled.id, '2020-01-02T00:00:00.000Z');
  assert.ok(published);
  assert.deepEqual(db.postIdsNewest.map(Number), [Number(latest.id), Number(first.id), Number(scheduled.id)]);

  const page1 = await db.getTimelinePostIds({ tab: 'announce', limit: 1 });
  assert.deepEqual(page1.ids.map(Number), [Number(latest.id)]);
  const page2 = await db.getTimelinePostIds({ tab: 'announce', limit: 2, cursor: page1.next_cursor });
  assert.deepEqual(page2.ids.map(Number), [Number(first.id), Number(scheduled.id)]);
});

test('予約時刻が来ていない投稿は公開されない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler2' });
  const post = await db.createPost({
    userId: author.id,
    content: 'future body',
    scheduledAt: '2030-05-01T12:00:00.000Z',
  });
  const published = await db.publishScheduledPost(post.id, '2030-05-01T11:00:00.000Z');
  assert.equal(published, null);
});

test('発行前にグループから外れた著者の予約投稿は公開されず予約のまま残る', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler5' });
  const group = await db.createGroup({ name: 'g-sched', ownerId: author.id, hostId: author.id, visibility: 'private' });
  await db.createGroupMembership({ groupId: group.id, userId: author.id, role: 'member' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'group scheduled', groupId: group.id, scheduledAt });
  const memKey = [...db.groupMemberships.keys()].find((key) => {
    const membership = db.groupMemberships.get(key);
    return Number(membership.userId) === Number(author.id);
  });
  db.groupMemberships.delete(memKey);

  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  await publisher.run();
  publisher.stop();
  const stored = db.posts.get(Number(post.id));
  assert.equal(stored.scheduledAt, scheduledAt);
});

test('発行前に凍結された著者の予約投稿は公開されず、解凍後は公開される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler6' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'frozen scheduled', scheduledAt });
  db.users.get(Number(author.id)).freeze = '2030-01-01T00:00:00.000Z';

  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  await publisher.run();
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);

  db.users.get(Number(author.id)).freeze = null;
  await publisher.run();
  publisher.stop();
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, null);
});

test('発行スイープで公開された投稿も作成日時が予約日時になる', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler3' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'due body', scheduledAt });
  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  await publisher.run();
  publisher.stop();
  const stored = db.posts.get(Number(post.id));
  assert.equal(stored.scheduledAt, null);
  assert.equal(stored.createdAt, scheduledAt);
});

test('期限到来の取得に検証項目が含まれる場合は投稿を取り直さない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler7' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'due no refetch', scheduledAt });
  let getPostByIdCalls = 0;
  const original = db.getPostById.bind(db);
  db.getPostById = async (...args) => { getPostByIdCalls += 1; return original(...args); };
  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  await publisher.run();
  publisher.stop();
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, null);
  assert.equal(getPostByIdCalls, 0);
});

test('期限到来の取得がIDだけの場合は従来どおり投稿を取り直して検証する', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'scheduler8' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'due id only', scheduledAt });
  db.users.get(Number(author.id)).freeze = '2030-01-01T00:00:00.000Z';
  const originalDue = db.getDueScheduledPosts.bind(db);
  db.getDueScheduledPosts = async (...args) => (await originalDue(...args)).map((due) => ({ id: due.id }));
  let getPostByIdCalls = 0;
  const original = db.getPostById.bind(db);
  db.getPostById = async (...args) => { getPostByIdCalls += 1; return original(...args); };
  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  await publisher.run();
  publisher.stop();
  // 凍結中の著者の投稿は公開されず、検証のために取り直しが行われる。
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);
  assert.equal(getPostByIdCalls, 1);
});

test('発行前に返信先が見られなくなった予約返信は公開されない', async () => {
  const db = new InMemoryAdapter();
  const targetAuthor = await db.createUser({ name: 'sched-target-author' });
  const author = await db.createUser({ name: 'sched-reply-author' });
  const target = await db.createPost({ userId: targetAuthor.id, content: 'target' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'reply', replyTo: target.id, scheduledAt });
  db.posts.get(Number(target.id)).lock = true;
  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  await publisher.run();
  publisher.stop();
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);
});

test('発行前に返信制限が強まった予約返信は公開されない', async () => {
  const db = new InMemoryAdapter();
  const targetAuthor = await db.createUser({ name: 'sched-control-author' });
  const author = await db.createUser({ name: 'sched-control-replier' });
  const target = await db.createPost({ userId: targetAuthor.id, content: 'target' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'reply', replyTo: target.id, scheduledAt });
  const storedTarget = db.posts.get(Number(target.id));
  storedTarget.replyControl = 'mentioned';
  storedTarget.reply_control = 'mentioned';
  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  await publisher.run();
  publisher.stop();
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);
});

const SessionManager = require('./auth/SessionManager');

async function runPublisher(db) {
  const publisher = startScheduledPostPublisher(db, undefined, { autoStart: false, logger: { warn() {}, error() {} } });
  try { await publisher.run(); } finally { publisher.stop(); }
}

test('連携を解除したアプリの予約投稿は公開されず、再承認すれば公開される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'sched-app-owner' });
  const app = await db.createAuthorizedApp(
    author.id, 'app-96', 'hash-96', 'App 96', null, ['profile:read', 'posts:write'],
  );
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({
    userId: author.id, content: 'app scheduled', scheduledAt,
    scheduledOrigin: { kind: 'app', appId: 'app-96', appTokenHash: 'hash-96' },
  });
  assert.deepEqual(db.posts.get(Number(post.id)).scheduledOrigin, { kind: 'app', appId: 'app-96', appTokenHash: 'hash-96' });

  await db.deleteAuthorizedApp(app.id, author.id);
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);

  // 同じアプリを再承認すると、作り直された連携でも公開できる。
  await db.createAuthorizedApp(
    author.id, 'app-96', 'hash-96', 'App 96', null, ['profile:read', 'posts:write'],
  );
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, null);
});

test('スコープを外したアプリの予約投稿は公開されない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'sched-app-scope' });
  const app = await db.createAuthorizedApp(
    author.id, 'app-96-scope', 'hash-96-scope', 'App 96', null, ['profile:read', 'posts:write'],
  );
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({
    userId: author.id, content: 'app scheduled scope', scheduledAt,
    scheduledOrigin: { kind: 'app', appId: 'app-96-scope', appTokenHash: 'hash-96-scope' },
  });

  await db.updateAuthorizedAppScopes(app.id, author.id, ['profile:read']);
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);

  await db.updateAuthorizedAppScopes(app.id, author.id, ['profile:read', 'posts:write']);
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, null);
});

test('失効したBotトークンの予約投稿は公開されない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'sched-bot-owner' });
  const BotTokenManager = require('./auth/BotTokenManager');
  const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(author.id, { name: 'bot96' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({
    userId: author.id, content: 'bot scheduled', scheduledAt,
    scheduledOrigin: { kind: 'bot', botTokenId: bot.tokenId },
  });

  await db.revokeBotToken(author.id, bot.tokenId);
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);
});

test('出所の記録がない予約投稿は従来どおり公開される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'sched-legacy' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'legacy scheduled', scheduledAt });
  assert.equal(db.posts.get(Number(post.id)).scheduledOrigin, null);
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, null);
});

test('委譲が有効な予約投稿は発行される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author-origin' });
  const delegator = await db.createUser({ name: 'delegator-origin' });
  const sessions = new SessionManager({ dbAdapter: db });
  const session = await sessions.createSession(author.id, {});
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({
    userId: author.id, content: 'remembered scheduled', scheduledAt,
    scheduledOrigin: { byUserId: delegator.id, kind: 'remembered', sessionHash: SessionManager.hashToken(session.token) },
  });
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, null);
});

test('委譲元のセッションが無効化された予約投稿は発行されず予約のまま残る', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author-origin-dead' });
  const delegator = await db.createUser({ name: 'delegator-origin-dead' });
  const sessions = new SessionManager({ dbAdapter: db });
  const session = await sessions.createSession(author.id, {});
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({
    userId: author.id, content: 'remembered dead scheduled', scheduledAt,
    scheduledOrigin: { byUserId: delegator.id, kind: 'remembered', sessionHash: SessionManager.hashToken(session.token) },
  });
  await sessions.invalidateSession(author.id, session.token);
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);
});

test('なりすまし委譲は操作可能な間だけ発行され、操作不能になると止まる', async () => {
  const db = new InMemoryAdapter();
  const delegator = await db.createUser({ name: 'delegator-imposter' });
  const author = await db.createUser({
    name: 'author-imposter',
    settings: { imposter: { parent_id: delegator.id, members: [] } },
  });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const live = await db.createPost({
    userId: author.id, content: 'imposter live', scheduledAt,
    scheduledOrigin: { byUserId: delegator.id, kind: 'imposter' },
  });
  await runPublisher(db);
  assert.equal(db.posts.get(Number(live.id)).scheduledAt, null);

  db.users.get(Number(author.id)).settings = {};
  const dead = await db.createPost({
    userId: author.id, content: 'imposter dead', scheduledAt,
    scheduledOrigin: { byUserId: delegator.id, kind: 'imposter' },
  });
  await runPublisher(db);
  assert.equal(db.posts.get(Number(dead.id)).scheduledAt, scheduledAt);
});

test('委譲元が読めない予約投稿は発行されず予約のまま残る', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author-origin-unknown' });
  const delegator = await db.createUser({ name: 'delegator-origin-unknown' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({
    userId: author.id, content: 'unknown origin scheduled', scheduledAt,
    scheduledOrigin: { byUserId: delegator.id, kind: 'carrier-pigeon' },
  });
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);
});

test('委譲元がない従来の予約投稿は発行される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author-origin-legacy' });
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({ userId: author.id, content: 'legacy scheduled', scheduledAt });
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, null);
});

test('アプリと post_as_user を併用した予約投稿は両方の委譲が有効なときだけ公開される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author-combined' });
  const delegator = await db.createUser({ name: 'delegator-combined' });
  const app = await db.createAuthorizedApp(
    author.id, 'app-96', 'hash-96', 'App 96', null, ['profile:read', 'posts:write'],
  );
  const sessions = new SessionManager({ dbAdapter: db });
  const session = await sessions.createSession(author.id, {});
  const scheduledAt = new Date(Date.now() - 60 * 1000).toISOString();
  const post = await db.createPost({
    userId: author.id, content: 'combined scheduled', scheduledAt,
    scheduledOrigin: {
      kind: 'app', appId: 'app-96', appTokenHash: 'hash-96',
      postAsUser: { byUserId: delegator.id, kind: 'remembered', sessionHash: SessionManager.hashToken(session.token) },
    },
  });

  // アプリの連携を解除すると、post_as_user 側が有効でも公開されない。
  await db.deleteAuthorizedApp(app.id, author.id);
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, scheduledAt);

  // 再承認すれば公開される。
  await db.createAuthorizedApp(
    author.id, 'app-96', 'hash-96', 'App 96', null, ['profile:read', 'posts:write'],
  );
  await runPublisher(db);
  assert.equal(db.posts.get(Number(post.id)).scheduledAt, null);
});
