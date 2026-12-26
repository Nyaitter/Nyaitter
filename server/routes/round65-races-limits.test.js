'use strict';

// 第65ラウンドC: Hub 更新競合、グループ所有権譲渡競合、
// ランキング取得件数の下限、指定画像の長さ、ノート評価集計。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const hub = require('../services/HubService');
const { createGroupWithDefaultRoles, getDefaultMemberRole } = require('../services/GroupService');
const { isAcceptableDesignatedImageValue } = require('../utils/designatedImage');
const groupsRouter = require('./groups');
const rankingRouter = require('./ranking');

async function startApp(t, db, mounts) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  for (const [path, router] of mounts) app.use(path, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function authHeaders(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

test('Hub の編集は同時に入ったいいねを消さず、削除後の編集は成功扱いにならない', async () => {
  const db = new InMemoryAdapter();
  await db.createHubEmojiSet({
    id: 's1', name: 'a', summary: '', ownerId: 1, ownerName: 'o',
    creditSuffix: '', createdAt: 1, likedBy: [], emojis: [],
  });
  const stale = await db.getHubEmojiSet('s1');
  await hub.toggleEmojiSetLike(db, 's1', 2);
  const updated = await hub.updateEmojiSet(db, { ...stale, name: 'b' });
  assert.equal(updated.name, 'b');
  assert.deepEqual(updated.likedBy, [2]);
  assert.deepEqual((await db.getHubEmojiSet('s1')).likedBy, [2]);

  const staleTheme = {
    id: 't1', name: 'a', summary: '', ownerId: 1, ownerName: 'o',
    creditSuffix: '', createdAt: 1, likedBy: [], colors: {},
  };
  await db.createHubTheme(staleTheme);
  await hub.toggleThemeLike(db, 't1', 3);
  const updatedTheme = await hub.updateTheme(db, { ...staleTheme, name: 'b' });
  assert.deepEqual(updatedTheme.likedBy, [3]);

  await hub.deleteEmojiSet(db, 's1');
  assert.equal(await hub.updateEmojiSet(db, { ...stale, name: 'c' }), null);
  assert.equal(await db.getHubEmojiSet('s1'), null);
});

test('グループ所有権の譲渡中に対象が退出しても所有者が参加外にならない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const member = await db.createUser({ name: 'member' });
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.id, name: 'group' });
  const memberRole = getDefaultMemberRole(await db.getGroupRoles(group.id));
  await db.createGroupMembership({
    groupId: group.id, userId: member.id, roleId: memberRole.id,
    status: 'active', joinedAt: new Date().toISOString(),
  });
  const base = await startApp(t, db, [['/groups', groupsRouter]]);
  const ownerHeaders = await authHeaders(db, owner.id);
  const memberHeaders = await authHeaders(db, member.id);

  let releaseTransfer;
  let transferEntered;
  const entered = new Promise((resolve) => { transferEntered = resolve; });
  const gate = new Promise((resolve) => { releaseTransfer = resolve; });
  const originalTransfer = db.transferGroupOwnership.bind(db);
  db.transferGroupOwnership = async (...args) => {
    transferEntered();
    await gate;
    return originalTransfer(...args);
  };

  const transferPromise = fetch(`${base}/groups/${group.id}/transfer-owner`, {
    method: 'POST', headers: ownerHeaders, body: JSON.stringify({ user_id: member.id }),
  });
  await entered;
  const leavePromise = fetch(`${base}/groups/${group.id}/leave`, {
    method: 'POST', headers: memberHeaders, body: '{}',
  });
  // 退出が譲渡より先に確定する余地を与える。
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseTransfer();
  const [transferRes, leaveRes] = await Promise.all([transferPromise, leavePromise]);
  assert.equal(transferRes.status, 200);
  assert.equal(leaveRes.status, 409);
  const fresh = await db.getGroupById(group.id);
  assert.equal(Number(fresh.ownerId ?? fresh.owner_id), Number(member.id));
  assert.equal((await db.getGroupMembership(group.id, member.id)).status, 'active');
});

test('ランキングの負の取得件数は同じ集計に寄り、件数ごとに集計し直さない', async (t) => {
  let calls = 0;
  const db = {
    async getRanking(type, limit) {
      calls += 1;
      return [{ user_id: 1, name: 'a', follower_count: limit }];
    },
  };
  const base = await startApp(t, db, [['/ranking', rankingRouter]]);
  for (const limit of [-1, -2, -100]) {
    const res = await fetch(`${base}/ranking/followers?limit=${limit}`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.data[0].follower_count, 1);
  }
  assert.equal(calls, 1);
});

test('指定画像は長すぎるデータURLとURLを受け付けない', () => {
  assert.equal(isAcceptableDesignatedImageValue('data:image/png;base64,AAAA', 1), true);
  assert.equal(
    isAcceptableDesignatedImageValue(`data:image/png;base64,${'A'.repeat(600000)}`, 1),
    false,
  );
  assert.equal(
    isAcceptableDesignatedImageValue(`https://uploads.scratch.mit.edu/${'a'.repeat(3000)}`, 1),
    false,
  );
});

test('ノート一覧の評価集計は評価行を全件取得しない', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('FROM community_notes')) {
        return { rows: [{ id: 10, post_id: 5, user_id: 7, content: 'note', sources: [], status: 'public', created_at: new Date(), updated_at: new Date() }] };
      }
      if (sql.includes('FROM note_reason_tags')) return { rows: [] };
      if (sql.includes('COUNT(*)')) return { rows: [{ note_id: 10, total: 200, helpful: 150 }] };
      if (sql.includes('FROM note_ratings')) return { rows: [{ note_id: 10, helpful: true }] };
      return { rows: [] };
    },
  };
  const notes = await adapter.listNotesByPost(5, 9, { limit: 100 });
  assert.equal(notes[0].totalRatingCount, 200);
  assert.equal(notes[0].helpfulCount, 150);
  assert.equal(notes[0].myRating, true);
  assert.equal(queries.some((sql) => sql.includes('SELECT note_id, helpful, user_id')), false);
});
