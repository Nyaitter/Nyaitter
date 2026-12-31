'use strict';

// 第89ラウンドC: 投票前結果の集計露出、選択肢IDの重複、
// グループ管理者の降格経由の禁止回避、自己フォローの成功誤表示を防ぐ。

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');

async function startApp(t, db, mount) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  mount(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  return `http://127.0.0.1:${server.address().port}`;
}

async function headers(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
}

test('投票前は結果の集計を返さず、選択肢IDは連番にそろう', async () => {
  const db = new InMemoryAdapter();
  const poll = await db.createPoll({
    postId: 11,
    userId: 1,
    title: '色',
    options: [{ id: -1, text: '赤' }, { id: -1, text: '青' }, { id: 'x', text: '緑' }],
    allowOther: true,
    showResultsBeforeVoting: false,
  });
  assert.deepEqual(poll.options.map((option) => option.id), [1, 2, 3]);

  await db.votePoll({ pollId: poll.id, userId: 2, optionIds: [1] });
  await db.votePoll({ pollId: poll.id, userId: 3, optionIds: [-1], otherText: '紫' });

  for (const viewer of [null, 99]) {
    const hidden = await db.getPollById(poll.id, viewer);
    assert.deepEqual(hidden.options.map((option) => option.votes_count), [0, 0, 0]);
    assert.deepEqual(hidden.options.map((option) => option.percentage), [0, 0, 0]);
    assert.equal(hidden.other_count, 0);
    assert.equal(hidden.other_percentage, 0);
    assert.equal(hidden.total_votes, 0);
    assert.equal(hidden.total_voters, 0);
    assert.deepEqual(hidden.other_votes, []);
  }

  const voter = await db.getPollById(poll.id, 2);
  assert.deepEqual(voter.options.map((option) => option.votes_count), [1, 0, 0]);
  assert.equal(voter.other_count, 1);
  assert.equal(voter.total_votes, 2);
  assert.equal(voter.total_voters, 2);
  assert.deepEqual(voter.my_votes, [1]);

  const shown = await db.createPoll({
    postId: 12,
    userId: 1,
    title: '表示する投票',
    options: ['はい', 'いいえ'],
    showResultsBeforeVoting: true,
  });
  await db.votePoll({ pollId: shown.id, userId: 2, optionIds: [2] });
  const shownForGuest = await db.getPollById(shown.id, null);
  assert.deepEqual(shownForGuest.options.map((option) => option.votes_count), [0, 1]);
  assert.equal(shownForGuest.total_votes, 1);
});

test('Postgres整形でも投票前は結果の集計を返さない', () => {
  const adapter = new PostgresAdapter({});
  const poll = {
    id: 'p1', post_id: 11, user_id: 1, title: '色',
    options: [{ id: 1, text: '赤' }, { id: 2, text: '青' }],
    allow_multiple: false, allow_other: true, show_results_before_voting: false,
    expires_at: null, closed: false, created_at: '2026-12-01T00:00:00.000Z',
  };
  const votes = [
    { poll_id: 'p1', user_id: 2, option_id: 1, other_text: null },
    { poll_id: 'p1', user_id: 3, option_id: -1, other_text: '紫' },
  ];
  const hidden = adapter._formatPoll(poll, votes, null);
  assert.deepEqual(hidden.options.map((option) => option.votes_count), [0, 0]);
  assert.equal(hidden.other_count, 0);
  assert.equal(hidden.total_votes, 0);
  assert.equal(hidden.total_voters, 0);
  const voter = adapter._formatPoll(poll, votes, 2);
  assert.equal(voter.total_votes, 2);
  assert.equal(voter.other_count, 1);
});

test('D1でも投票前は結果の集計を返さず、選択肢IDは連番にそろう', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE polls (id INTEGER PRIMARY KEY, post_id INTEGER, user_id INTEGER, title TEXT, options TEXT,
      allow_multiple INTEGER, allow_other INTEGER, show_results_before_voting INTEGER, expires_at TEXT,
      closed INTEGER, closed_notified INTEGER, created_at TEXT);
    CREATE TABLE poll_votes (id INTEGER PRIMARY KEY, poll_id INTEGER, user_id INTEGER, option_id INTEGER,
      other_text TEXT, created_at TEXT);
  `);
  const queries = [];
  const binding = {
    prepare(sql) {
      queries.push(sql);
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
  };
  const workerUrl = pathToFileURL(path.join(__dirname, '../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: binding, AUTH_TOKEN: 'test-token' };
  const authHeaders = { Authorization: ['Bearer', 'test-token'].join(' '), 'content-type': 'application/json' };

  const createdRes = await worker.fetch(new Request('https://d1-proxy.test/polls', {
    method: 'POST',
    headers: authHeaders,
    body: JSON.stringify({
      id: 501, postId: 11, userId: 1, title: '色',
      options: [{ id: -1, text: '赤' }, { id: -1, text: '青' }],
      allowOther: true, showResultsBeforeVoting: false,
    }),
  }), env, {});
  assert.equal(createdRes.status, 200);
  const created = await createdRes.json();
  assert.deepEqual(created.options.map((option) => option.id), [1, 2]);

  sqlite.prepare('INSERT INTO poll_votes (poll_id, user_id, option_id, other_text) VALUES (?, ?, ?, ?)')
    .run(501, 2, 1, null);
  sqlite.prepare('INSERT INTO poll_votes (poll_id, user_id, option_id, other_text) VALUES (?, ?, ?, ?)')
    .run(501, 3, -1, '紫');

  const hiddenRes = await worker.fetch(new Request('https://d1-proxy.test/polls/501', {
    headers: authHeaders,
  }), env, {});
  assert.equal(hiddenRes.status, 200);
  const hidden = await hiddenRes.json();
  assert.deepEqual(hidden.options.map((option) => option.votes_count), [0, 0]);
  assert.equal(hidden.other_count, 0);
  assert.equal(hidden.total_votes, 0);
  assert.equal(hidden.total_voters, 0);

  queries.length = 0;
  const postIdRes = await worker.fetch(new Request('https://d1-proxy.test/polls/501?postIdOnly=true', {
    headers: authHeaders,
  }), env, {});
  assert.deepEqual(await postIdRes.json(), { post_id: 11 });
  assert.deepEqual(queries, ['SELECT post_id FROM polls WHERE id = ?']);

  queries.length = 0;
  const voterRes = await worker.fetch(new Request('https://d1-proxy.test/polls/501?currentUserId=2', {
    headers: authHeaders,
  }), env, {});
  const voter = await voterRes.json();
  assert.equal(queries.length, 5);
  assert.equal(voter.total_votes, 2);
  assert.equal(voter.other_count, 1);
});

test('オーナーでない管理者は他管理者を降格して禁止できない', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner89' });
  const adminA = await db.createUser({ name: 'admin-a89' });
  const adminB = await db.createUser({ name: 'admin-b89' });
  const member = await db.createUser({ name: 'member89' });
  const base = await startApp(t, db, (app) => app.use('/groups', require('./groups')));
  const ownerHeaders = await headers(db, owner.id);
  const adminAHeaders = await headers(db, adminA.id);

  const createRes = await fetch(`${base}/groups`, {
    method: 'POST', headers: ownerHeaders,
    body: JSON.stringify({ name: 'g89', visibility: 'open' }),
  });
  assert.equal(createRes.status, 201);
  const group = (await createRes.json()).group;
  const roles = await db.getGroupRoles(group.id);
  const adminRole = roles.find((role) => role.name === 'admin');
  const memberRole = roles.find((role) => role.name === 'member');
  assert.ok(adminRole && memberRole);
  for (const [user, role] of [[adminA, adminRole], [adminB, adminRole], [member, memberRole]]) {
    await db.createGroupMembership({
      groupId: group.id, userId: user.id, roleId: role.id, status: 'active',
      joinedAt: new Date().toISOString(),
    });
  }

  // 他管理者の降格はできない。
  const demote = await fetch(`${base}/groups/${group.id}/members/${adminB.id}`, {
    method: 'PATCH', headers: adminAHeaders,
    body: JSON.stringify({ role_id: memberRole.id }),
  });
  assert.equal(demote.status, 403);
  assert.equal((await db.getGroupMembership(group.id, adminB.id)).roleId, adminRole.id);

  // 管理者ロールの権限剥奪・削除でも他管理者を降格できない。
  const strip = await fetch(`${base}/groups/${group.id}/roles/${adminRole.id}`, {
    method: 'PATCH', headers: adminAHeaders,
    body: JSON.stringify({ permissions: ['invite', 'ban'] }),
  });
  assert.equal(strip.status, 403);
  const customRes = await fetch(`${base}/groups/${group.id}/roles`, {
    method: 'POST', headers: ownerHeaders,
    body: JSON.stringify({ name: 'sub-admin89', permissions: ['admin', 'ban'] }),
  });
  assert.equal(customRes.status, 201);
  const customRole = (await customRes.json()).role;
  const deleteRole = await fetch(`${base}/groups/${group.id}/roles/${customRole.id}`, {
    method: 'DELETE', headers: adminAHeaders,
  });
  assert.equal(deleteRole.status, 403);

  // 通常メンバーの昇格はオーナーのみができる。自分の降格は従来どおりできる。
  const promote = await fetch(`${base}/groups/${group.id}/members/${member.id}`, {
    method: 'PATCH', headers: adminAHeaders,
    body: JSON.stringify({ role_id: adminRole.id }),
  });
  assert.equal(promote.status, 403);
  const selfDemote = await fetch(`${base}/groups/${group.id}/members/${adminA.id}`, {
    method: 'PATCH', headers: adminAHeaders,
    body: JSON.stringify({ role_id: memberRole.id }),
  });
  assert.equal(selfDemote.status, 200);

  // オーナーは他管理者を降格できる。
  const ownerDemote = await fetch(`${base}/groups/${group.id}/members/${adminB.id}`, {
    method: 'PATCH', headers: ownerHeaders,
    body: JSON.stringify({ role_id: memberRole.id }),
  });
  assert.equal(ownerDemote.status, 200);
});

test('自己フォローはキュー経由でも成功扱いにしない', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'self89' });
  let enqueued = 0;
  const base = await startApp(t, db, (app) => {
    app.locals.postActionQueue = { enqueue() { enqueued += 1; return 'action-89'; } };
    app.use('/users', require('./users'));
  });
  const userHeaders = await headers(db, user.id);
  const res = await fetch(`${base}/users/${user.id}/follow`, {
    method: 'POST', headers: userHeaders, body: '{}',
  });
  assert.equal(res.status, 400);
  assert.equal(enqueued, 0);
  assert.equal(await db.isFollowing(user.id, user.id), false);
});
