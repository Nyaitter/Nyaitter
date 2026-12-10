'use strict';

// インポスターの共同運用メンバーに総数上限があることと、追加・削除が
// 同時に走っても削除済みメンバーが古い配列の書き戻しで復活しないことの
// 回帰テスト。メンバーは settings JSON に埋め込まれ一覧応答にも全件
// 含まれるため、上限がないと際限なく膨らむ。削除はセッション無効化まで
// 行う設計なので、復活は認可境界の問題になる。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const impostersRouter = require('./imposters');

async function setup(t, memberNames = []) {
  const db = new InMemoryAdapter();
  const parent = await db.createUser({ name: 'parent' });
  const memberUsers = [];
  for (const name of memberNames) memberUsers.push(await db.createUser({ name }));
  const members = memberUsers.map((user) => ({ user_id: user.id, role: 'editor' }));
  const imposter = await db.createUser({
    name: 'imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members } },
  });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const parentSession = await sessionManager.createSession(parent.id, {});
  const imposterSession = await sessionManager.createSession(imposter.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.realtime = { closeUser() {} };
  app.use('/imposters', impostersRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const headers = { authorization: `Bearer ${parentSession.token}`, 'content-type': 'application/json' };
  return {
    db, parent, imposter, memberUsers, sessionManager, imposterSession, base, headers,
    addMember: (userId, role = 'editor') => fetch(`${base}/imposters/${imposter.id}/members`, {
      method: 'POST', headers, body: JSON.stringify({ user_id: userId, role }),
    }),
    removeMember: (userId) => fetch(`${base}/imposters/${imposter.id}/members/${userId}`, {
      method: 'DELETE', headers,
    }),
    storedMembers: async () => (await db.getUserById(imposter.id)).settings.imposter.members,
  };
}

// 最初の updateUserProfile を、古いメンバー配列を読み終えた時点で止める。
function holdFirstProfileUpdate(db) {
  const original = db.updateUserProfile.bind(db);
  let release;
  let held = false;
  const gate = new Promise((resolve) => { release = resolve; });
  db.updateUserProfile = async (...args) => {
    if (!held) {
      held = true;
      await gate;
    }
    return original(...args);
  };
  return {
    release,
    async waitHeld() {
      for (let i = 0; i < 200 && !held; i++) await new Promise((r) => setTimeout(r, 5));
      assert.equal(held, true);
    },
  };
}

test('共同運用メンバーの総数上限を超えて追加できない', async (t) => {
  assert.ok(Number.isInteger(config.limits.imposterMembersPerImposter)
    && config.limits.imposterMembersPerImposter > 0, 'メンバー総数上限の設定がない');
  const previous = config.limits.imposterMembersPerImposter;
  config.limits.imposterMembersPerImposter = 2;
  t.after(() => { config.limits.imposterMembersPerImposter = previous; });

  const ctx = await setup(t);
  const a = await ctx.db.createUser({ name: 'a' });
  const b = await ctx.db.createUser({ name: 'b' });
  const c = await ctx.db.createUser({ name: 'c' });
  assert.equal((await ctx.addMember(a.id)).status, 200);
  assert.equal((await ctx.addMember(b.id)).status, 200);
  const over = await ctx.addMember(c.id);
  assert.equal(over.status, 409, await over.clone().text());
  assert.deepEqual((await ctx.storedMembers()).map((m) => m.user_id), [a.id, b.id]);

  // 上限到達中でも既存メンバーのロール変更はできる。
  assert.equal((await ctx.addMember(a.id, 'manager')).status, 200);
  assert.equal((await ctx.storedMembers()).find((m) => m.user_id === a.id).role, 'manager');

  // 1人外せば再び追加できる。
  assert.equal((await ctx.removeMember(b.id)).status, 200);
  assert.equal((await ctx.addMember(c.id)).status, 200);
  assert.deepEqual((await ctx.storedMembers()).map((m) => m.user_id), [a.id, c.id]);
});

test('同時追加でも総数上限を超えない', async (t) => {
  const previous = config.limits.imposterMembersPerImposter;
  config.limits.imposterMembersPerImposter = 2;
  t.after(() => { config.limits.imposterMembersPerImposter = previous; });

  const ctx = await setup(t, ['kept']);
  const a = await ctx.db.createUser({ name: 'a' });
  const b = await ctx.db.createUser({ name: 'b' });

  const hold = holdFirstProfileUpdate(ctx.db);
  const first = ctx.addMember(a.id);
  await hold.waitHeld();
  const second = ctx.addMember(b.id);
  await new Promise((r) => setTimeout(r, 50));
  hold.release();
  const statuses = [(await first).status, (await second).status].sort();
  assert.deepEqual(statuses, [200, 409]);
  assert.equal((await ctx.storedMembers()).length, 2);
});

test('追加と削除が競合しても削除済みメンバーが復活しない', async (t) => {
  const ctx = await setup(t, ['editor']);
  const [keptEditor] = ctx.memberUsers;
  const newcomer = await ctx.db.createUser({ name: 'newcomer' });

  const hold = holdFirstProfileUpdate(ctx.db);
  const add = ctx.addMember(newcomer.id);
  await hold.waitHeld();
  const remove = ctx.removeMember(keptEditor.id);
  await new Promise((r) => setTimeout(r, 50));
  hold.release();
  assert.equal((await add).status, 200);
  assert.equal((await remove).status, 200);
  assert.deepEqual(await ctx.storedMembers(), [{ user_id: newcomer.id, role: 'editor' }]);
  // 削除に伴うセッション無効化も行われている。
  assert.equal(await ctx.sessionManager.validateToken(ctx.imposterSession.token), null);
});
