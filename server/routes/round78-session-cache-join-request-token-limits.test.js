'use strict';

// 第78ラウンドC: セッション失効後の記憶済みアカウント再利用、
// グループ参加申請の保留総量、トークン最終利用時刻の書き込み増幅を防ぐ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const { setRememberedAccountsCookie } = require('../services/auth/RememberedAccountService');
const authRouter = require('./auth');
const groupsRouter = require('./groups');

async function startApp(db) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', authRouter);
  app.use('/groups', groupsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

function rememberedCookie(accounts) {
  let value = null;
  const res = {
    cookie: (_name, cookieValue) => { value = cookieValue; },
    clearCookie: () => {},
  };
  setRememberedAccountsCookie(res, accounts);
  return `nyaitter_accounts=${encodeURIComponent(value)}`;
}

test('セッションを切断したら記憶済みアカウント一覧にも残らない', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'owner' });
  const sessionManager = new SessionManager({ dbAdapter: db });
  const remembered = await sessionManager.createSession(user.id, {});
  const current = await sessionManager.createSession(user.id, {});
  const sessions = await db.getUserSessions(user.id);
  const rememberedSession = sessions.find(
    (session) => session.token === SessionManager.hashToken(remembered.token),
  );
  assert.ok(rememberedSession);

  const { server, base } = await startApp(db);
  t.after(() => server.close());
  const cookie = rememberedCookie([{ token: remembered.token, userId: user.id }]);

  const before = await fetch(`${base}/auth/accounts`, { headers: { cookie } });
  assert.equal(before.status, 200);
  assert.equal((await before.json()).accounts.length, 1);

  const revoke = await fetch(`${base}/auth/sessions/${rememberedSession.id}`, {
    method: 'DELETE',
    headers: { cookie: `nyaitter_session=${current.token}` },
  });
  assert.equal(revoke.status, 200);

  const after = await fetch(`${base}/auth/accounts`, { headers: { cookie } });
  assert.equal(after.status, 200);
  assert.equal((await after.json()).accounts.length, 0);
});

test('グループ参加申請の保留総量に上限がある', async (t) => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'group-owner' });
  const joiner = await db.createUser({ name: 'joiner' });
  const groupId = crypto.randomUUID();
  await db.createGroup({
    id: groupId, ownerId: owner.id, name: 'invite-only', visibility: 'invite',
  });
  for (let i = 0; i < 2; i += 1) {
    const applicant = await db.createUser({ name: `applicant${i}` });
    await db.createGroupJoinRequest({
      id: crypto.randomUUID(), groupId, userId: applicant.id, status: 'pending',
    });
  }
  const session = await new SessionManager({ dbAdapter: db }).createSession(joiner.id, {});

  const previous = config.limits.groupMaxPendingJoinRequests;
  config.limits.groupMaxPendingJoinRequests = 2;
  t.after(() => { config.limits.groupMaxPendingJoinRequests = previous; });

  const { server, base } = await startApp(db);
  t.after(() => server.close());
  const response = await fetch(`${base}/groups/${groupId}/join`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      cookie: `nyaitter_session=${session.token}`,
    },
    body: '{}',
  });
  assert.equal(response.status, 409);
  const pending = await db.getGroupJoinRequests({ groupId, status: 'pending', limit: 10 });
  assert.equal(pending.length, 2);
});

test('Botトークンと連携アプリトークンの最終利用時刻を毎回書き込まない', async () => {
  const recent = new Date().toISOString();
  let botUpdates = 0;
  const botRaw = 'a'.repeat(64);
  const botDb = {
    getBotTokenById: async () => ({
      tokenId: 'bot1',
      userId: 1,
      name: 'bot',
      tokenHash: crypto.createHash('sha256').update(botRaw).digest('hex'),
      lastUsedAt: recent,
    }),
    updateBotTokenLastUsed: async () => { botUpdates += 1; },
  };
  const botManager = new BotTokenManager({ dbAdapter: botDb });
  const botToken = `${config.auth.botTokenPrefix}bot1_${botRaw}`;
  assert.ok(await botManager.validateBotToken(botToken));
  assert.ok(await botManager.validateBotToken(botToken));
  assert.equal(botUpdates, 0);

  // 古い記録では一度だけ書き、記録が読み直せなくても短時間に繰り返さない。
  let staleBotUpdates = 0;
  const staleBotDb = {
    getBotTokenById: async () => ({
      tokenId: 'bot2',
      userId: 1,
      name: 'bot',
      tokenHash: crypto.createHash('sha256').update(botRaw).digest('hex'),
      lastUsedAt: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
    }),
    updateBotTokenLastUsed: async () => { staleBotUpdates += 1; },
  };
  const staleBotManager = new BotTokenManager({ dbAdapter: staleBotDb });
  const staleBotToken = `${config.auth.botTokenPrefix}bot2_${botRaw}`;
  assert.ok(await staleBotManager.validateBotToken(staleBotToken));
  assert.ok(await staleBotManager.validateBotToken(staleBotToken));
  assert.equal(staleBotUpdates, 1);

  let appUpdates = 0;
  const appRaw = 'b'.repeat(64);
  const appDb = {
    getAuthorizedAppByAccessTokenId: async () => ({
      id: 7,
      userId: 1,
      appId: 'app1',
      appName: 'app',
      scopes: [],
      accessTokenHash: crypto.createHash('sha256').update(appRaw).digest('hex'),
      lastUsedAt: recent,
    }),
    updateAuthorizedAppLastUsed: async () => { appUpdates += 1; },
  };
  const authManager = new NyaitterAuthManager({ dbAdapter: appDb });
  assert.ok(await authManager.validateAccessToken(`nyauth_app1_${appRaw}`, appDb));
  assert.ok(await authManager.validateAccessToken(`nyauth_app1_${appRaw}`, appDb));
  assert.equal(appUpdates, 0);
});

test('account list reveals an imposter parent only when that parent session is present',async t=>{
 const db=new InMemoryAdapter(), owner=await db.createUser({name:'owner'}),operator=await db.createUser({name:'operator'}),other=await db.createUser({name:'other'});
 const makeChild=parent=>db.createUser({name:'child',auth_provider:'imposter',settings:{imposter:{parent_id:parent.id,members:[{user_id:operator.id,role:'editor'}]}}});
 const child1=await makeChild(owner),child2=await makeChild(owner),child3=await makeChild(other);
 const sm=new SessionManager({dbAdapter:db}); const remembered=async user=>({token:(await sm.createSession(user.id,{})).token,userId:user.id});
 const own=await remembered(owner),op=await remembered(operator),oth=await remembered(other);
 const {server,base}=await startApp(db);t.after(()=>server.close());
 const get=async rows=>{const res=await fetch(base+'/auth/accounts',{headers:{cookie:rememberedCookie(rows)}});assert.equal(res.status,200);return new Map((await res.json()).accounts.map(a=>[a.id,a]));};
 let rows=await get([op,own,oth]);assert.equal(rows.get(child1.id).imposter_parent_id,owner.id);assert.equal(rows.get(child2.id).imposter_parent_id,owner.id);assert.equal(rows.get(child3.id).imposter_parent_id,other.id);assert.equal(rows.get(owner.id).imposter_parent_id,null);assert.equal(rows.get(child1.id).automatic_imposter,true);
 rows=await get([op]);for(const child of [child1,child2,child3]){assert.equal(rows.get(child.id).imposter_parent_id,null);assert.equal(rows.get(child.id).imposter_role,'editor');assert.equal('settings' in rows.get(child.id),false);}
});
