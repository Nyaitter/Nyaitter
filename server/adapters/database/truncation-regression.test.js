'use strict';

// 「完全な集合」として扱われる取得が件数上限で静かに切り捨てられないことの回帰テスト。
// 切り捨てがあると、配信先・可視性・メンバーシップ判定が本人の知らないところで欠ける。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const InMemoryAdapter = require('./InMemoryAdapter');
const { createPostVisibilityContext, canViewPostWithContext } = require('../../utils/postVisibility');

function pgAdapterWithChildren(childrenByParent) {
  const adapter = new PostgresAdapter({});
  adapter.pool = {
    async query(sql, params) {
      const text = String(sql);
      assert.ok(text.includes('reply_to'), 'walk 経路のクエリのはず: ' + sql);
      const rows = [];
      if (Array.isArray(params[0])) {
        const limit = Number(params[1]) || Infinity;
        for (const parentId of params[0]) {
          const children = [...(childrenByParent.get(Number(parentId)) || [])].sort((a, b) => a - b);
          for (const childId of children.slice(0, limit)) {
            rows.push({ reply_to: Number(parentId), id: childId });
          }
        }
      } else {
        const [, limit, offset] = params;
        const children = [...(childrenByParent.get(Number(params[0])) || [])].sort((a, b) => a - b);
        for (const childId of children.slice(offset, offset + limit)) rows.push({ id: childId });
      }
      return { rows };
    },
  };
  return adapter;
}

test('getThreadReplyPostIds は要求 limit が100を超えても全件返す', async () => {
  const flat = new Map([[1000, Array.from({ length: 150 }, (_, i) => 2000 + i)]]);
  const res = await pgAdapterWithChildren(flat).getThreadReplyPostIds(1000, 500, 0);
  assert.equal(res.ids.length, 150);
  assert.equal(res.has_more, false);
});

test('getThreadReplyPostIds は深さ10を超える返信も辿る', async () => {
  const chain = new Map();
  let parent = 3000;
  const expected = [];
  for (let i = 0; i < 15; i += 1) {
    const child = 4000 + i;
    chain.set(parent, [child]);
    expected.push(child);
    parent = child;
  }
  const res = await pgAdapterWithChildren(chain).getThreadReplyPostIds(3000, 500, 0);
  assert.deepEqual(res.ids, expected);
});

test('getUserBootstrapData / getUserAccountState のフォロー・いいね・スター取得に1000件上限が無い', async () => {
  const sentSql = [];
  const adapter = new PostgresAdapter({});
  adapter.pool = {
    async query(sql) {
      sentSql.push(String(sql));
      return {
        rows: [{
          follow_ids: [2], like_ids: [3], star_ids: [4], pinned_post_id: null,
          unread_notification_count: 0, group_badges: [], notifications: [],
          notification_users: [], notification_posts: [],
        }],
      };
    },
  };
  adapter.getNotifications = async () => [];
  adapter.getUnreadNotificationCount = async () => 0;
  adapter.getUsersGroupBadgesBatch = async () => new Map();
  await adapter.getUserAccountState(1);
  const bootstrap = await adapter.getUserBootstrapData(1, 200);
  assert.deepEqual(bootstrap.follow, [2]);
  assert.deepEqual(bootstrap.like, [3]);
  assert.deepEqual(bootstrap.star, [4]);
  assert.ok(sentSql.length >= 2);
  for (const sql of sentSql) {
    assert.ok(!sql.includes('LIMIT 1000'), 'recent_* サブクエリに LIMIT 1000 が残っている');
  }
});

test('getUserRecommendationProfile のフォローは500件で切り捨てない', async () => {
  const ALL_FOLLOWS_DESC = Array.from({ length: 600 }, (_, i) => 601 - i);
  const adapter = new PostgresAdapter({});
  adapter.pool = {
    async query(sql, params) {
      const s = String(sql);
      if (s.includes('user_keyword_affinities') || s.includes('user_genre_affinities')) return { rows: [] };
      if (s.includes('FROM follows') && s.includes('LIMIT')) {
        const [, limit, offset] = params;
        return { rows: ALL_FOLLOWS_DESC.slice(offset, offset + limit).map((id) => ({ following_id: id })) };
      }
      if (s.includes('f2.following_id')) return { rows: [] };
      if (s.includes('post_feedback')) return { rows: [] };
      if (s.includes('UNION ALL')) return { rows: [] };
      if (s.includes('FROM users')) return { rows: [{ id: 1, block: [] }] };
      throw new Error('unexpected SQL: ' + s.slice(0, 80));
    },
  };
  const profile = await adapter.getUserRecommendationProfile(1);
  assert.equal(profile.follows.length, 600);
  assert.ok(profile.follows.includes(2), '最古のフォローが含まれていない');
});

test('getUserGroupIds は200グループを超えても全件返し、可視性判定に届く', async () => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const author = await db.createUser({ name: 'author' });
  let lastGroupId = null;
  for (let i = 0; i < 201; i += 1) {
    const group = await db.createGroup({ id: `g${i}`, ownerId: author.id, name: `g${i}`, visibility: 'open' });
    await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
    await db.createGroupMembership({ groupId: group.id, userId: author.id, status: 'active' });
    lastGroupId = group.id;
  }
  const ids = await db.getUserGroupIds(viewer.id, { status: 'active' });
  assert.equal(ids.length, 201);
  const post = await db.createPost({ userId: author.id, content: 'last group post', groupId: lastGroupId });
  const ctx = await createPostVisibilityContext(db, [post], viewer.id);
  assert.equal(canViewPostWithContext(post, ctx), true);
});

test('getPushSubscriptions は200件を超えても全件返す', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'push-user' });
  for (let i = 0; i < 201; i += 1) {
    await db.upsertPushSubscription(user.id, {
      endpoint: `https://push.example/${i}`, expirationTime: null,
      keys: { p256dh: 'k', auth: 'a' }, sessionToken: null,
    });
  }
  const subs = await db.getPushSubscriptions(user.id);
  assert.equal(subs.length, 201);
});

test('セッションが200件を超えても最古のセッションを ID 指定で無効化できる', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'sess-user' });
  let oldest = null;
  for (let i = 0; i < 201; i += 1) {
    const session = await db.createSession(user.id, {});
    if (i === 0) oldest = session;
  }
  const token = await db.invalidateUserSessionById(user.id, oldest.id);
  assert.equal(token, oldest.token);
  assert.equal(await db.getSessionByToken(oldest.token), null);
  const again = await db.invalidateUserSessionById(user.id, oldest.id);
  assert.equal(again, null);
});

test('getPostsByUserId は offset で後続チャンクを返し、全件を重複なく辿れる', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'pager' });
  for (let i = 0; i < 150; i += 1) {
    await db.createPost({ userId: user.id, content: `p${i}` });
  }
  const first = await db.getPostsByUserId(user.id, 100, null, 0);
  const second = await db.getPostsByUserId(user.id, 100, null, 100);
  assert.equal(first.length, 100);
  assert.equal(second.length, 50);
  const ids = new Set([...first, ...second].map((post) => post.id));
  assert.equal(ids.size, 150);
});

test('getPostsByUserId (Postgres) は offset を SQL に渡す', async () => {
  const adapter = new PostgresAdapter({});
  let seen = null;
  adapter.pool = {
    async query(sql, params) {
      seen = { sql: String(sql), params };
      return { rows: [] };
    },
  };
  await adapter.getPostsByUserId(42, 30, null, 60);
  assert.ok(seen.sql.includes('OFFSET'), 'OFFSET 句があるはず: ' + seen.sql);
  assert.deepEqual(seen.params, [42, 30, 60]);
});
