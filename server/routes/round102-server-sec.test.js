'use strict';

// 第102ラウンド（サーバー認可・正確性）の回帰テスト。InMemory + 実ルーター。
// 201: ブロック成立後のグループ招待の受諾。209: 投票差し替え時の旧投票行の残存。
// 206・210 は先送りのためコード変更なし（報告書参照）。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { CallService } = require('../services/CallService');
const config = require('../config');

config.dm.e2eEnabled = false;

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, token, body = undefined) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
  });
  let parsed = null;
  try { parsed = await res.json(); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed };
}

async function makeUsers(db, names) {
  const users = {};
  for (const name of names) users[name] = await db.createUser({ name });
  const sm = new SessionManager({ dbAdapter: db });
  const tokens = {};
  for (const name of names) {
    const session = await sm.createSession(users[name].id, {});
    tokens[name] = session.token;
  }
  return { users, tokens };
}

function mountAll(db) {
  const app = express();
  app.use(express.json());
  app.use(express.raw({ type: '*/*', limit: '1mb' }));
  const realtime = new ConnectionManager();
  const calls = new CallService(realtime, () => db, { recover: false });
  app.locals.dbAdapter = db;
  app.locals.realtime = realtime;
  app.locals.calls = calls;
  app.locals.storageAdapter = {
    async uploadToId({ id, key }) { return { id, key }; },
    async delete() { return true; },
    async deleteMany() { return true; },
    async read() { return null; },
  };
  app.use('/users', require('./users'));
  app.use('/posts', require('./posts'));
  app.use('/groups', require('./groups'));
  app.use('/dm', require('./dm'));
  app.use('/hub', require('./hub'));
  app.use('/connect', require('./connect'));
  app.use('/calls', require('./calls'));
  app.use('/notifications', require('./notifications'));
  app.use('/uploads', require('./uploads'));
  app.use('/nyaitter-auth', require('./nyaitterAuth'));
  return { app, realtime, calls };
}

async function startApp(t, db) {
  const { app } = mountAll(db);
  const { server, base } = await listen(app);
  t.after(() => server.close());
  return base;
}

function blockUser(db, blockerId, blockedId) {
  const user = db.users.get(Number(blockerId));
  user.block = [...(user.block || []), Number(blockedId)];
}

async function createPrivateGroupWithInvite(t, db, tokens, ownerName, invitee) {
  const base = await startApp(t, db);
  const group = await call(base, 'POST', '/groups', tokens[ownerName], { name: 'g', visibility: 'private' });
  assert.equal(group.status, 201, JSON.stringify(group.body));
  const invite = await call(base, 'POST', `/groups/${group.body.group.id}/invites`, tokens[ownerName], { user_id: invitee.id });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  return { base, group: group.body.group, invite: invite.body.invite };
}

test('201: オーナーとブロック関係があるとグループ招待の受諾ができない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'x']);
  const { base, group, invite } = await createPrivateGroupWithInvite(t, db, tokens, 'owner', users.x);

  // 招待後にオーナーが X をブロックしても、受諾は通らない。
  blockUser(db, users.owner.id, users.x.id);
  const accept = await call(base, 'POST', `/groups/invites/${invite.id}/respond`, tokens.x, { decision: 'accept' });
  assert.equal(accept.status, 403);
  assert.notEqual((await db.getGroupMembership(group.id, users.x.id))?.status, 'active');
  // 招待は残り、ブロック解除後に受諾できる。
  assert.equal((await db.getGroupInvite(invite.id))?.status, 'pending');

  // ブロックを解けば同じ招待を受諾できる。
  const ownerUser = db.users.get(Number(users.owner.id));
  ownerUser.block = [];
  const acceptAfterUnblock = await call(base, 'POST', `/groups/invites/${invite.id}/respond`, tokens.x, { decision: 'accept' });
  assert.equal(acceptAfterUnblock.status, 200, JSON.stringify(acceptAfterUnblock.body));
  assert.equal((await db.getGroupMembership(group.id, users.x.id))?.status, 'active');
});

test('201: 招待者がオーナーをブロックした場合も受諾できない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'x']);
  const { base, group, invite } = await createPrivateGroupWithInvite(t, db, tokens, 'owner', users.x);

  blockUser(db, users.x.id, users.owner.id);
  const accept = await call(base, 'POST', `/groups/invites/${invite.id}/respond`, tokens.x, { decision: 'accept' });
  assert.equal(accept.status, 403);
  assert.notEqual((await db.getGroupMembership(group.id, users.x.id))?.status, 'active');
  assert.equal((await db.getGroupInvite(invite.id))?.status, 'pending');
});

test('201: ブロックがなければ受諾でき、すでに参加済みならブロック確認を素通りする', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'x', 'y']);
  const base = await startApp(t, db);

  const group = await call(base, 'POST', '/groups', tokens.owner, { name: 'g', visibility: 'private' });
  assert.equal(group.status, 201, JSON.stringify(group.body));
  const invite = await call(base, 'POST', `/groups/${group.body.group.id}/invites`, tokens.owner, { user_id: users.x.id });
  assert.equal(invite.status, 201, JSON.stringify(invite.body));
  const accept = await call(base, 'POST', `/groups/invites/${invite.body.invite.id}/respond`, tokens.x, { decision: 'accept' });
  assert.equal(accept.status, 200, JSON.stringify(accept.body));
  assert.equal((await db.getGroupMembership(group.body.group.id, users.x.id))?.status, 'active');

  // 別の招待が残っている参加済みメンバーは、ブロック後でも受諾だけは通る（直接参加と同じ扱い）。
  const invite2 = await call(base, 'POST', `/groups/${group.body.group.id}/invites`, tokens.owner, { user_id: users.y.id });
  assert.equal(invite2.status, 201, JSON.stringify(invite2.body));
  await db.createGroupMembership({ groupId: group.body.group.id, userId: users.y.id, status: 'active' });
  blockUser(db, users.owner.id, users.y.id);
  const accept2 = await call(base, 'POST', `/groups/invites/${invite2.body.invite.id}/respond`, tokens.y, { decision: 'accept' });
  assert.equal(accept2.status, 200, JSON.stringify(accept2.body));
});

test('209: 投票の差し替えがスナップショット往復で復活しない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const voter = await db.createUser({ name: 'voter' });
  const post = await db.createPost({ userId: author.id, content: 'poll post' });
  const poll = await db.createPoll({
    postId: post.id, userId: author.id, title: 'q', options: ['a', 'b'],
  });
  await db.votePoll({ pollId: poll.id, userId: voter.id, optionIds: [1] });
  const replaced = await db.votePoll({ pollId: poll.id, userId: voter.id, optionIds: [2] });
  assert.equal(replaced.total_votes, 1);
  assert.deepEqual(replaced.my_votes, [2]);

  const snap = await db.exportDataSnapshot();
  const snapVotes = snap.tables.poll_votes.filter((row) => String(row.user_id) === String(voter.id));
  assert.equal(snapVotes.length, 1);
  assert.equal(snapVotes[0].option_id, 2);

  const restored = new InMemoryAdapter();
  await restored.importDataSnapshot(snap, { replace: true });
  const after = await restored.getPollById(poll.id, voter.id);
  assert.equal(after.total_votes, 1);
  assert.deepEqual(after.my_votes, [2]);
});

test('209: 復元後の差し替えも旧投票を残さない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const voter = await db.createUser({ name: 'voter' });
  const post = await db.createPost({ userId: author.id, content: 'poll post' });
  const poll = await db.createPoll({
    postId: post.id, userId: author.id, title: 'q', options: ['a', 'b'],
  });
  await db.votePoll({ pollId: poll.id, userId: voter.id, optionIds: [1] });
  const snap = await db.exportDataSnapshot();

  const restored = new InMemoryAdapter();
  await restored.importDataSnapshot(snap, { replace: true });
  const replaced = await restored.votePoll({ pollId: poll.id, userId: voter.id, optionIds: [2] });
  assert.equal(replaced.total_votes, 1);
  assert.deepEqual(replaced.my_votes, [2]);

  const snap2 = await restored.exportDataSnapshot();
  const snapVotes = snap2.tables.poll_votes.filter((row) => String(row.user_id) === String(voter.id));
  assert.equal(snapVotes.length, 1);
  assert.equal(snapVotes[0].option_id, 2);

  const restored2 = new InMemoryAdapter();
  await restored2.importDataSnapshot(snap2, { replace: true });
  const after = await restored2.getPollById(poll.id, voter.id);
  assert.equal(after.total_votes, 1);
  assert.deepEqual(after.my_votes, [2]);
});

test('209: スナップショットは一覧にない古い投票行を含まない', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const voter = await db.createUser({ name: 'voter' });
  const post = await db.createPost({ userId: author.id, content: 'poll post' });
  const poll = await db.createPoll({
    postId: post.id, userId: author.id, title: 'q', options: ['a', 'b'],
  });
  await db.votePoll({ pollId: poll.id, userId: voter.id, optionIds: [2] });
  // 修正前に残った古い行を模して、一覧に載せず投票表だけに置く。
  const orphanId = 999999999999;
  const orphan = {
    id: orphanId, poll_id: String(poll.id), user_id: String(voter.id),
    option_id: 1, other_text: null, created_at: new Date().toISOString(),
  };
  db.pollVotes.set(orphanId, orphan);
  db.pollVotes.set(String(orphanId), orphan);

  const live = await db.getPollById(poll.id, voter.id);
  assert.equal(live.total_votes, 1);
  const snap = await db.exportDataSnapshot();
  const snapVotes = snap.tables.poll_votes.filter((row) => String(row.user_id) === String(voter.id));
  assert.equal(snapVotes.length, 1);
  assert.equal(snapVotes[0].option_id, 2);
});
