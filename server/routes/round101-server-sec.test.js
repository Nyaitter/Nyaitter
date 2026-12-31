'use strict';

// 第101ラウンド（サーバー認可・可視性）の回帰テスト。InMemory + 実ルーター。
// 161: 投票「その他」の記名露出。162: 凍結・検索除外・ブロック作者の Hub セット露出。
// 163: ban・leave 時の speaker_ids 残存。164・165: 鍵アカウントのいいね／スター一覧と counts。
// 167: 人間ブラウザ分岐の canViewPost。168・189: DM 送信時と受諾時のブロック確認。
// 169: クライアント作成 DM 通知の裏付け。170: 参照中のキーへの PUT・DELETE。
// 171: 非公開グループの 404 統一。172: ゲスト分岐の allow_guest_join・status・banned_guest_keys。
// 174・190: 参加申請・公開グループ直接参加のブロック確認。175: 鍵アカウントのプレゼンス。
// 176: 管理者の通知迂回。177・178: NyaitterAuth の束縛。179: hub lookup のスコープ。
// 180: ice-servers の資格情報。191: 検索・ランキング・おすすめの freeze 除外。

const assert = require('node:assert/strict');
const { test, beforeEach } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { CallService } = require('../services/CallService');
const { getPresenceForUsers } = require('../services/PresenceService');
const { requiredScopesFor } = require('../middleware/appScopeGuard');
const { NyaitterAuthManager, resetStore } = require('../services/auth/fixtures/nyaitterAuth');
const config = require('../config');

config.dm.e2eEnabled = false;

beforeEach(resetStore);

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, token, body = undefined, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual',
  });
  let parsed = null;
  try { parsed = await res.json(); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed, location: res.headers.get('location') };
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

async function lockUser(db, userId) {
  const user = db.users.get(Number(userId));
  user.settings = { ...(user.settings || {}), lock: true };
}

async function freezeUser(db, userId) {
  await db.updateUserProfile(userId, { freeze: '2030-01-01T00:00:00.000Z' });
}

async function blockUser(db, blockerId, blockedId) {
  const user = db.users.get(Number(blockerId));
  user.block = [...(user.block || []), Number(blockedId)];
}

test('161: その他投票の自由記述に記名が付かない', async () => {
  const db = new InMemoryAdapter();
  const { users } = await makeUsers(db, ['author', 'voter']);
  const post = await db.createPost({ userId: users.author.id, content: 'poll post' });
  const poll = await db.createPoll({
    postId: post.id, userId: users.author.id, title: 'q',
    options: ['a', 'b'], allowOther: true, showResultsBeforeVoting: true,
  });
  const result = await db.votePoll({ pollId: poll.id, userId: users.voter.id, optionIds: [-1], otherText: 'free text' });
  assert.deepEqual(result.other_votes, [{ text: 'free text' }]);
});

test('162: 凍結・検索除外・ブロック作者の Hub セットが見えなくなる', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['frozen', 'shadowed', 'blocked', 'viewer', 'plain']);
  await freezeUser(db, users.frozen.id);
  await db.updateUserProfile(users.shadowed.id, { shadow: true });
  await blockUser(db, users.viewer.id, users.blocked.id);
  for (const [id, owner] of [['frozen-set', users.frozen], ['shadow-set', users.shadowed], ['blocked-set', users.blocked], ['plain-set', users.plain]]) {
    await db.createHubEmojiSet({
      id, name: id, ownerId: owner.id, ownerName: owner.name,
      createdAt: Date.now(), likedBy: [], emojis: [{ id: 'e1', name: 'e1', format: 'png', key: 'attachments/1/x' }],
    });
  }
  await db.createHubTheme({
    id: 'frozen-theme', name: 't', ownerId: users.frozen.id, ownerName: 'frozen',
    createdAt: Date.now(), likedBy: [], colors: {},
  });
  const base = await startApp(t, db);

  const list = await call(base, 'GET', '/hub/emoji-sets', tokens.viewer);
  assert.equal(list.status, 200);
  assert.deepEqual(list.body.sets.map((s) => s.id), ['plain-set']);

  const detail = await call(base, 'GET', '/hub/emoji-sets/frozen-set', tokens.viewer);
  assert.equal(detail.status, 404);
  const blockedDetail = await call(base, 'GET', '/hub/emoji-sets/blocked-set', tokens.viewer);
  assert.equal(blockedDetail.status, 404);
  const plainDetail = await call(base, 'GET', '/hub/emoji-sets/plain-set', tokens.viewer);
  assert.equal(plainDetail.status, 200);

  await db.createHubEmojiSet({
    ...await db.getHubEmojiSet('plain-set'), id: 'another-plain-set',
  });
  const setReads = t.mock.method(db, 'getHubEmojiSetsByIds');
  const ownerReads = t.mock.method(db, 'getUsersByIds');
  const blockReads = t.mock.method(db, 'getUsersBlockListsByIds');
  const ids = ['plain-set', 'frozen-set', ...Array.from({ length: 198 }, (_, i) => `missing-${i}`),
    'another-plain-set', 'shadow-set', 'blocked-set'];
  const lookup = await call(base, 'POST', '/hub/emoji-sets/lookup', tokens.viewer, { ids });
  assert.equal(lookup.status, 200);
  assert.deepEqual(lookup.body.sets.map((s) => s.id), ['plain-set', 'another-plain-set']);
  assert.deepEqual(setReads.mock.calls.map(call => call.arguments[0].length), [200, 3]);
  assert.equal(ownerReads.mock.callCount(), 1);
  assert.equal(blockReads.mock.callCount(), 1);

  const image = await call(base, 'GET', '/hub/emoji-file/frozen-set/e1');
  assert.equal(image.status, 404);

  const themeDetail = await call(base, 'GET', '/hub/themes/frozen-theme', tokens.viewer);
  assert.equal(themeDetail.status, 404);

  // 作者本人には自分のセットが見える。
  const ownDetail = await call(base, 'GET', '/hub/emoji-sets/frozen-set', tokens.frozen);
  assert.equal(ownDetail.status, 200);
});

test('163: グループ脱退で speaker_ids から外れる', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'member']);
  const group = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174101', ownerId: users.owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: users.owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: users.member.id, status: 'active' });
  const space = await db.createSpace({ ownerId: users.owner.id, name: 'stage', visibility: 'group', groupId: group.id });
  await db.updateSpace(space.id, { stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [users.member.id] }) });
  const base = await startApp(t, db);

  const leave = await call(base, 'POST', `/groups/${group.id}/leave`, tokens.member, {});
  assert.equal(leave.status, 200, JSON.stringify(leave.body));
  const stored = await db.getSpaceById(space.id);
  assert.deepEqual(JSON.parse(stored.stage_settings).speaker_ids, []);
});

test('164: 鍵アカウントのいいね一覧はフォロワーと本人だけ', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['locked', 'follower', 'outsider']);
  await lockUser(db, users.locked.id);
  const lockedRow = db.users.get(Number(users.locked.id));
  lockedRow.settings = { ...lockedRow.settings, show_like: true, show_star: true };
  await db.toggleFollow(users.follower.id, users.locked.id);
  const base = await startApp(t, db);

  const outsider = await call(base, 'GET', `/users/${users.locked.id}/likes`, tokens.outsider);
  assert.equal(outsider.status, 403);
  const stars = await call(base, 'GET', `/users/${users.locked.id}/stars`, tokens.outsider);
  assert.equal(stars.status, 403);
  const follower = await call(base, 'GET', `/users/${users.locked.id}/likes`, tokens.follower);
  assert.equal(follower.status, 200);
  const self = await call(base, 'GET', `/users/${users.locked.id}/likes`, tokens.locked);
  assert.equal(self.status, 200);
});

test('165: 鍵アカウントの counts は非フォロワーに全件 0 を返す', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['locked', 'follower', 'outsider']);
  await lockUser(db, users.locked.id);
  await db.toggleFollow(users.follower.id, users.locked.id);
  await db.createPost({ userId: users.locked.id, content: 'hello' });
  const base = await startApp(t, db);

  const outsider = await call(base, 'GET', `/users/${users.locked.id}/counts`, tokens.outsider);
  assert.deepEqual(outsider.body, { post_count: 0, media_count: 0, follower_count: 0, following_count: 0 });
  const follower = await call(base, 'GET', `/users/${users.locked.id}/counts`, tokens.follower);
  assert.equal(follower.body.post_count, 1);
  assert.equal(follower.body.follower_count, 1);
});

test('167: 人間ブラウザでも見られない投稿は 404 になる', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['locked', 'outsider']);
  await lockUser(db, users.locked.id);
  const post = await db.createPost({ userId: users.locked.id, content: 'secret post' });
  const base = await startApp(t, db);

  const guest = await call(base, 'GET', `/posts/${post.id}`, undefined, undefined, { accept: 'text/html' });
  assert.equal(guest.status, 404);
  const outsider = await call(base, 'GET', `/posts/${post.id}`, tokens.outsider, undefined, { accept: 'text/html' });
  assert.equal(outsider.status, 404);
  // 対照: 鍵でない作者の投稿はゲストのブラウザでリダイレクトされる。
  const openPost = await db.createPost({ userId: users.outsider.id, content: 'open post' });
  const open = await call(base, 'GET', `/posts/${openPost.id}`, undefined, undefined, { accept: 'text/html' });
  assert.equal(open.status, 302);
  assert.ok(open.location.includes(`#post/${openPost.id}`));
});

test('168: ブロック関係のある DM には送信できない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['a', 'b']);
  const base = await startApp(t, db);
  const created = await call(base, 'POST', '/dm', tokens.a, { member: [users.b.id] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dmId = created.body.dm.id;
  await blockUser(db, users.b.id, users.a.id);

  const send = await call(base, 'POST', `/dm/${dmId}/messages`, tokens.a, {
    message: { content: 'hi', type: 'user' },
  });
  assert.equal(send.status, 403);
});

test('189: ブロック関係のある DM 招待は受諾できない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['a', 'b']);
  const base = await startApp(t, db);
  const created = await call(base, 'POST', '/dm', tokens.a, { member: [users.b.id] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dmId = created.body.dm.id;
  await blockUser(db, users.b.id, users.a.id);

  const accept = await call(base, 'POST', `/dm/${dmId}/accept`, tokens.b, {});
  assert.equal(accept.status, 403);
  const stored = await db.getGroupDm(dmId);
  assert.ok(!stored.accepted?.includes(Number(users.b.id)) && !(stored.unread?._accepted || []).includes(Number(users.b.id)));
});

test('169: クライアント作成 DM 通知は裏付けがないと送れない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['host', 'member', 'stranger']);
  const base = await startApp(t, db);
  const created = await call(base, 'POST', '/dm', tokens.host, { member: [users.member.id] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const dmId = created.body.dm.id;
  const target = { kind: 'dm', id: dmId };

  // dm_invite はホスト以外からは送れない。
  const inviteByMember = await call(base, 'POST', '/notifications', tokens.member, {
    recipient_id: users.host.id, type: 'dm_invite', target,
  });
  assert.equal(inviteByMember.status, 403);

  // dm_host_transfer は譲渡イベントがないと送れない。
  const transferBefore = await call(base, 'POST', '/notifications', tokens.host, {
    recipient_id: users.member.id, type: 'dm_host_transfer', target,
  });
  assert.equal(transferBefore.status, 403);

  // ホストを譲渡するとイベントが残り、通知が送れる。譲渡先は受諾済みでなければならない。
  const accepted = await call(base, 'POST', `/dm/${dmId}/accept`, tokens.member, {});
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  const transferred = await call(base, 'PUT', `/dm/${dmId}`, tokens.host, { host_id: users.member.id });
  assert.equal(transferred.status, 200, JSON.stringify(transferred.body));
  const transferAfter = await call(base, 'POST', '/notifications', tokens.host, {
    recipient_id: users.member.id, type: 'dm_host_transfer', target,
  });
  assert.equal(transferAfter.status, 200, JSON.stringify(transferAfter.body));

  // dm_removed は参加したことのない相手には送れない。
  const removedStranger = await call(base, 'POST', '/notifications', tokens.member, {
    recipient_id: users.stranger.id, type: 'dm_removed', target,
  });
  assert.equal(removedStranger.status, 403);
});

test('170: 参照中のキーは上書きも削除もできない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['author']);
  const key = `attachments/${users.author.id}/file1.png`;
  await db.createPost({ userId: users.author.id, content: 'with file', attachments: [{ id: key, key }] });
  const base = await startApp(t, db);

  const put = await fetch(`${base}/uploads/${key}`, {
    method: 'PUT', headers: { authorization: `Bearer ${tokens.author}`, 'content-type': 'image/png' },
    body: Buffer.from('x'), redirect: 'manual',
  });
  assert.equal(put.status, 409);

  const del = await call(base, 'DELETE', '/uploads', tokens.author, { fileIds: [key] });
  assert.equal(del.status, 409);

  const freeKey = `attachments/${users.author.id}/free.png`;
  const putFree = await fetch(`${base}/uploads/${freeKey}`, {
    method: 'PUT', headers: { authorization: `Bearer ${tokens.author}`, 'content-type': 'image/png' },
    body: Buffer.from('x'), redirect: 'manual',
  });
  assert.equal(putFree.status, 200);
  const delFree = await call(base, 'DELETE', '/uploads', tokens.author, { fileIds: [freeKey] });
  assert.equal(delFree.status, 200);
});

test('171: 非公開グループの非メンバー応答は 404 に統一される', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'member', 'outsider']);
  const group = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174102', ownerId: users.owner.id, name: 'g', visibility: 'private' });
  await db.createGroupMembership({ groupId: group.id, userId: users.owner.id, status: 'active' });
  await db.createGroupMembership({ groupId: group.id, userId: users.member.id, status: 'active' });
  const base = await startApp(t, db);

  const patch = await call(base, 'PATCH', `/groups/${group.id}`, tokens.outsider, { name: 'x' });
  assert.equal(patch.status, 404);
  const members = await call(base, 'GET', `/groups/${group.id}/members`, tokens.outsider);
  assert.equal(members.status, 404);
  const posts = await call(base, 'GET', `/groups/${group.id}/posts`, tokens.outsider);
  assert.equal(posts.status, 404);
  const memberPosts = await call(base, 'GET', `/groups/${group.id}/posts`, tokens.member);
  assert.equal(memberPosts.status, 200);
});

test('172: ゲストは allow_guest_join のあるステージだけ見られる', async (t) => {
  const db = new InMemoryAdapter();
  const { users } = await makeUsers(db, ['owner']);
  const space = await db.createSpace({ ownerId: users.owner.id, name: 'stage', visibility: 'public' });
  await db.updateSpace(space.id, { stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }) });
  const base = await startApp(t, db);

  const closed = await call(base, 'GET', `/calls/stages/${space.id}`);
  assert.equal(closed.status, 403);

  await db.updateSpace(space.id, { stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: true }) });
  const open = await call(base, 'GET', `/calls/stages/${space.id}`);
  assert.equal(open.status, 200);
});

test('174・190: オーナーとブロック関係があると参加・承認ができない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'applicant', 'other']);
  const group = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174103', ownerId: users.owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: users.owner.id, status: 'active' });
  const base = await startApp(t, db);

  await blockUser(db, users.applicant.id, users.owner.id);
  const join = await call(base, 'POST', `/groups/${group.id}/join`, tokens.applicant, {});
  assert.equal(join.status, 403);

  // 申請を作ってからブロックしても承認は通らない。
  const inviteGroup = await db.createGroup({ id: '123e4567-e89b-42d3-a456-426614174104', ownerId: users.owner.id, name: 'g2', visibility: 'invite' });
  await db.createGroupMembership({ groupId: inviteGroup.id, userId: users.owner.id, status: 'active' });
  const requested = await call(base, 'POST', `/groups/${inviteGroup.id}/join`, tokens.other, {});
  assert.equal(requested.status, 202, JSON.stringify(requested.body));
  const requestId = requested.body.join_request.id;
  await blockUser(db, users.other.id, users.owner.id);
  const respond = await call(base, 'POST', `/groups/${inviteGroup.id}/join-requests/${requestId}/respond`, tokens.owner, { decision: 'approve' });
  assert.equal(respond.status, 403);
  const stored = await db.getGroupJoinRequest(requestId);
  assert.equal(stored.status, 'pending');
});

test('175: 鍵アカウントのプレゼンスは非フォロワーとゲストに offline', async () => {
  const db = new InMemoryAdapter();
  const { users } = await makeUsers(db, ['locked', 'follower', 'outsider']);
  await lockUser(db, users.locked.id);
  await db.toggleFollow(users.follower.id, users.locked.id);
  const realtime = { getPresenceStates: () => new Map([[Number(users.locked.id), 'online']]) };

  const outsider = await getPresenceForUsers(db, realtime, [users.locked.id], users.outsider.id);
  assert.equal(outsider[users.locked.id].state, 'offline');
  const guest = await getPresenceForUsers(db, realtime, [users.locked.id], null);
  assert.equal(guest[users.locked.id].state, 'offline');
  const follower = await getPresenceForUsers(db, realtime, [users.locked.id], users.follower.id);
  assert.equal(follower[users.locked.id].state, 'online');
  const self = await getPresenceForUsers(db, realtime, [users.locked.id], users.locked.id);
  assert.equal(self[users.locked.id].state, 'online');
});

test('176: 管理者の通知迂回は admin_notice だけ', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['admin', 'plain', 'target']);
  await db.updateUserProfile(users.admin.id, { admin: true });
  const base = await startApp(t, db);

  const dmInvite = await call(base, 'POST', '/notifications', tokens.admin, {
    recipient_id: users.target.id, type: 'dm_invite', target: { kind: 'dm', id: 'no-such-dm' },
  });
  assert.equal(dmInvite.status, 403);

  const notice = await call(base, 'POST', '/notifications', tokens.admin, {
    recipient_id: users.target.id, type: 'admin_notice', target: null,
  });
  assert.equal(notice.status, 200, JSON.stringify(notice.body));

  const plainNotice = await call(base, 'POST', '/notifications', tokens.plain, {
    recipient_id: users.target.id, type: 'admin_notice', target: null,
  });
  assert.equal(plainNotice.status, 403);
});

test('177・178: 認可リクエストは開いた利用者に束縛され、その人だけが拒否できる', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['a', 'b']);
  const base = await startApp(t, db);
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const created = await manager.createAuthorizationRequest({
    app_id: 'app-1', api_token: 'token-1', name: 'テストアプリ',
    redirect_uri: 'https://example.com/callback', scopes: ['profile:read'],
  }, null);
  const requestId = created.request_id;

  const guestDetail = await call(base, 'GET', `/nyaitter-auth/requests/${requestId}`);
  assert.equal(guestDetail.status, 200);

  const detailA = await call(base, 'GET', `/nyaitter-auth/requests/${requestId}`, tokens.a);
  assert.equal(detailA.status, 200);
  const detailB = await call(base, 'GET', `/nyaitter-auth/requests/${requestId}`, tokens.b);
  assert.equal(detailB.status, 404);

  const denyB = await call(base, 'POST', '/nyaitter-auth/deny', tokens.b, { request_id: requestId });
  assert.equal(denyB.status, 404);
  const denyGuest = await call(base, 'POST', '/nyaitter-auth/deny', undefined, { request_id: requestId });
  assert.equal(denyGuest.status, 401);
  const denyA = await call(base, 'POST', '/nyaitter-auth/deny', tokens.a, { request_id: requestId });
  assert.equal(denyA.status, 200, JSON.stringify(denyA.body));
});

test('179: hub の lookup は読み取りスコープで判定される', () => {
  assert.deepEqual(requiredScopesFor('hub', 'POST', '/emoji-sets/lookup'), ['hub:read', 'read:hub']);
});

test('180: ice-servers は参加していない呼び出しに資格情報を渡さない', async (t) => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['host', 'member', 'outsider']);
  const previousSpaces = config.spaces;
  config.spaces = {
    ...(config.spaces || {}),
    iceServers: [{ urls: 'turn:example.invalid', username: 'user', credential: 'secret' }],
  };
  try {
    const instance = await db.createConnectInstance({ hostId: users.host.id, name: 'room', type: 'public' });
    await db.createConnectParticipant({ instanceId: instance.id, userId: users.host.id, role: 'host' });
    await db.createConnectParticipant({ instanceId: instance.id, userId: users.member.id, role: 'member' });
    const base = await startApp(t, db);

    const outsider = await call(base, 'GET', '/connect/ice-servers', tokens.outsider);
    assert.equal(outsider.status, 200);
    assert.deepEqual(outsider.body.ice_servers, [{ urls: 'turn:example.invalid' }]);

    const member = await call(base, 'GET', '/connect/ice-servers', tokens.member);
    assert.equal(member.status, 200);
    assert.deepEqual(member.body.ice_servers, [{ urls: 'turn:example.invalid', username: 'user', credential: 'secret' }]);
  } finally {
    config.spaces = previousSpaces;
  }
});

test('191: 検索・ランキング・おすすめから凍結ユーザーが外れる', async () => {
  const db = new InMemoryAdapter();
  const { users } = await makeUsers(db, ['frozen', 'plain']);
  await freezeUser(db, users.frozen.id);
  await db.toggleFollow(users.plain.id, users.frozen.id);

  const searched = await db.searchUsers('frozen', 20, 0, { excludeSearchExcluded: true });
  assert.ok(!searched.some((u) => Number(u.id) === Number(users.frozen.id)));
  const searchedAll = await db.searchUsers('frozen', 20, 0, {});
  assert.ok(searchedAll.some((u) => Number(u.id) === Number(users.frozen.id)));

  const ranking = await db.getRanking('followers', 50);
  assert.ok(!ranking.some((row) => Number(row.user_id) === Number(users.frozen.id)));
  const ownRank = await db.getUserRanking('followers', users.frozen.id);
  assert.equal(ownRank.rank, null);

  const recommended = await db.getRecommendedUsers(10, null);
  assert.ok(!recommended.some((u) => Number(u.id) === Number(users.frozen.id)));
});
