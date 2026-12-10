'use strict';

// 自分のプロフィール取得が、所属グループを全件取得せずに
// 先頭ページ＋件数＋バッジ専用取得で応答を組み立てることの回帰テスト。
// 応答（グループ先頭30件・総数・本人向けバッジ全件）は従来の全件取得時と一致する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);
const GROUP_COUNT = 35;
const VISIBILITIES = ['open', 'open_invite', 'private', 'invite', 'closed'];

async function setup() {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'self' });
  for (let i = 1; i <= GROUP_COUNT; i += 1) {
    const group = await db.createGroup({
      id: `g${i}`,
      name: `group-${i}`,
      visibility: VISIBILITIES[i % VISIBILITIES.length],
      iconData: i % 2 === 0 ? `data:image/png;base64,${i}` : null,
      ownerId: user.id,
      createdAt: new Date(BASE_TIME + i * 1000).toISOString(),
    });
    await db.createGroupMembership({
      groupId: group.id,
      userId: user.id,
      status: 'active',
      role: 'member',
      joinedAt: new Date(BASE_TIME + i * 60000).toISOString(),
    });
  }
  return { db, user };
}

// 従来方式（全件取得→先頭30件とバッジを算出）で期待値を組み立てる。
async function expectedFromFullFetch(db, userId) {
  const all = [];
  for (let offset = 0; ; offset += 200) {
    const page = await db.getUserGroups(userId, { status: 'active', limit: 200, offset });
    all.push(...page);
    if (page.length < 200) break;
  }
  const badges = all.map((g) => ({
    id: String(g.id),
    name: String(g.name || ''),
    icon_data: g.icon_data || g.iconData,
  }));
  const groups = all.slice(0, 30).map((g) => ({
    id: String(g.id),
    name: g.name || '',
    description: g.description || '',
    icon_data: g.iconData ?? g.icon_data ?? null,
    header_image: g.headerImage ?? g.header_image ?? null,
    visibility: g.visibility || 'open',
    member_count: Math.max(0, Number(g.memberCount ?? g.member_count) || 0),
    has_posts: Boolean(g.hasPosts ?? g.has_posts),
  }));
  return { badges, groups, total: all.length };
}

test('自分のプロフィールは全件取得なしで従来と同じ応答になる', async (t) => {
  const { db, user } = await setup();
  const expected = await expectedFromFullFetch(db, user.id);

  const calls = [];
  const originalGetUserGroups = db.getUserGroups.bind(db);
  db.getUserGroups = async (...args) => {
    calls.push(args[1] || {});
    return originalGetUserGroups(...args);
  };
  let badgeCalls = 0;
  const originalGetSelfGroupBadges = db.getSelfGroupBadges.bind(db);
  db.getSelfGroupBadges = async (...args) => {
    badgeCalls += 1;
    return originalGetSelfGroupBadges(...args);
  };

  const session = await new SessionManager({ dbAdapter: db }).createSession(user.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());

  const res = await fetch(`http://127.0.0.1:${server.address().port}/users/${user.id}`, {
    headers: { authorization: `Bearer ${session.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));

  assert.equal(body.user.groups_total, expected.total);
  assert.equal(body.user.groups_has_more, true);
  assert.deepEqual(body.user.groups, expected.groups);
  assert.deepEqual(body.user.group_badges, expected.badges);
  assert.equal(badgeCalls, 1);
  // 一覧用に読むのは先頭ページだけで、全件ページング（limit 200）をしない。
  assert.ok(calls.length > 0);
  assert.ok(calls.every((c) => (c.limit || 100) <= 30), JSON.stringify(calls));
});
