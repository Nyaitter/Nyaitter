'use strict';

// 第103ラウンド（サーバー認可・脆弱性）の回帰テスト。InMemory + 実ルーター。
// 230: DM招待の受諾前送信は 403。224: InMemory の getPostById は文字列IDを引ける。
// 238: PendingSignups は1身元につき保留記録を1件だけ持つ。
// 223: _fetchPollAggregates は同一クライアントへ逐次投げる。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const AuthService = require('../services/auth/AuthService');
const BaseAuthProvider = require('../services/auth/providers/BaseAuthProvider');
const { PendingSignups, makeSignupToken } = require('../services/auth/PendingSignups');
const config = require('../config');

config.dm.e2eEnabled = false;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function listen(app) {
  const server = await new Promise((resolve) => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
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
  await sleep(20);
  return { status: res.status, body: parsed };
}

async function makeUsers(db, names, settingsByName = {}) {
  const users = {};
  const sm = new SessionManager({ dbAdapter: db });
  const tokens = {};
  for (const name of names) {
    users[name] = await db.createUser({ name, settings: settingsByName[name] || {} });
    tokens[name] = (await sm.createSession(users[name].id, {})).token;
  }
  return { users, tokens };
}

function mount(db, routes) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = new ConnectionManager();
  app.locals.storageAdapter = {};
  for (const [prefix, file] of routes) app.use(prefix, require(`./${file}`));
  return app;
}

async function startApp(t, db, routes) {
  const { server, base } = await listen(mount(db, routes));
  t.after(() => server.close());
  return base;
}

const dmOf = (body) => (Array.isArray(body?.dm) ? body.dm[0] : body?.dm);

test('230: 受諾前の招待者は DM を送信できない。受諾後は送信できる', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['host', 'invitee']);
  const base = await startApp(t, db, [['/dm', 'dm']]);
  const dm = await db.createGroupDm({
    hostId: users.host.id, member: [users.host.id, users.invitee.id],
    accepted: [users.host.id], title: 'invite-test',
  });
  const hostSend = await call(base, 'POST', `/dm/${dm.id}/messages`, tokens.host, { message: { content: 'hello' } });
  assert.equal(hostSend.status, 201);
  const before = await call(base, 'GET', `/dm/${dm.id}`, tokens.invitee);
  assert.equal(dmOf(before.body)?.is_accepted, false);
  assert.deepEqual(dmOf(before.body)?.post, []);
  const preSend = await call(base, 'POST', `/dm/${dm.id}/messages`, tokens.invitee, { message: { content: 'sneak in' } });
  assert.equal(preSend.status, 403);
  const after = await call(base, 'GET', `/dm/${dm.id}`, tokens.invitee);
  assert.equal(dmOf(after.body)?.is_accepted, false);
  assert.deepEqual(dmOf(after.body)?.post, []);
  const accept = await call(base, 'POST', `/dm/${dm.id}/accept`, tokens.invitee, {});
  assert.equal(accept.status, 200);
  const postSend = await call(base, 'POST', `/dm/${dm.id}/messages`, tokens.invitee, { message: { content: 'after accept' } });
  assert.equal(postSend.status, 201);
});

test('230: 1対1 DM の作成直後のホスト送信と always 招待の送信は変わらない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['host', 'fresh', 'alwaysUser'], {
    alwaysUser: { dm_invitation: 'always' },
  });
  const base = await startApp(t, db, [['/dm', 'dm']]);
  const created = await call(base, 'POST', '/dm', tokens.host, { member: [users.fresh.id] });
  assert.equal(created.status, 201);
  assert.equal(created.body?.created, true);
  const hostSend = await call(base, 'POST', `/dm/${created.body.dm.id}/messages`, tokens.host, { message: { content: 'first' } });
  assert.equal(hostSend.status, 201);
  const createdAlways = await call(base, 'POST', '/dm', tokens.host, { member: [users.alwaysUser.id] });
  assert.equal(createdAlways.status, 201);
  assert.equal(dmOf(createdAlways.body)?.is_accepted, true);
  const alwaysSend = await call(base, 'POST', `/dm/${createdAlways.body.dm.id}/messages`, tokens.alwaysUser, { message: { content: 'always here' } });
  assert.equal(alwaysSend.status, 201);
});

test('224: InMemory の getPostById は文字列IDを引ける。投票の取得・投票ができる', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['author', 'voter']);
  const post = await db.createPost({ userId: users.author.id, content: 'poll post' });
  const poll = await db.createPoll({
    postId: post.id, userId: users.author.id, title: 'q',
    options: ['a', 'b'], showResultsBeforeVoting: true,
  });
  assert.equal((await db.getPostById(post.id))?.id, post.id);
  assert.equal((await db.getPostById(String(post.id)))?.id, post.id);
  const base = await startApp(t, db, [['/polls', 'polls']]);
  const getPoll = await call(base, 'GET', `/polls/${poll.id}`, tokens.voter);
  assert.equal(getPoll.status, 200);
  let fullPollReads = 0;
  t.mock.method(db, 'getPollById', (...args) => {
    fullPollReads += 1;
    return InMemoryAdapter.prototype.getPollById.call(db, ...args);
  });
  const votePath = `/polls/${poll.id}/vote`;
  await db.toggleBlock(users.author.id, users.voter.id);
  const denied = await call(base, 'POST', votePath, tokens.voter, { option_ids: [2] });
  assert.equal(denied.status, 404);
  await db.toggleBlock(users.author.id, users.voter.id);

  const vote = await call(base, 'POST', votePath, tokens.voter, { option_ids: [1] });
  assert.equal(vote.status, 200);
  assert.deepEqual(vote.body.poll.my_votes, [1]);
  assert.equal(vote.body.poll.total_votes, 1);
  assert.equal(fullPollReads, 0);
});

test('238: 同一身元の繰り返し検証で PendingSignups は埋め尽くされない', async () => {
  class FakeGoogleProvider extends BaseAuthProvider {
    get name() { return 'google'; }
    async verify(req, payload = {}) {
      const who = payload.who || 'victim-1';
      return { success: true, identity: { authProvider: 'google', externalId: who, name: who }, profile: {} };
    }
  }
  const fakeConfig = { auth: { signupInvites: { required: true } } };
  const registry = { getProvider: (n) => (n === 'google' ? new FakeGoogleProvider() : null) };
  const authService = new AuthService({ registry, config: fakeConfig });
  const dbStub = { createUserWithSignupInvite: async () => { throw new Error('stub must not be called'); } };
  const binding = makeSignupToken();
  const signupBrowserBinding = () => ({ value: binding, refresh() {} });
  const resolveContext = { db: dbStub, signupBrowserBinding };
  let issued = 0;
  let unavailable = 0;
  for (let i = 0; i < 300; i++) {
    try {
      await authService.verifyAndResolveUser('google', {}, { who: 'victim-1' }, resolveContext);
    } catch (error) {
      if (error.signupPendingToken) issued++;
      else if (error.code === 'signup_unavailable') unavailable++;
      else throw error;
    }
  }
  assert.equal(issued, 300);
  assert.equal(unavailable, 0);
  assert.equal(authService.pendingSignups.records.size, 1);
  let otherToken = null;
  try {
    await authService.verifyAndResolveUser('google', {}, { who: 'victim-2' }, resolveContext);
  } catch (error) {
    otherToken = error.signupPendingToken || null;
  }
  assert.ok(otherToken);
  assert.equal(authService.pendingSignups.records.size, 2);
});

test('238: 同一身元の再検証では古い記録が置き換わり、新しいトークンで続けられる', () => {
  const ps = new PendingSignups();
  const binding = makeSignupToken();
  const identity = (who) => ({
    success: true, identity: { authProvider: 'google', externalId: who, name: who }, profile: {},
  });
  const t1 = ps.issue('google', binding, identity('retry-1'));
  const t2 = ps.issue('google', binding, identity('retry-1'));
  assert.equal(ps.records.size, 1);
  assert.notEqual(t1, t2);
  assert.throws(() => ps.take('google', binding, t1), (error) => error.code === 'signup_pending_invalid');
  const pending = ps.take('google', binding, t2);
  assert.equal(pending.authResult.identity.externalId, 'retry-1');
  const t3 = ps.issue('google', binding, identity('other-1'));
  assert.equal(ps.records.size, 2);
  assert.doesNotThrow(() => ps.take('google', binding, t3));
});

test('223: _fetchPollAggregates は同一クライアントへ逐次投げる', async () => {
  const adapter = new PostgresAdapter({});
  let inFlight = 0;
  let maxInFlight = 0;
  let calls = 0;
  adapter.pool = {
    async query(sql) {
      calls++;
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await sleep(20);
      inFlight--;
      if (sql.includes('COUNT(*)::int AS count')) return { rows: [{ poll_id: '1', option_id: 1, count: 2 }] };
      if (sql.includes('total_votes')) return { rows: [{ poll_id: '1', total_votes: 2, total_voters: 2 }] };
      return { rows: [] };
    },
  };
  const aggregates = await adapter._fetchPollAggregates(
    [{ id: 1, expires_at: null, closed: false, show_results_before_voting: true }],
  );
  assert.equal(calls, 3);
  assert.equal(maxInFlight, 1);
  const agg = aggregates.get('1');
  assert.equal(agg.totalVotes, 2);
  assert.equal(agg.totalVoters, 2);
  assert.deepEqual([...agg.voteCounts], [[1, 2]]);
});
