'use strict';

// 第100ラウンド（サーバー認可・脆弱性）の回帰テスト。InMemory + 実ルーター。
// 130: view_content NULL の投稿の検索漏れと補填スイープ。
// 131: リポスト・引用を含むページでの元投稿の二重取得。
// 132: グループから禁止／抜けたホストのグループ限定ステージ権限。
// 133: ゲスト昇格による speaker_ids の null 汚染。
// 134: スペースを抜けたスピーカーの権限残存。
// 138: グループ限定ステージへの非メンバーの招待・スピーカー指定。
// 141: 鍵アカウントの関係一覧の露出。
// 142: ハッシュタグ検索のブロック無視。
// 143: ゲストによる生の表示回数 raw の水増し。
// 144: 運営処分・AutoMod 後の購読への変更イベントの継続。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { CallService } = require('../services/CallService');
const config = require('../config');

config.dm.e2eEnabled = false;

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174003';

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
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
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

async function tokenFor(db, userId) {
  return (await new SessionManager({ dbAdapter: db }).createSession(userId, {})).token;
}

function fakeSocket() {
  return {
    readyState: 1, bufferedAmount: 0, sent: [],
    send(data) { this.sent.push(String(data)); },
    close() {},
  };
}

function sentOfType(socket, type) {
  return socket.sent.map((raw) => JSON.parse(raw)).filter((msg) => msg.type === type);
}

function mountAll(db) {
  const app = express();
  app.use(express.json());
  const realtime = new ConnectionManager();
  const calls = new CallService(realtime, () => db, { recover: false });
  app.locals.dbAdapter = db;
  app.locals.realtime = realtime;
  app.locals.calls = calls;
  app.use('/calls', require('./calls'));
  app.use('/groups', require('./groups'));
  app.use('/spaces', require('./spaces'));
  app.use('/users', require('./users'));
  app.use('/posts', require('./posts'));
  return { app, realtime, calls };
}

async function makeGroup(db, owner, members = []) {
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  for (const member of members) {
    await db.createGroupMembership({ groupId: group.id, userId: member.id, status: 'active' });
  }
  return group;
}

async function stageSettings(db, stageId) {
  const space = await db.getSpaceById(stageId);
  return JSON.parse(space.stage_settings);
}

test('130: view_content が NULL でも高度検索で見つかり、補填スイープが表示本文を埋める', async () => {
  const db = new InMemoryAdapter();
  const { users } = await makeUsers(db, ['author']);
  const post = await db.createPost({
    userId: users.author.id, content: 'hello unique130word world',
    tagsGeneratedAt: new Date().toISOString(),
  });
  const { resolvePostSearchQuery } = require('../utils/postSearchQuery');
  const { needsExtraction: needs } = require('../services/PostKeywordBackfillService');
  const searchFilters = await resolvePostSearchQuery(db, '"unique130word"');
  const stored = db.posts.get(Number(post.id));
  assert.deepEqual((await db.searchPostIds('"unique130word"', 30, 0, null, null, { searchFilters })).ids, [Number(post.id)]);
  // 064 移行相当: view_content を NULL 化し、版は 1 のままにする。
  stored.viewContent = null;
  stored.view_content = null;
  assert.equal(needs(stored), true, '表示本文が無い行は付け直しの対象');
  assert.ok((await db.getStaleExtractionPostIds(1, 100)).includes(Number(post.id)), 'スイープの窓に入る');
  assert.deepEqual((await db.searchPostIds('"unique130word"', 30, 0, null, null, { searchFilters })).ids, [Number(post.id)],
    '補填前でも高度検索で見つかる');
  const PostKeywordBackfillService = require('../services/PostKeywordBackfillService');
  const jobs = [];
  const service = new PostKeywordBackfillService({ postActionQueue: { enqueue(_name, job) { jobs.push(job); } } });
  assert.equal(await service.sweep(db, { limit: 100 }), 1);
  for (const job of jobs) await job();
  const healed = db.posts.get(Number(post.id));
  assert.equal(healed.view_content, 'hello unique130word world');
  assert.equal(Number(healed.extraction_version), 1);
  assert.deepEqual((await db.searchPostIds('"unique130word"', 30, 0, null, null, { searchFilters })).ids, [Number(post.id)]);
});

function stripImpressions(value) {
  if (Array.isArray(value)) return value.map(stripImpressions);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (key.startsWith('impression_')) continue;
      out[key] = stripImpressions(val);
    }
    return out;
  }
  return value;
}

test('131: 取得済みの元投稿を直列化へ渡すと再取得が省け、直列化結果は変わらない', async () => {
  const { filterDiscoverablePosts } = require('../utils/postVisibility');
  const { serializePostsBatch } = require('../utils/serialize');
  async function runOnce(db, users, byId, pageIds, viewerId, usePrefetch) {
    let getPostsByIdsCalls = 0;
    let getPostReferencesByIdsCalls = 0;
    const origGetPostsByIds = db.getPostsByIds.bind(db);
    const origGetRefs = db.getPostReferencesByIds.bind(db);
    db.getPostsByIds = async (...args) => { getPostsByIdsCalls += 1; return origGetPostsByIds(...args); };
    db.getPostReferencesByIds = async (...args) => { getPostReferencesByIdsCalls += 1; return origGetRefs(...args); };
    try {
      const page = pageIds.map((key) => byId[key]);
      const prefetchedPosts = usePrefetch ? new Map() : null;
      const discoverable = await filterDiscoverablePosts(
        db, page, viewerId, null, prefetchedPosts ? { prefetchedPosts } : {},
      );
      const serialized = await serializePostsBatch(
        db, discoverable, viewerId, 'http://localhost', null, null,
        prefetchedPosts ? { prefetchedPosts } : {},
      );
      return { getPostsByIdsCalls, getPostReferencesByIdsCalls, serialized };
    } finally {
      db.getPostsByIds = origGetPostsByIds;
      db.getPostReferencesByIds = origGetRefs;
    }
  }
  async function fixture(pageIds) {
    const db = new InMemoryAdapter();
    const { users } = await makeUsers(db, ['author', 'reposter', 'viewer', 'viewer2']);
    const original = await db.createPost({ userId: users.author.id, content: 'original body 131' });
    const chain = await db.createPost({ userId: users.author.id, content: 'chain root 131', repostTo: original.id });
    const repost = await db.createPost({ userId: users.reposter.id, content: '', repostTo: chain.id });
    const plainRepost = await db.createPost({ userId: users.reposter.id, content: '', repostTo: original.id });
    const reply = await db.createPost({ userId: users.author.id, content: 'reply 131', replyTo: original.id });
    const byId = { original, chain, repost, plainRepost, reply };
    // 同一DB・閲覧者を変えて2回走らせ、記録副作用を分ける。
    const baseline = await runOnce(db, users, byId, pageIds, users.viewer.id, false);
    const wired = await runOnce(db, users, byId, pageIds, users.viewer2.id, true);
    return { baseline, wired };
  }
  const chain = await fixture(['repost', 'reply']);
  assert.equal(chain.baseline.getPostReferencesByIdsCalls, 1);
  assert.equal(chain.wired.getPostReferencesByIdsCalls, 1, '返信先だけを取り直す');
  assert.deepEqual(stripImpressions(chain.wired.serialized), stripImpressions(chain.baseline.serialized));
  const plain = await fixture(['plainRepost']);
  assert.equal(plain.baseline.getPostReferencesByIdsCalls, 1);
  assert.equal(plain.wired.getPostReferencesByIdsCalls, 0, '元投稿の再取得が要らない');
  assert.deepEqual(stripImpressions(plain.wired.serialized), stripImpressions(plain.baseline.serialized));
  assert.equal(plain.wired.serialized[0].reposted_post?.content, 'original body 131');
});

test('132: 禁止・脱退したホストはグループ限定ステージのホスト権限を失い、ステージは残る', async () => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'host', 'member', 'host2']);
  await makeGroup(db, users.owner, [users.host, users.member, users.host2]);
  const { app, calls } = mountAll(db);
  const { server, base } = await listen(app);
  try {
    const created = await call(base, 'POST', '/calls/stages', tokens.host, {
      name: 'stage', visibility: 'group', group_id: GROUP_ID,
    });
    assert.equal(created.status, 201);
    const stageId = created.body?.stage?.id;
    const banned = await call(base, 'POST', `/groups/${GROUP_ID}/members/${users.host.id}/ban`, tokens.owner, {});
    assert.equal(banned.status, 200);
    const bannedGet = await call(base, 'GET', `/calls/stages/${stageId}`, tokens.host);
    assert.equal(bannedGet.status, 403, '禁止されたホストは参加情報を開けない');
    const bannedPatch = await call(base, 'PATCH', `/calls/stages/${stageId}`, tokens.host, { allow_guest_join: true });
    assert.equal(bannedPatch.status, 403, '禁止されたホストは更新できない');
    const memberGet = await call(base, 'GET', `/calls/stages/${stageId}`, tokens.member);
    assert.equal(memberGet.status, 200, 'ステージ自体は残りメンバーは聴取できる');
    assert.equal(memberGet.body.role, 'audience');
    const ownerGet = await call(base, 'GET', `/calls/stages/${stageId}`, tokens.owner);
    assert.equal(ownerGet.status, 200);
    assert.equal(ownerGet.body.role, 'audience', 'オーナーはホストではない');

    const created2 = await call(base, 'POST', '/calls/stages', tokens.host2, {
      name: 'stage2', visibility: 'group', group_id: GROUP_ID,
    });
    assert.equal(created2.status, 201);
    const stageId2 = created2.body?.stage?.id;
    const left = await call(base, 'POST', `/groups/${GROUP_ID}/leave`, tokens.host2, {});
    assert.equal(left.status, 200);
    assert.equal((await call(base, 'GET', `/calls/stages/${stageId2}`, tokens.host2)).status, 403, '脱退したホストも参加情報を開けない');
    assert.equal((await call(base, 'PATCH', `/calls/stages/${stageId2}`, tokens.host2, { allow_guest_join: true })).status, 403);
    assert.equal((await call(base, 'GET', `/calls/stages/${stageId2}`, tokens.member)).status, 200, '脱退後もステージは残る');
  } finally { server.close(); calls.dispose(); }
});

test('133: ゲストの昇格は対象外になり、汚染された speaker_ids は読み戻し時に除く', async () => {
  const db = new InMemoryAdapter();
  const { users } = await makeUsers(db, ['owner', 'member']);
  const space = await db.createSpace({
    ownerId: users.owner.id, name: 'stage', visibility: 'public',
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: true }),
  });
  const realtime = new ConnectionManager();
  const svc = new CallService(realtime, () => db, { recover: false });
  try {
    const hostSocket = fakeSocket();
    await svc.handle(hostSocket, users.owner.id, { type: 'call:join', kind: 'stage', id: space.id });
    const guestId = `guest:${crypto.randomUUID()}`;
    const guestSocket = fakeSocket();
    await svc.handle(guestSocket, guestId, { type: 'call:join', kind: 'stage', id: space.id }, String(space.id));
    assert.equal(sentOfType(guestSocket, 'call:joined')[0]?.role, 'audience');
    await svc.handle(hostSocket, users.owner.id, {
      type: 'call:moderate', kind: 'stage', id: space.id, action: 'promote', target: guestId,
    });
    assert.deepEqual((await stageSettings(db, space.id)).speaker_ids, [], 'ゲスト昇格で speaker_ids を汚染しない');
    assert.ok(sentOfType(hostSocket, 'call:error').some((m) => m.message === '対象ユーザーが見つかりません。'));
    // ゲストの kick・mute は従来どおり動く。
    await svc.handle(hostSocket, users.owner.id, {
      type: 'call:moderate', kind: 'stage', id: space.id, action: 'mute', target: guestId,
    });
    const errorsBeforeKick = sentOfType(hostSocket, 'call:error').length;
    await svc.handle(hostSocket, users.owner.id, {
      type: 'call:moderate', kind: 'stage', id: space.id, action: 'kick', target: guestId,
    });
    assert.equal(sentOfType(hostSocket, 'call:error').length, errorsBeforeKick, 'kick 自体は成功する');
    await svc.handle(hostSocket, users.owner.id, {
      type: 'call:moderate', kind: 'stage', id: space.id, action: 'mute', target: guestId,
    });
    assert.ok(sentOfType(hostSocket, 'call:error').some((m) => m.message === '対象ユーザーが見つかりません。'), 'kick 後のゲストは部屋にいない');
    // 正の対照: ログイン中の聴取者は昇格できる。
    const memberSocket = fakeSocket();
    await svc.handle(memberSocket, users.member.id, { type: 'call:join', kind: 'stage', id: space.id });
    await svc.handle(hostSocket, users.owner.id, {
      type: 'call:moderate', kind: 'stage', id: space.id, action: 'promote', target: String(users.member.id),
    });
    assert.deepEqual((await stageSettings(db, space.id)).speaker_ids, [Number(users.member.id)]);
    // 既に汚染された [null] の読み戻し。
    await db.updateSpace(space.id, {
      stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [null], allow_guest_join: true }),
    });
    const { stagePayload } = require('../services/CallService');
    assert.deepEqual(stagePayload(await db.getSpaceById(space.id)).speaker_ids, []);
  } finally { svc.dispose(); }
});

test('134: スペースを抜けたスピーカーは speaker_ids から外れ、聴取はできるまま', async () => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'speaker', 'listener']);
  const space = await db.createSpace({
    ownerId: users.owner.id, name: 'stage', visibility: 'public',
    stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [users.speaker.id], allow_guest_join: false }),
  });
  await db.createSpaceMember({ spaceId: space.id, userId: users.speaker.id, role: 'member' });
  await db.createSpaceMember({ spaceId: space.id, userId: users.listener.id, role: 'member' });
  const { app, calls } = mountAll(db);
  const { server, base } = await listen(app);
  try {
    const before = await call(base, 'GET', `/calls/stages/${space.id}`, tokens.speaker);
    assert.equal(before.status, 200);
    assert.equal(before.body.role, 'speaker');
    const left = await call(base, 'POST', `/spaces/${space.id}/leave`, tokens.speaker, {});
    assert.equal(left.status, 200);
    assert.deepEqual((await stageSettings(db, space.id)).speaker_ids, []);
    const after = await call(base, 'GET', `/calls/stages/${space.id}`, tokens.speaker);
    assert.equal(after.status, 200, '公開ステージの聴取は塞がない');
    assert.equal(after.body.role, 'audience');
    // スピーカーでないメンバーの退出では speaker_ids は変わらない。
    await call(base, 'POST', `/spaces/${space.id}/leave`, tokens.listener, {});
    assert.deepEqual((await stageSettings(db, space.id)).speaker_ids, []);
  } finally { server.close(); calls.dispose(); }
});

test('138: グループ限定ステージにグループ非メンバーを招待・スピーカーにできない', async () => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['owner', 'host', 'member', 'outsider']);
  await makeGroup(db, users.owner, [users.host, users.member]);
  const { app, calls } = mountAll(db);
  const { server, base } = await listen(app);
  try {
    const outsiderCreate = await call(base, 'POST', '/calls/stages', tokens.host, {
      name: 'stage', visibility: 'group', group_id: GROUP_ID,
      invite_ids: [users.outsider.id], speaker_ids: [users.outsider.id],
    });
    assert.equal(outsiderCreate.status, 403, '非メンバーの招待・スピーカー指定は作れない');
    const memberCreate = await call(base, 'POST', '/calls/stages', tokens.host, {
      name: 'stage', visibility: 'group', group_id: GROUP_ID,
      invite_ids: [users.member.id], speaker_ids: [users.member.id],
    });
    assert.equal(memberCreate.status, 201, 'メンバーなら作れる');
    const stageId = memberCreate.body?.stage?.id;
    const outsiderPatch = await call(base, 'PATCH', `/calls/stages/${stageId}`, tokens.host, {
      speaker_ids: [users.member.id, users.outsider.id],
    });
    assert.equal(outsiderPatch.status, 403, '更新で非メンバーをスピーカーに追加できない');
    assert.ok(!(await stageSettings(db, stageId)).speaker_ids.map(Number).includes(Number(users.outsider.id)));
    // 公開ステージには非メンバーを招待できるまま。
    const publicCreate = await call(base, 'POST', '/calls/stages', tokens.host, {
      name: 'public', visibility: 'public', invite_ids: [users.outsider.id],
    });
    assert.equal(publicCreate.status, 201);
  } finally { server.close(); calls.dispose(); }
});

test('141: 鍵アカウントの関係一覧はフォロワーと本人だけに見え、鍵が公開設定より優先する', async () => {
  const db = new InMemoryAdapter();
  const locked = await db.createUser({ name: 'locked', settings: { lock: true, show_follow: true, show_follower: true } });
  const follower = await db.createUser({ name: 'follower' });
  const other = await db.createUser({ name: 'other' });
  const nonFollower = await db.createUser({ name: 'nonfollower' });
  await db.toggleFollow(follower.id, locked.id);
  await db.toggleFollow(locked.id, follower.id);
  await db.toggleFollow(locked.id, other.id);
  const followerToken = await tokenFor(db, follower.id);
  const nonFollowerToken = await tokenFor(db, nonFollower.id);
  const lockedToken = await tokenFor(db, locked.id);
  const { app, calls } = mountAll(db);
  const { server, base } = await listen(app);
  try {
    for (const section of ['followers', 'following', 'friends']) {
      assert.equal((await call(base, 'GET', `/users/${locked.id}/${section}`, nonFollowerToken)).status, 403, `非フォロワーの ${section} は見えない`);
      assert.equal((await call(base, 'GET', `/users/${locked.id}/${section}`, null)).status, 403, `ゲストの ${section} は見えない`);
      assert.equal((await call(base, 'GET', `/users/${locked.id}/${section}`, lockedToken)).status, 200, `本人の ${section} は見える`);
    }
    const followerFollowers = await call(base, 'GET', `/users/${locked.id}/followers`, followerToken);
    assert.equal(followerFollowers.status, 200);
    assert.equal(followerFollowers.body.followers.length, 1);
    const followerFollowing = await call(base, 'GET', `/users/${locked.id}/following`, followerToken);
    assert.equal(followerFollowing.body.following.length, 2);
    const followerFriends = await call(base, 'GET', `/users/${locked.id}/friends`, followerToken);
    assert.equal(followerFriends.body.friends.length, 1);
    // 鍵でないアカウントは変わらない。
    const open = await db.createUser({ name: 'open', settings: { show_follow: true } });
    await db.toggleFollow(follower.id, open.id);
    const openRes = await call(base, 'GET', `/users/${open.id}/followers`, nonFollowerToken);
    assert.equal(openRes.status, 200);
    assert.equal(openRes.body.followers.length, 1);
  } finally { server.close(); calls.dispose(); }
});

test('142: ハッシュタグ検索はブロック関係のある著者の投稿を数えない', async () => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['authorA', 'viewerB']);
  await db.createPost({ userId: users.authorA.id, content: 'hello #zzqtag7x world' });
  const { app, calls } = mountAll(db);
  const { server, base } = await listen(app);
  try {
    const before = await call(base, 'GET', '/posts/hashtags/search?q=zzqtag', tokens.viewerB);
    assert.equal(before.status, 200);
    assert.deepEqual(before.body.hashtags, [{ tag_name: '#zzqtag7x', occurrence_count: 1 }]);
    await db.toggleBlock(users.viewerB.id, users.authorA.id);
    const afterBlock = await call(base, 'GET', '/posts/hashtags/search?q=zzqtag', tokens.viewerB);
    assert.deepEqual(afterBlock.body.hashtags, [], '閲覧者が著者をブロックしたら出ない');
    await db.toggleBlock(users.viewerB.id, users.authorA.id);
    await db.toggleBlock(users.authorA.id, users.viewerB.id);
    const afterBlockedBy = await call(base, 'GET', '/posts/hashtags/search?q=zzqtag', tokens.viewerB);
    assert.deepEqual(afterBlockedBy.body.hashtags, [], '著者が閲覧者をブロックしても出ない');
    // ゲストにはブロック関係がないので従来どおり出る。
    const guest = await call(base, 'GET', '/posts/hashtags/search?q=zzqtag', null);
    assert.equal(guest.body.hashtags.length, 1);
  } finally { server.close(); calls.dispose(); }
});

test('ハッシュタグ候補のゲストキャッシュは残し、ログイン中は現在の関係で検索する', async () => {
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['tagAuthor', 'tagViewer']);
  await db.createPost({ userId: users.tagAuthor.id, content: 'hello #tagcachecase' });
  const searches = [];
  const search = db.searchHashtags.bind(db);
  db.searchHashtags = async (query, limit, viewerId) => {
    searches.push(viewerId);
    return search(query, limit, viewerId);
  };
  const { app, calls } = mountAll(db);
  const { server, base } = await listen(app);
  try {
    const url = base + '/posts/hashtags/search?q=tagcache';
    for (let i = 0; i < 2; i++) {
      const guest = await fetch(url);
      assert.equal(guest.status, 200);
      assert.equal((await guest.json()).hashtags[0].tag_name, '#tagcachecase');
    }
    const headers = { authorization: `Bearer ${tokens.tagViewer}` };
    const before = await fetch(url, { headers });
    assert.equal((await before.json()).hashtags.length, 1);
    assert.equal(before.headers.get('cache-control'), 'private, no-store');
    assert.match(before.headers.get('vary'), /Cookie/i);
    assert.match(before.headers.get('vary'), /Authorization/i);
    await db.toggleBlock(users.tagAuthor.id, users.tagViewer.id);
    assert.deepEqual((await (await fetch(url, { headers })).json()).hashtags, []);
    await db.toggleBlock(users.tagAuthor.id, users.tagViewer.id);
    assert.equal((await (await fetch(url, { headers })).json()).hashtags.length, 1);
    assert.deepEqual(searches, [null, users.tagViewer.id, users.tagViewer.id, users.tagViewer.id]);
  } finally { server.close(); calls.dispose(); }
});

test('143: ゲストの詳細閲覧の繰り返しは生の表示回数を水増ししない', async () => {
  const { flushRawImpressions } = require('../services/ImpressionService');
  const db = new InMemoryAdapter();
  const { users, tokens } = await makeUsers(db, ['author', 'viewer']);
  const post = await db.createPost({ userId: users.author.id, content: 'hello 143' });
  const { app, calls } = mountAll(db);
  const { server, base } = await listen(app);
  try {
    await call(base, 'GET', `/posts/${post.id}`);
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await call(base, 'POST', `/posts/${post.id}/detail-view`)).status, 204);
    }
    await flushRawImpressions(db);
    const activity = await call(base, 'GET', `/posts/${post.id}/activity`);
    assert.equal(activity.body.impressions.raw, 1, '同じゲストの5回は1回に数える');
    assert.equal(activity.body.impressions.average, 0, '3経路平均は触らない');
    // 別の閲覧者（ログイン中）は別に数える。
    for (let i = 0; i < 3; i += 1) {
      await call(base, 'POST', `/posts/${post.id}/detail-view`, tokens.viewer);
    }
    await flushRawImpressions(db);
    const activity2 = await call(base, 'GET', `/posts/${post.id}/activity`);
    assert.equal(activity2.body.impressions.raw, 2);
    assert.equal(activity2.body.impressions.detail, 1);
    // スレッド取得は主投稿の raw を増やさない。
    await call(base, 'GET', `/posts/${post.id}`);
    await flushRawImpressions(db);
    const activity3 = await call(base, 'GET', `/posts/${post.id}/activity`);
    assert.equal(activity3.body.impressions.raw, 2);
  } finally { server.close(); calls.dispose(); }
});

test('144: 運営処分・対象年齢付与・鍵付き親への返信で購読が見直される', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const viewer = await db.createUser({ name: 'viewer' });
  const reporter = await db.createUser({ name: 'reporter' });
  const admin = await db.createUser({ name: 'admin', admin: true });
  const post = await db.createPost({ userId: author.id, content: 'hello 144' });
  const manager = new ConnectionManager();
  const socket = fakeSocket();
  manager.register(viewer.id, socket);
  manager.setPostSubscriptions(viewer.id, socket, [post.id]);
  const { ModerationReportService } = require('../services/ModerationReportService');
  const { AutoModerationService } = require('../services/AutoModerationService');
  const modService = new ModerationReportService({ dbAdapter: db, realtime: manager });
  manager.publishPostMetrics(post.id, { like_count: 1 });
  assert.equal(sentOfType(socket, 'post_metrics').length, 1);
  const report = await modService.createReport({
    reporterUserId: reporter.id, targetKind: 'post', targetId: post.id, description: '問題のあるポストです',
  });
  await modService.resolveReport({
    reportId: report.id, adminId: admin.id, actions: { makePrivate: true },
  });
  manager.publishPostMetrics(post.id, { like_count: 2 });
  manager.publishPostUpdated(post.id);
  assert.equal(sentOfType(socket, 'post_metrics').length, 1, 'makePrivate 後の変更イベントは届かない');
  assert.equal(sentOfType(socket, 'post_updated').length, 0);

  // 対象年齢付与: 若年閲覧者は見られなくなり、未検証閲覧者はクッション付きで見られるまま。
  const post2 = await db.createPost({ userId: author.id, content: 'hello 144b' });
  const young = await db.createUser({ name: 'young' });
  await db.updateUserAgeEstimate(young.id, { ageEstimate: 15 });
  const socketYoung = fakeSocket();
  manager.register(young.id, socketYoung);
  manager.setPostSubscriptions(young.id, socketYoung, [post2.id]);
  const socket2 = fakeSocket();
  manager.register(viewer.id, socket2);
  manager.setPostSubscriptions(viewer.id, socket2, [post2.id]);
  const autoService = new AutoModerationService({
    dbAdapter: db, storageAdapter: {}, realtime: manager,
    moderationConfig: { mode: 'v2', enabled: true, ageRatingActions: true },
  });
  manager.publishPostMetrics(post2.id, { like_count: 1 });
  assert.equal(await autoService._applyAgeRating(post2, { ageRating: 18, reason: 'Sexual content: explicit depiction' }), true);
  manager.publishPostMetrics(post2.id, { like_count: 2 });
  assert.equal(sentOfType(socketYoung, 'post_metrics').length, 1, '若年閲覧者には年齢付与後の変更イベントは届かない');
  assert.equal(sentOfType(socket2, 'post_metrics').length, 2, '未検証閲覧者はクッション付きで見られるため購読が残る');
  autoService.stop();

  // 鍵付きの親ポストの購読者へ返信イベントは届かない。
  const parent = await db.createPost({ userId: author.id, content: 'parent 144' });
  const socket3 = fakeSocket();
  manager.register(viewer.id, socket3);
  manager.setPostSubscriptions(viewer.id, socket3, [parent.id]);
  await db.updatePost(parent.id, { lock: true });
  const reply = await db.createPost({ userId: author.id, content: 'reply 144', replyTo: parent.id });
  assert.equal(await manager.publishPostReply(parent.id, reply, db), 0);
  assert.equal(sentOfType(socket3, 'post_reply').length, 0);
});
