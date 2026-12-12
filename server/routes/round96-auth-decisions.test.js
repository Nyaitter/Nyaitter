'use strict';

// 候補39・41・44〜47・62〜67の回帰テスト。
// 決定の取り消し不可、承認の再利用、信頼IPの一覧・解除、ログアウトの巻き添え防止、
// 再認証の宛先正規化とコード直列化、鍵素材保存の直列化、設定マージ競合、
// グループ公開スペースの資格再確認を固定する。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const crypto = require('node:crypto');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { defaultRegistry } = require('../services/auth/AuthProviderRegistry');
const AuthService = require('../services/auth/AuthService');
const EmailAuthProvider = require('../services/auth/providers/EmailAuthProvider');
const WhatsAppAuthProvider = require('../services/auth/providers/WhatsAppAuthProvider');
const AttenAuthProvider = require('../services/auth/providers/AttenAuthProvider');
const { hashIp, hashApprovalPollToken } = require('../services/auth/LoginSecurityService');
const { isAuthAttemptPath } = require('../middleware/rateLimit');
const { setRememberedAccountsCookie } = require('../services/auth/RememberedAccountService');
const { canAccessSpace } = require('../services/SpaceService');
const { createSpaceMessageHandler } = require('../services/realtime/spaceMessageHandler');
const config = require('../config');
const authRouter = require('./auth');
const usersRouter = require('./users');
const impostersRouter = require('./imposters');
const dmRouter = require('./dm');

config.dm.e2eEnabled = true;

// コード固定の検証用メール方式。検証は遅延を挟んでから消費状態を見るため、
// 直列化されていない並行実行では同じコードが複数回通る。
const consumedCodes = new Set();
defaultRegistry.register({
  name: 'email',
  displayName: 'メールアドレス',
  canCreateAccount: true,
  isEnabled: () => true,
  initiate: async () => ({ success: true }),
  verify: async (req, payload) => {
    const email = String(payload.email || '').trim().toLowerCase();
    if (!email || payload.code !== '123456' || consumedCodes.has(email)) {
      return { success: false, error: '認証コードが一致しません。' };
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
    return { success: true, identity: { authProvider: 'email', externalId: email } };
  },
  consumeVerification: (authResult) => {
    if (authResult?.identity?.externalId) consumedCodes.add(authResult.identity.externalId);
  },
  resolveUser: async (db, authResult) => {
    const user = await db.findUserByAuthProvider('email', authResult.identity.externalId);
    if (!user) throw new Error('user not found');
    return user;
  },
});

const tick = () => new Promise((resolve) => setImmediate(resolve));

function delayMethods(db, names) {
  for (const name of names) {
    if (typeof db[name] !== 'function') continue;
    const orig = db[name].bind(db);
    db[name] = async (...args) => { await tick(); const r = await orig(...args); await tick(); return r; };
  }
}

let server;
let base;
let db;
let sm;

before(async () => {
  config.auth.methods.device.enabled = true;
  config.server.trustProxy = true;
  db = new InMemoryAdapter();
  sm = new SessionManager({ dbAdapter: db });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', authRouter);
  app.use('/users', usersRouter);
  app.use('/imposters', impostersRouter);
  app.use('/dm', dmRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function call(method, path, authToken, body, extraHeaders = {}) {
  const headers = { 'content-type': 'application/json', ...extraHeaders };
  if (authToken) headers.authorization = `Bearer ${authToken}`;
  const res = await fetch(base + path, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: await res.json().catch(() => ({})), headers: res.headers };
}

async function makeUser(scid, email) {
  const user = await db.createUser({ scid, name: scid, auth_provider: 'scratch' });
  if (email) await db.linkAuthProvider(user.id, 'email', email, {});
  return user;
}

async function makeSession(userId, metadata = {}) {
  return (await sm.createSession(userId, metadata)).token;
}

const b64 = (char, length) => char.repeat(length);
const material = (seed) => ({
  public_key: b64(seed, 100),
  wrapped_private_key: b64(seed.toLowerCase(), 120),
  salt: b64('s', 22),
  challenge: b64(seed.toLowerCase(), 80),
  kdf_params: { algorithm: 'PBKDF2-HMAC-SHA256', iterations: 1200000 },
});

async function issueDmAnswer(authToken) {
  const issued = await call('POST', '/dm/keys/challenge/answer', authToken, {});
  assert.equal(issued.status, 200);
  return issued.data.answer;
}

test('信頼済みIPを一覧でき、ipHashで個別に解除できる', async () => {
  const user = await makeUser('trust_list_user', 'trust-list@example.com');
  const token = await makeSession(user.id);
  const ipHash = hashIp('203.0.113.5');
  await db.trustLoginIp(user.id, { ipHash, ipMasked: '203.0.113.xxx' });

  const listed = await call('GET', '/auth/login-security/trusted-ips', token);
  assert.equal(listed.status, 200);
  assert.equal(listed.data.trusted_ips.length, 1);
  assert.equal(listed.data.trusted_ips[0].ip_hash, ipHash);
  assert.equal(listed.data.trusted_ips[0].ip_masked, '203.0.113.xxx');

  const bad = await call('DELETE', '/auth/login-security/trusted-ips/not-a-hash', token);
  assert.equal(bad.status, 400);

  const removed = await call('DELETE', `/auth/login-security/trusted-ips/${ipHash}`, token);
  assert.equal(removed.status, 200);
  assert.equal(removed.data.success, true);
  assert.equal(removed.data.trust_revoked, true);

  const after = await call('GET', '/auth/login-security/trusted-ips', token);
  assert.deepEqual(after.data.trusted_ips, []);

  const missing = await call('DELETE', `/auth/login-security/trusted-ips/${ipHash}`, token);
  assert.equal(missing.status, 404);
});

test('信頼IPの解除はそのIPのセッションも無効化する', async () => {
  const user = await makeUser('trust_revoke_user', 'trust-revoke@example.com');
  const ipHash = hashIp('203.0.113.6');
  await db.trustLoginIp(user.id, { ipHash, ipMasked: '203.0.113.xxx' });
  const session = await sm.createSession(user.id, { ipHash, ipMasked: '203.0.113.xxx' });
  const ownerToken = await makeSession(user.id);

  const removed = await call('DELETE', `/auth/login-security/trusted-ips/${ipHash}`, ownerToken);
  assert.equal(removed.status, 200);
  assert.equal(removed.data.invalidated, 1);
  assert.equal(await sm.validateToken(session.token), null);
});

test('ログアウトでBearerとCookieの持ち主が食い違っても他人のセッションは残る', async () => {
  const userA = await makeUser('logout_a', 'logout-a@example.com');
  const userB = await makeUser('logout_b', 'logout-b@example.com');
  const tokenA = await makeSession(userA.id);
  const tokenB = await makeSession(userB.id);

  let rememberedCookie = '';
  const mockRes = {
    cookie: (name, value) => { rememberedCookie = `${name}=${encodeURIComponent(value)}`; },
    clearCookie: () => {},
  };
  setRememberedAccountsCookie(mockRes, [
    { token: tokenA, userId: userA.id },
    { token: tokenB, userId: userB.id },
  ]);

  const res = await call('POST', '/auth/logout', tokenB, {}, {
    cookie: `nyaitter_session=${tokenA}; ${rememberedCookie}`,
  });
  assert.equal(res.status, 200);
  assert.notEqual(await sm.validateToken(tokenA), null);
  assert.equal(await sm.validateToken(tokenB), null);
});

test('ログイン承認の決着後の再決定は409で現在の状態を返す', async () => {
  const user = await makeUser('approval_decision_user', 'approval-decision@example.com');
  const token = await makeSession(user.id);
  const approval = await db.createLoginApproval({
    userId: user.id,
    ipHash: hashIp('203.0.113.8'),
    ipMasked: '203.0.113.xxx',
    userAgent: 'test',
    authProvider: 'email',
    pollTokenHash: hashApprovalPollToken('poll-token-1234567890'),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });

  const approved = await call('POST', `/auth/login-approvals/${approval.id}/decision`, token, { decision: 'approve' });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.approval.status, 'approved');

  const again = await call('POST', `/auth/login-approvals/${approval.id}/decision`, token, { decision: 'approve' });
  assert.equal(again.status, 409);
  assert.equal(again.data.approval.status, 'approved');

  const denied = await call('POST', `/auth/login-approvals/${approval.id}/decision`, token, { decision: 'deny' });
  assert.equal(denied.status, 409);
  assert.equal(denied.data.approval.status, 'approved');
});

test('デバイス認証の決着後の再決定は409で現在の状態を返す', async () => {
  const user = await makeUser('device_decision_user', 'device-decision@example.com');
  const token = await makeSession(user.id);
  const request = await db.createDeviceLoginRequest({
    codeHash: crypto.createHash('sha256').update('123456').digest('hex'),
    ipHash: hashIp('203.0.113.8'),
    ipMasked: '203.0.113.xxx',
    userAgent: 'test',
    pollTokenHash: hashApprovalPollToken('poll-token-1234567890'),
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  });

  const approved = await call('POST', `/auth/device/requests/${request.id}/decision`, token, { decision: 'approve' });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.request.status, 'approved');

  const denied = await call('POST', `/auth/device/requests/${request.id}/decision`, token, { decision: 'deny' });
  assert.equal(denied.status, 409);
  assert.equal(denied.data.request.status, 'approved');
});

test('復旧の承認は決着後に409、ブロックは承認済みからも成功する', async () => {
  const user = await makeUser('recovery_decision_user', 'recovery-decision@example.com');
  const token = await makeSession(user.id);
  const request = await db.createAccountRecoveryRequest({
    userId: user.id,
    ipHash: hashIp('203.0.113.9'),
    ipMasked: '203.0.113.xxx',
    userAgent: 'test',
    authProvider: 'email',
    requestTokenHash: hashApprovalPollToken('recovery-token-1234567890'),
    trustScore: 50,
    waitUntil: new Date(Date.now() + 6 * 24 * 3600 * 1000),
  });

  const approved = await call('POST', `/auth/account-recovery/${request.id}/decision`, token, { decision: 'approve' });
  assert.equal(approved.status, 200);
  assert.equal(approved.data.recovery.status, 'approved');

  const again = await call('POST', `/auth/account-recovery/${request.id}/decision`, token, { decision: 'approve' });
  assert.equal(again.status, 409);
  assert.equal(again.data.recovery.status, 'approved');

  const blocked = await call('POST', `/auth/account-recovery/${request.id}/decision`, token, { decision: 'block' });
  assert.equal(blocked.status, 200);
  assert.equal(blocked.data.recovery.status, 'blocked');

  const blockedAgain = await call('POST', `/auth/account-recovery/${request.id}/decision`, token, { decision: 'block' });
  assert.equal(blockedAgain.status, 200);
  assert.equal(blockedAgain.data.recovery.status, 'blocked');
});

test('同じIPからの繰り返しログイン試行は承認と通知を再利用する', async () => {
  const user = await makeUser('approval_reuse_user', 'approval-reuse@example.com');
  const ip = '203.0.113.16';
  // 初回ログインでIPを信頼させ、未知IP拒否を有効化してから全セッションを切る。
  const first = await call('POST', '/auth/email/verify', null, { email: 'approval-reuse@example.com', code: '123456' }, { 'x-forwarded-for': ip });
  assert.equal(first.status, 200);
  await db.updateUserProfile(user.id, { settings: { reject_unknown_login: true } });
  await db.invalidateAllSessions(user.id);

  const otherIp = '203.0.113.17';
  const attempt1 = await call('POST', '/auth/email/verify', null, { email: 'approval-reuse@example.com', code: '123456' }, { 'x-forwarded-for': otherIp });
  assert.equal(attempt1.status, 202);
  assert.equal(attempt1.data.approval_required, true);
  const approvalId = attempt1.data.approval_id;
  const token1 = attempt1.data.approval_token;

  const attempt2 = await call('POST', '/auth/email/verify', null, { email: 'approval-reuse@example.com', code: '123456' }, { 'x-forwarded-for': otherIp });
  assert.equal(attempt2.status, 202);
  assert.equal(attempt2.data.approval_id, approvalId);
  assert.notEqual(attempt2.data.approval_token, token1);
  const token2 = attempt2.data.approval_token;

  const notifications = await db.getNotifications(user.id, 50, 0);
  assert.equal(notifications.filter((n) => n.type === 'login_approval').length, 1);

  // 回転前のトークンは使えず、回転後のトークンでポーリングできる。
  const stale = await call('POST', `/auth/login-approvals/${approvalId}/poll`, null, { approval_token: token1 });
  assert.equal(stale.status, 404);
  const pending = await call('POST', `/auth/login-approvals/${approvalId}/poll`, null, { approval_token: token2 }, { 'x-forwarded-for': otherIp });
  assert.equal(pending.status, 202);
  assert.equal(pending.data.pending, true);

  const ownerToken = await makeSession(user.id);
  const decided = await call('POST', `/auth/login-approvals/${approvalId}/decision`, ownerToken, { decision: 'approve' });
  assert.equal(decided.status, 200);
  const completed = await call('POST', `/auth/login-approvals/${approvalId}/poll`, null, { approval_token: token2 }, { 'x-forwarded-for': otherIp });
  assert.equal(completed.status, 200);
  assert.equal(completed.data.success, true);
});

test('復旧の完了時に所有者へ完了通知が届く', async () => {
  const user = await makeUser('recovery_notify_user', 'recovery-notify@example.com');
  const ip = '203.0.113.20';
  const ipHash = hashIp(ip);
  const rawToken = 'recovery-token-1234567890abcdef';
  const request = await db.createAccountRecoveryRequest({
    userId: user.id,
    ipHash,
    ipMasked: '203.0.113.xxx',
    userAgent: 'test',
    authProvider: 'email',
    requestTokenHash: hashApprovalPollToken(rawToken),
    trustScore: 50,
    waitUntil: new Date(Date.now() + 6 * 24 * 3600 * 1000),
  });

  const ownerToken = await makeSession(user.id);
  const decided = await call('POST', `/auth/account-recovery/${request.id}/decision`, ownerToken, { decision: 'approve' });
  assert.equal(decided.status, 200);

  const before = (await db.getNotifications(user.id, 50, 0))
    .filter((n) => n.type === 'account_recovery_completed').length;
  const polled = await call('POST', `/auth/account-recovery/${request.id}/poll`, null, { recovery_token: rawToken }, { 'x-forwarded-for': ip });
  assert.equal(polled.status, 200);
  const after = (await db.getNotifications(user.id, 50, 0))
    .filter((n) => n.type === 'account_recovery_completed');
  assert.equal(after.length, before + 1);
  assert.equal(after[0].target?.value, `#account-recovery/${request.id}`);
});

test('再認証の宛先照合は方式ごとの正規化で行う', async () => {
  const service = new AuthService({ config: {} });
  const user = await makeUser('reauth_norm_user', 'victim-name@example.com');

  // ハイフンを落とした別アドレスは一致させない。
  await assert.rejects(
    service.assertReauthProvider('email', user.id, db, { email: 'victimname@example.com' }),
    (err) => err.code === 'reauth_destination_mismatch',
  );
  const provider = await service.assertReauthProvider('email', user.id, db, { email: 'victim-name@example.com' });
  assert.equal(provider.name, 'email');

  // 方式ごとの正規化そのものを確認する。
  assert.equal(new EmailAuthProvider().normalizeDestination('Victim-Name@Example.com'), 'victim-name@example.com');
  assert.equal(new WhatsAppAuthProvider().normalizeDestination('+81 90-1234-5678'), '+819012345678');
  assert.equal(new AttenAuthProvider().normalizeDestination('@FooBar'), 'foobar');

  // 電話番号は区切り文字の表記ゆれだけを吸収する。
  const phoneUser = await makeUser('reauth_phone_user', null);
  await db.linkAuthProvider(phoneUser.id, 'whatsapp', '+819012345678', {});
  const stubRegistry = { getProvider: (name) => (name === 'whatsapp' ? new WhatsAppAuthProvider() : null) };
  const phoneService = new AuthService({ registry: stubRegistry, config: {} });
  const phoneProvider = await phoneService.assertReauthProvider('whatsapp', phoneUser.id, db, { phone: '+81 90-1234-5678' });
  assert.equal(phoneProvider.name, 'whatsapp');
});

test('reauth経路は認証試行リミッターの対象になる', () => {
  assert.equal(isAuthAttemptPath('/reauth/email/initiate'), true);
  assert.equal(isAuthAttemptPath('/reauth/email/verify'), true);
  assert.equal(isAuthAttemptPath('/reauth/email/other'), false);
  assert.equal(isAuthAttemptPath('/email/initiate'), true);
  assert.equal(isAuthAttemptPath('/email/verify'), true);
});

test('同じコードでの並行再認証は1回だけ成功する', async () => {
  const user = await makeUser('reauth_race_user', 'reauth-race@example.com');
  const token = await makeSession(user.id);
  const results = await Promise.all([
    call('POST', '/auth/reauth/email/verify', token, { email: 'reauth-race@example.com', code: '123456' }),
    call('POST', '/auth/reauth/email/verify', token, { email: 'reauth-race@example.com', code: '123456' }),
  ]);
  const statuses = results.map((r) => r.status).sort();
  assert.deepEqual(statuses, [200, 400]);
});

test('鍵素材の並行リセットは1回だけ成功する', async () => {
  const user = await makeUser('dmkey_race_user', 'dmkey-race@example.com');
  const token = await makeSession(user.id);
  const initiated = await call('POST', '/auth/reauth/email/initiate', token, { email: 'dmkey-race@example.com' });
  assert.equal(initiated.status, 200);
  const verified = await call('POST', '/auth/reauth/email/verify', token, { email: 'dmkey-race@example.com', code: '123456' });
  assert.equal(verified.status, 200);
  await issueDmAnswer(token);

  const results = await Promise.all([
    call('POST', '/dm/keys/reset', token, material('D')),
    call('POST', '/dm/keys/reset', token, material('E')),
  ]);
  const okCount = results.filter((r) => r.status === 200).length;
  assert.equal(okCount, 1);
});

test('PUT /me と共同運用者の削除が並行しても除去済みメンバーは復活しない', async () => {
  const parent = await makeUser('imposter_race_parent', 'imposter-race-parent@example.com');
  const editor = await makeUser('imposter_race_editor', 'imposter-race-editor@example.com');
  const imposter = await db.createUser({
    scid: 'imposter_race_imp',
    name: 'race-imp',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [{ user_id: editor.id, role: 'editor' }] } },
  });
  delayMethods(db, ['getUserById', 'updateUserProfile']);
  const parentToken = await makeSession(parent.id);
  const imposterToken = await makeSession(imposter.id);

  const results = await Promise.all([
    call('PUT', '/users/me', imposterToken, { settings: {} }),
    call('DELETE', `/imposters/${imposter.id}/members/${editor.id}`, parentToken),
  ]);
  assert.equal(results[0].status, 200);
  assert.equal(results[1].status, 200);
  const stored = await db.getUserById(imposter.id);
  assert.deepEqual(stored.settings.imposter.members, []);
});

test('グループ公開スペースは禁止済みメンバーに詳細とボイス経路を閉ざす', async () => {
  const owner = await makeUser('space_owner', 'space-owner@example.com');
  const member = await makeUser('space_member', 'space-member@example.com');
  const group = await db.createGroup({ id: 'group-41', ownerId: owner.id, name: 'g41', visibility: 'private' });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: member.id, status: 'active' });
  const space = await db.createSpace({
    id: '11111111-1111-4111-8111-111111111111',
    ownerId: owner.id,
    name: 'stage41',
    visibility: 'group',
    groupId: group.id,
  });
  await db.createSpaceMember({ spaceId: space.id, userId: member.id, role: 'member' });

  const membership = await db.getSpaceMember(space.id, member.id);
  assert.equal(await canAccessSpace(db, space, member.id, membership), true);

  await db.updateGroupMembership(group.id, member.id, { status: 'banned' });
  assert.equal(await canAccessSpace(db, space, member.id, membership), false);
  assert.equal(await canAccessSpace(db, space, owner.id, await db.getSpaceMember(space.id, owner.id)), true);

  const sent = [];
  const subscribed = [];
  const handler = createSpaceMessageHandler({
    getDb: () => db,
    realtimeConnections: {
      subscribeToSpace: (userId, spaceId) => subscribed.push([userId, spaceId]),
      joinSpaceVoice: () => ({}),
    },
    cachedLookup: (key, loader) => loader(),
  });
  const ws = { readyState: 1, send: (text) => sent.push(JSON.parse(text)) };
  await handler(ws, member.id, { type: 'space:subscribe', spaceId: space.id });
  assert.ok(sent.some((message) => message.type === 'space:error'));
  assert.equal(subscribed.length, 0);

  sent.length = 0;
  await handler(ws, owner.id, { type: 'space:subscribe', spaceId: space.id });
  assert.equal(sent.filter((message) => message.type === 'space:error').length, 0);
  assert.equal(subscribed.length, 1);
});
