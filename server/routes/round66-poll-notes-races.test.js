'use strict';

// 第66ラウンドC: 投票実行とノート一括取得の全件取得、
// グループロール削除と割当の競合、ステージ退出通知、プレビュー生成の同時実行。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { createGroupWithDefaultRoles, getDefaultMemberRole } = require('../services/GroupService');
const groupsRouter = require('./groups');
const spacesRouter = require('./spaces');
const uploadsRouter = require('./uploads');

async function startApp(t, db, mounts, locals = {}) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  Object.assign(app.locals, locals);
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

test('投票実行は票を全件取得せず集計で返す', async () => {
  const adapter = new PostgresAdapter({});
  const poll = {
    id: 'p1', post_id: 11, user_id: 1, title: 't',
    options: [{ id: 1, text: 'a' }, { id: 2, text: 'b' }],
    allow_multiple: true, allow_other: true, show_results_before_voting: false,
    expires_at: null, closed: false, created_at: '2026-12-01T00:00:00.000Z',
  };
  const votes = [
    { poll_id: 'p1', user_id: 5, option_id: -1, other_text: 'x' },
    { poll_id: 'p1', user_id: 6, option_id: 1, other_text: null },
    { poll_id: 'p1', user_id: 7, option_id: 1, other_text: null },
  ];
  const calls = [];
  const query = async (sql, params) => {
    const text = String(sql);
    calls.push(text);
    if (text.includes('FROM polls')) return { rows: [poll] };
    if (text.startsWith('DELETE') || text.startsWith('INSERT')) return { rows: [] };
    if (text.includes('GROUP BY poll_id, option_id')) {
      return { rows: [
        { poll_id: 'p1', option_id: -1, count: 1 },
        { poll_id: 'p1', option_id: 1, count: 2 },
      ] };
    }
    if (text.includes('COUNT(DISTINCT user_id)')) {
      return { rows: [{ poll_id: 'p1', total_votes: 3, total_voters: 3 }] };
    }
    if (text.includes('other_text')) return { rows: votes.filter((v) => v.option_id === -1 || String(v.user_id) === String(params[1])) };
    if (text.includes('SELECT * FROM poll_votes')) return { rows: votes };
    throw new Error(`想定外のクエリ: ${text}`);
  };
  adapter.pool = { query };
  adapter._withTransaction = async (fn) => fn({ query });

  const result = await adapter.votePoll({ pollId: 'p1', userId: 7, optionIds: [1] });
  assert.equal(result.total_votes, 3);
  assert.equal(result.options[0].votes_count, 2);
  assert.deepEqual(result.my_votes, [1]);
  assert.deepEqual(result.other_votes, [{ text: 'x', userId: '5' }]);
  assert.ok(!calls.some((sql) => sql.includes('SELECT * FROM poll_votes')), calls.join('\n'));
});

test('ノート一括取得は投稿ごとに上限を掛けて取得する', async () => {
  const adapter = new PostgresAdapter({});
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      const text = String(sql);
      calls.push({ text, params });
      if (text.includes('community_notes')) {
        return { rows: [{ id: 1, post_id: 10, user_id: 2, content: 'n', sources: [], status: 'limited', created_at: '2026-12-01T00:00:00.000Z' }] };
      }
      return { rows: [] };
    },
  };
  const byPost = await adapter.listNotesByPostIds([10, 11], 3);
  assert.equal(byPost.get(10).length, 1);
  const notesQuery = calls.find((c) => c.text.includes('community_notes'));
  assert.match(notesQuery.text, /ROW_NUMBER\(\)/);
  assert.ok(notesQuery.params.includes(100), JSON.stringify(notesQuery.params));
});

test('グループロール削除と割当が同時でも削除済みロールを割り当てない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const member = await db.createUser({ name: 'member' });
  const group = await createGroupWithDefaultRoles(db, { ownerId: owner.id, name: 'group' });
  const memberRole = getDefaultMemberRole(await db.getGroupRoles(group.id));
  await db.createGroupMembership({
    groupId: group.id, userId: member.id, roleId: memberRole.id,
    status: 'active', joinedAt: new Date().toISOString(),
  });
  const role = await db.createGroupRole({
    id: 'role-66', groupId: group.id, name: 'extra', permissions: [], isSystem: false, sortOrder: 50,
  });
  const base = await startApp(t, db, [['/groups', groupsRouter]]);
  const headers = await authHeaders(db, owner.id);

  let releaseDelete;
  let deleteEntered;
  const entered = new Promise((resolve) => { deleteEntered = resolve; });
  const gate = new Promise((resolve) => { releaseDelete = resolve; });
  const originalDelete = db.deleteGroupRole.bind(db);
  db.deleteGroupRole = async (...args) => {
    deleteEntered();
    await gate;
    return originalDelete(...args);
  };

  const deletePromise = fetch(`${base}/groups/${group.id}/roles/${role.id}`, { method: 'DELETE', headers });
  await entered;
  const assignPromise = fetch(`${base}/groups/${group.id}/members/${member.id}`, {
    method: 'PATCH', headers, body: JSON.stringify({ role_id: role.id }),
  });
  await new Promise((resolve) => setTimeout(resolve, 50));
  releaseDelete();
  const [deleteRes, assignRes] = await Promise.all([deletePromise, assignPromise]);
  assert.equal(deleteRes.status, 200);
  assert.equal(assignRes.status, 400);
  assert.equal((await db.getGroupMembership(group.id, member.id)).roleId, memberRole.id);
});

test('参加していないステージの退出では退出通知を送らない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const outsider = await db.createUser({ name: 'outsider' });
  const member = await db.createUser({ name: 'member' });
  const space = await db.createSpace({
    ownerId: owner.id, name: 'stage', visibility: 'public',
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }),
  });
  await db.createSpaceMember({ spaceId: space.id, userId: member.id, role: 'member' });
  const broadcasts = [];
  const base = await startApp(t, db, [['/spaces', spacesRouter]], {
    realtime: { broadcastToSpace: (...args) => broadcasts.push(args), leaveAllSpaceVoice: () => {} },
  });

  const outsiderRes = await fetch(`${base}/spaces/${space.id}/leave`, {
    method: 'POST', headers: await authHeaders(db, outsider.id), body: '{}',
  });
  assert.equal(outsiderRes.status, 200);
  assert.deepEqual(await outsiderRes.json(), { removed: false });
  assert.equal(broadcasts.length, 0);

  const memberRes = await fetch(`${base}/spaces/${space.id}/leave`, {
    method: 'POST', headers: await authHeaders(db, member.id), body: '{}',
  });
  assert.equal(memberRes.status, 200);
  assert.deepEqual(await memberRes.json(), { removed: true });
  assert.equal(broadcasts.length, 1);
});

test('プレビュー生成は同時実行数を絞る', async (t) => {
  uploadsRouter.clearPreviewCache();
  let reads = 0;
  let releaseReads;
  const gate = new Promise((resolve) => { releaseReads = resolve; });
  const storage = {
    async read() {
      reads += 1;
      await gate;
      const error = new Error('not found');
      error.code = 'ENOENT';
      throw error;
    },
  };
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const headers = await authHeaders(db, owner.id);
  const base = await startApp(t, db, [['/uploads', uploadsRouter]], {
    storageAdapter: storage,
  });
  const requests = Array.from({ length: 24 }, (_, i) => (
    fetch(`${base}/uploads/preview?file_id=${encodeURIComponent(`attachments/${owner.id}/f${i}.png`)}`, { headers })
  ));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const concurrentReads = reads;
  releaseReads();
  const responses = await Promise.all(requests);
  assert.ok(responses.every((res) => res.status === 404));
  assert.ok(concurrentReads <= 8, `同時読み込み ${concurrentReads} 件`);
});
