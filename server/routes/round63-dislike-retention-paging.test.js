'use strict';

// 第63ラウンドC: 低評価の可視性と冪等性、保持掃除の残り、D1 の反応IDページ取得。

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const D1Adapter = require('../adapters/database/d1/D1Adapter');
const SessionManager = require('../services/auth/SessionManager');
const postsRouter = require('./posts');

async function startApp(t, db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

test('見えない投稿への低評価は404で、見える投稿への繰り返しは親和度を一度だけ下げる', async (t) => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const viewer = await db.createUser({ name: 'viewer' });
  const locked = await db.createPost({ userId: author.id, content: 'locked', tags: ['cat'], lock: true });
  const visible = await db.createPost({ userId: author.id, content: 'visible', tags: ['cat'] });
  db.userKeywordAffinityByUser.set(viewer.id, new Map([['cat', { score: 40, updatedAt: Date.now() }]]));
  const base = await startApp(t, db);
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const headers = { authorization: `Bearer ${session.token}` };

  const lockedRes = await fetch(`${base}/posts/${locked.id}/dislike`, { method: 'POST', headers });
  assert.equal(lockedRes.status, 404);
  assert.equal(db.postFeedbackByUser.get(viewer.id)?.has(locked.id) || false, false);
  assert.equal(db.userKeywordAffinityByUser.get(viewer.id).get('cat').score, 40);

  for (let i = 0; i < 3; i += 1) {
    const res = await fetch(`${base}/posts/${visible.id}/dislike`, { method: 'POST', headers });
    assert.equal(res.status, 200);
  }
  assert.equal(db.userKeywordAffinityByUser.get(viewer.id).get('cat').score, 25);
  const feedback = await db.getPostFeedbackForUser(viewer.id);
  assert.deepEqual(feedback.postIds, [visible.id]);
});

test('保持掃除は応答済みグループ履歴と消えたノートの通知記録だけを消す', async () => {
  const db = new InMemoryAdapter();
  const old = new Date(Date.now() - 200 * 24 * 60 * 60 * 1000).toISOString();
  const recent = new Date().toISOString();
  await db.createGroupInvite({ id: 'inv-old-declined', groupId: 'g1', inviterId: 1, inviteeId: 2, status: 'pending', createdAt: old });
  await db.updateGroupInvite('inv-old-declined', { status: 'declined', respondedAt: old });
  await db.createGroupInvite({ id: 'inv-old-pending', groupId: 'g1', inviterId: 1, inviteeId: 3, status: 'pending', createdAt: old });
  await db.createGroupInvite({ id: 'inv-recent-declined', groupId: 'g1', inviterId: 1, inviteeId: 4, status: 'pending', createdAt: recent });
  await db.updateGroupInvite('inv-recent-declined', { status: 'declined', respondedAt: recent });
  await db.createGroupJoinRequest({ id: 'req-old-approved', groupId: 'g1', userId: 2, status: 'pending', createdAt: old });
  await db.updateGroupJoinRequest('req-old-approved', { status: 'approved', reviewedAt: old });
  await db.createGroupJoinRequest({ id: 'req-old-pending', groupId: 'g1', userId: 3, status: 'pending', createdAt: old });

  db.communityNotes.set(10, { id: 10 });
  await db.claimReputationNotice('note-rejected:10');
  await db.claimReputationNotice('note-rejected:999');
  await db.claimReputationNotice('other:999');

  const counts = await db.deleteExpiredRetentionRows({
    groupHistoryBefore: new Date(Date.now() - 180 * 24 * 60 * 60 * 1000).toISOString(),
    expiredBefore: recent,
  });
  assert.equal(counts.groupInvites, 1);
  assert.equal(counts.groupJoinRequests, 1);
  assert.equal(counts.reputationNoticeClaims, 1);
  assert.equal(await db.getGroupInvite('inv-old-declined'), null);
  assert.ok(await db.getGroupInvite('inv-old-pending'));
  assert.ok(await db.getGroupInvite('inv-recent-declined'));
  assert.equal(await db.getGroupJoinRequest('req-old-approved'), null);
  assert.ok(await db.getGroupJoinRequest('req-old-pending'));
  assert.equal(db.reputationNoticeClaims.has('note-rejected:10'), true);
  assert.equal(db.reputationNoticeClaims.has('note-rejected:999'), false);
  assert.equal(db.reputationNoticeClaims.has('other:999'), true);
});

function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        for (const statement of statements) await statement.run();
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

test('D1 のいいね・スターID取得はページ指定を Worker まで渡す', async () => {
  const urls = [];
  const adapter = new D1Adapter({
    workerUrl: 'https://d1-proxy.test',
    fetch: async (url) => {
      urls.push(String(url));
      return new Response(JSON.stringify([3, 2]), { status: 200, headers: { 'Content-Type': 'application/json' } });
    },
  });
  assert.deepEqual(await adapter.getLikeIds(7, { limit: 2, offset: 1 }), [3, 2]);
  assert.deepEqual(await adapter.getStarIds(7, { limit: 2, offset: 1 }), [3, 2]);
  assert.match(urls[0], /\/users\/7\/likes\/ids\?limit=2&offset=1$/);
  assert.match(urls[1], /\/users\/7\/stars\/ids\?limit=2&offset=1$/);

  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE likes (user_id INTEGER, post_id INTEGER, created_at TEXT);
    CREATE TABLE stars (user_id INTEGER, post_id INTEGER, created_at TEXT);
  `);
  for (const [postId, day] of [[1, '01'], [2, '02'], [3, '03'], [4, '04']]) {
    sqlite.prepare('INSERT INTO likes (user_id, post_id, created_at) VALUES (?, ?, ?)').run(7, postId, `2026-01-${day}T00:00:00.000Z`);
    sqlite.prepare('INSERT INTO stars (user_id, post_id, created_at) VALUES (?, ?, ?)').run(7, postId, `2026-01-${day}T00:00:00.000Z`);
  }
  const workerUrl = pathToFileURL(path.join(__dirname, '../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  for (const kind of ['likes', 'stars']) {
    const response = await worker.fetch(new Request(`https://d1-proxy.test/users/7/${kind}/ids?limit=2&offset=1`, {
      headers: { Authorization: ['Bearer', 'test-token'].join(' ') },
    }), { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' }, {});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [3, 2]);
    const all = await worker.fetch(new Request(`https://d1-proxy.test/users/7/${kind}/ids`, {
      headers: { Authorization: ['Bearer', 'test-token'].join(' ') },
    }), { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' }, {});
    assert.deepEqual(await all.json(), [4, 3, 2, 1]);
  }
});

test('グループ招待と参加申請は二度目の辞退でも一意制約に当たらない', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE group_invites (id TEXT PRIMARY KEY, group_id TEXT, inviter_id INTEGER, invitee_id INTEGER, status TEXT, responded_at TEXT, created_at TEXT, UNIQUE(group_id, invitee_id, status));
    CREATE TABLE group_join_requests (id TEXT PRIMARY KEY, group_id TEXT, user_id INTEGER, status TEXT, reviewed_by INTEGER, reviewed_at TEXT, created_at TEXT, UNIQUE(group_id, user_id, status));
    INSERT INTO group_invites VALUES ('i1', 'g1', 1, 2, 'declined', '2026-01-01', '2026-01-01');
    INSERT INTO group_invites VALUES ('i2', 'g1', 1, 2, 'pending', NULL, '2026-02-01');
    INSERT INTO group_join_requests VALUES ('j1', 'g1', 2, 'declined', 1, '2026-01-01', '2026-01-01');
    INSERT INTO group_join_requests VALUES ('j2', 'g1', 2, 'pending', NULL, NULL, '2026-02-01');
  `);
  const workerUrl = pathToFileURL(path.join(__dirname, '../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const patch = (pathname) => worker.fetch(new Request(`https://d1-proxy.test${pathname}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json', Authorization: ['Bearer', 'test-token'].join(' ') },
    body: JSON.stringify({ status: 'declined' }),
  }), { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' }, {});
  assert.equal((await patch('/group-invites/i2')).status, 200);
  assert.equal((await patch('/group-join-requests/j2')).status, 200);
  assert.deepEqual(sqlite.prepare('SELECT id, status FROM group_invites').all().map((r) => ({ ...r })), [{ id: 'i2', status: 'declined' }]);
  assert.deepEqual(sqlite.prepare('SELECT id, status FROM group_join_requests').all().map((r) => ({ ...r })), [{ id: 'j2', status: 'declined' }]);

  const db = new InMemoryAdapter();
  await db.createGroupInvite({ id: 'i1', groupId: 'g1', inviterId: 1, inviteeId: 2, status: 'declined' });
  await db.createGroupInvite({ id: 'i2', groupId: 'g1', inviterId: 1, inviteeId: 2, status: 'pending' });
  await db.updateGroupInvite('i2', { status: 'declined' });
  assert.equal(await db.getGroupInvite('i1'), null);
  assert.equal((await db.getGroupInvite('i2')).status, 'declined');
});
