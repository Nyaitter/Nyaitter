'use strict';

// プロフィールのグループバッジが公開範囲どおりになることの回帰テスト。
// バッジの正規経路（一括取得・フォールバック）は公開グループ＋アイコンありだけを返す。
// knownGroups 経由でも他人向けは同じ範囲に絞り、本人の未選別バッジを共有キャッシュへ入れない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { serializePublicProfile, serializeNotifications, serializePostsBatch, clearUserBriefCache } = require('./serialize');
const { groupNotifications } = require('./notification');
const { sdkVersionContext } = require('./sdkVersion');
const { attachDisplayRanks, publicDisplayRanks } = require('./rankDisplay');

async function fixture() {
  const db = new InMemoryAdapter();
  db.users.set(2, { id: 2, name: 'target', handle_id: 'target' });
  const mk = async (id, name, visibility) => {
    const group = await db.createGroup({ id, name, visibility, iconData: 'data:image/png;base64,AAAA', ownerId: 2 });
    await db.createGroupMembership({ groupId: group.id, userId: 2, status: 'active', role: 'member' });
  };
  await mk('g-open', 'open-group', 'open');
  await mk('g-priv', 'secret-group', 'private');
  await mk('g-inv', 'invite-group', 'invite');
  const all = await db.getUserGroups(2, { status: 'active', limit: 200, offset: 0 });
  const user = await db.getUserById(2);
  return { db, all, user };
}

test('他人のプロフィールのバッジは公開グループだけになる', async () => {
  const { db, all, user } = await fixture();
  clearUserBriefCache();
  const guest = await serializePublicProfile(db, user, null, 'http://localhost', null, all);
  assert.deepEqual(guest.group_badges.map((b) => b.name), ['open-group']);
  const other = await serializePublicProfile(db, user, 7, 'http://localhost', null, all);
  assert.deepEqual(other.group_badges.map((b) => b.name), ['open-group']);
});

test('本人のバッジは従来どおり全グループで、共有キャッシュを汚染しない', async () => {
  const { db, all, user } = await fixture();
  clearUserBriefCache();
  const self = await serializePublicProfile(db, user, 2, 'http://localhost', null, all);
  assert.deepEqual(self.group_badges.map((b) => b.name), ['open-group', 'secret-group', 'invite-group']);
  const guest = await serializePublicProfile(db, user, null, 'http://localhost', null, null);
  assert.deepEqual(guest.group_badges.map((b) => b.name), ['open-group']);
});

test('投稿一覧の反応フラグは本人の全履歴を走査せず取得する', async (t) => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const author = await db.createUser({ name: 'author' });
  const post = await db.createPost({ userId: author.id, content: '本文' });
  const like = [String(post.id)];
  const star = [];
  const likeScan = like.map = t.mock.fn(like.map.bind(like));
  const starScan = star.map = t.mock.fn(star.map.bind(star));
  const knownViewer = { ...viewer, like, star };
  const reactions = t.mock.method(db, 'getViewerPostReactions', async () => [
    { post_id: post.id, liked_by_me: true, starred_by_me: false, reposted_by_me: false },
  ]);

  const [inline] = await serializePostsBatch(db, [
    { ...post, liked_by_me: false, starred_by_me: true, reposted_by_me: true },
  ], viewer.id, null, knownViewer);
  assert.equal(reactions.mock.callCount(), 0);
  assert.deepEqual([inline.liked_by_me, inline.starred_by_me, inline.reposted_by_me], [false, true, true]);

  const [queried] = await serializePostsBatch(db, [post], viewer.id, null, knownViewer);
  assert.equal(reactions.mock.callCount(), 1);
  assert.deepEqual([queried.liked_by_me, queried.starred_by_me, queried.reposted_by_me], [true, false, false]);
  assert.equal(likeScan.mock.callCount(), 0);
  assert.equal(starScan.mock.callCount(), 0);

  db.getViewerPostReactions = undefined;
  const [fallback] = await serializePostsBatch(db, [post], viewer.id, null, knownViewer);
  assert.deepEqual([fallback.liked_by_me, fallback.starred_by_me], [true, false]);
  assert.equal(likeScan.mock.callCount(), 1);
  assert.equal(starScan.mock.callCount(), 1);
});

function withSdkVersion(version, fn) {
  return new Promise((resolve, reject) => {
    const req = { get: (header) => (header === 'x-nyaitter-js-version' ? version : undefined) };
    sdkVersionContext(req, {}, () => { fn().then(resolve, reject); });
  });
}

async function notificationFixture() {
  const db = new InMemoryAdapter();
  if (!db.reputationProfiles) db.reputationProfiles = new Map();
  for (let i = 1; i <= 10; i++) {
    db.users.set(i, {
      id: i, name: `user${i}`, handle_id: `user${i}`, icon_data: `https://example.invalid/icon${i}.png`,
      settings: i % 5 === 0 ? { display_ranks: { trust: 'Credible' } } : {},
      created_at: '2026-01-01T00:00:00.000Z',
    });
    db.reputationProfiles.set(i, { trust: { score: (i * 137) % 1600 - 100, successes: i * 3, positiveDays: i } });
  }
  const group = await db.createGroup({ id: 'g1', name: 'group1', visibility: 'open', iconData: 'data:image/png;base64,AAAA', ownerId: 1 });
  for (let i = 1; i <= 10; i++) await db.createGroupMembership({ groupId: group.id, userId: i, status: 'active', role: 'member' });
  db.posts.set(900, { id: 900, userId: 2, user_id: 2, content: '対象ポスト本文', createdAt: new Date('2026-12-01T00:00:00Z') });
  const notifications = [
    { id: 1, type: 'like', fromUserId: 3, actors: [3, 4, 5, 6, 7], actorCount: 12, target: { kind: 'post', id: 900 }, read: false, clicked: false, message: null, createdAt: '2026-12-09T00:00:00.000Z' },
    { id: 2, type: 'follow', fromUserId: 5, read: false, clicked: false, message: null, createdAt: '2026-12-09T00:00:00.000Z' },
    { id: 3, type: 'reply', fromUserId: 10, target: { kind: 'post', id: 900 }, read: false, clicked: false, message: null, createdAt: '2026-12-09T00:00:00.000Z' },
  ];
  return { db, notifications };
}

function stripBadgeKeys(value) {
  if (Array.isArray(value)) return value.map(stripBadgeKeys);
  if (value && typeof value === 'object') {
    if (Array.isArray(value.badges)) value = { ...value, badges: value.badges.filter(b => b.scope !== 'group') };
    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => key !== 'group_badges' && key !== 'post_group_badges')
      .map(([key, entry]) => [key, stripBadgeKeys(entry)]));
  }
  return value;
}

test('通知一覧と集約通知は取得済みの送信者・投稿・著者を再取得せず同じ内容を返す', async (t) => {
  const { db, notifications } = await notificationFixture();
  const rows = [3, 5].map((fromUserId, i) => ({
    ...notifications[2], id: 20 - i, userId: 1, fromUserId, read: i === 1,
  }));
  rows.push({ id: 1, userId: 1, type: 'admin_notice', message: 'お知らせ' });
  const post = { ...db.posts.get(900), author: db.users.get(2) };
  const loaded = rows.map(row => ({
    ...row, fromUser: db.users.get(row.fromUserId), targetPost: row.target ? post : null,
  }));
  for (const version of ['0.2.9', '0.3.0']) {
    for (const grouped of [false, true]) {
      const serialize = (list) => withSdkVersion(version, () =>
        serializeNotifications(db, grouped ? groupNotifications(list, 1) : list));
      clearUserBriefCache();
      const expected = await serialize(rows);
      clearUserBriefCache();
      const users = t.mock.method(db, 'getPostAuthorsByIds');
      const posts = t.mock.method(db, 'getPostsByIds');
      const output = await serialize(loaded);
      assert.equal(users.mock.callCount(), 0);
      assert.equal(posts.mock.callCount(), 0);
      assert.deepEqual(output, expected);
      assert.deepEqual(output[0].target_post, { id: 900, content: '対象ポスト本文' });
      if (grouped) assert.deepEqual(output[0].actors.map(user => user.id), [3, 5]);
      t.mock.restoreAll();
    }
  }
});

test('取得済みの通知と混在する場合は不足する送信者・いいねした人・投稿だけをまとめて取得する', async (t) => {
  const { db, notifications } = await notificationFixture();
  const post = { ...db.posts.get(900), author: db.users.get(2) };
  db.posts.set(901, { ...post, id: 901, content: '別の投稿' });
  const rows = [...notifications, { id: 4, type: 'post', fromUserId: 10, postId: 901 }];
  const expected = await serializeNotifications(db, rows);
  const users = t.mock.method(db, 'getPostAuthorsByIds');
  const posts = t.mock.method(db, 'getPostsByIds');
  const output = await serializeNotifications(db, [
    { ...rows[0], fromUser: db.users.get(3), targetPost: post },
    { ...rows[1], fromUser: db.users.get(5) },
    ...rows.slice(2),
  ]);
  assert.deepEqual(users.mock.calls.map(call => call.arguments[0]), [[4, 6, 7, 10]]);
  assert.deepEqual(posts.mock.calls.map(call => call.arguments[0]), [[901]]);
  assert.deepEqual(output, expected);
});

test('通知の軽量形はグループバッジだけが省かれ、バッジ取得自体も行われない', async () => {
  const { db, notifications } = await notificationFixture();
  let badgeFetches = 0;
  const original = db.getUsersGroupBadgesBatch.bind(db);
  db.getUsersGroupBadgesBatch = async (...args) => { badgeFetches += 1; return original(...args); };

  clearUserBriefCache();
  const full = await withSdkVersion('0.2.9', () => serializeNotifications(db, notifications));
  assert.ok(badgeFetches > 0);
  assert.equal(full[0].from.group_badges.length, 1);
  assert.equal(full[0].from.post_group_badges.length, 1);

  badgeFetches = 0;
  clearUserBriefCache();
  const light = await withSdkVersion('0.3.0', () => serializeNotifications(db, notifications));
  assert.equal(badgeFetches, 0);
  // brief 部分の差分はグループバッジの除去と actors の件数上限だけ
  // （target_post はポスト側の軽量形で別途変わる）。
  assert.deepEqual(stripBadgeKeys(full[0].from), light[0].from);
  assert.equal(light[0].actors.length, 2);
  assert.deepEqual(stripBadgeKeys(full[0].actors.slice(0, 2)), light[0].actors);
  assert.deepEqual(stripBadgeKeys(full[1].from), light[1].from);
  assert.deepEqual(stripBadgeKeys(full[2].from), light[2].from);
  assert.ok(!('group_badges' in light[0].from));
  assert.ok(!('post_group_badges' in light[0].actors[0]));
  assert.deepEqual(light[0].from.display_ranks, full[0].from.display_ranks);
});

test('集約通知は表示する利用者だけを取得し、反応の総数は保つ', async (t) => {
  const { db } = await notificationFixture();
  const actors = Array.from({ length: 100 }, (_, index) => index + 1);
  for (const id of actors.slice(10)) db.users.set(id, { id, name: `user${id}`, settings: {} });
  const sender = { id: 101, name: 'sender', settings: {} };
  db.users.set(sender.id, sender);
  const notifications = [{ id: 1, type: 'like', fromUserId: sender.id, actors, actorCount: 185 }];
  const users = t.mock.method(db, 'getPostAuthorsByIds');
  for (const [version, limit] of [['0.2.9', 10], ['0.3.0', 2]]) {
    users.mock.resetCalls();
    const [notification] = await withSdkVersion(version, () => serializeNotifications(db, notifications));
    assert.deepEqual(users.mock.calls.map((call) => call.arguments[0]), [[sender.id, ...actors.slice(0, limit)]]);
    assert.equal(notification.from.id, sender.id);
    assert.deepEqual(notification.actors.map((actor) => actor.id), actors.slice(0, limit));
    assert.equal(notification.actor_count, 185);
  }
});

test('attachDisplayRanks は settings を持つ行では利用者を再取得せず、結果は従来経路と一致する', async () => {
  const { db } = await notificationFixture();
  const users = [];
  for (let i = 1; i <= 10; i++) users.push(await db.getUserById(i));

  let contextCalls = 0;
  const originalContext = db.getReputationDisplayContext.bind(db);
  db.getReputationDisplayContext = async (...args) => { contextCalls += 1; return originalContext(...args); };
  await attachDisplayRanks(db, users);
  assert.equal(contextCalls, 0);
  const fastPath = users.map((user) => publicDisplayRanks(user));

  const bare = users.map((user) => ({ id: user.id, name: user.name }));
  await attachDisplayRanks(db, bare);
  assert.equal(contextCalls, 1);
  assert.deepEqual(bare.map((user) => publicDisplayRanks(user)), fastPath);

  const profiles = await db.getReputationProfiles([1, 5, 10, 99999]);
  const context = await originalContext([1, 5, 10, 99999]);
  assert.deepEqual(profiles, context.profiles);
});

test('通知一覧のランク取得は送信者全員分で1回だけになる', async () => {
  const { db, notifications } = await notificationFixture();
  let profileFetches = 0;
  const original = db.getReputationProfiles.bind(db);
  db.getReputationProfiles = async (...args) => { profileFetches += 1; return original(...args); };

  clearUserBriefCache();
  const full = await withSdkVersion('0.2.9', () => serializeNotifications(db, notifications));
  assert.equal(profileFetches, 1);
  assert.ok(full[0].from.display_ranks);

  profileFetches = 0;
  clearUserBriefCache();
  const light = await withSdkVersion('0.3.0', () => serializeNotifications(db, notifications));
  assert.equal(profileFetches, 1);
  assert.deepEqual(light[0].from.display_ranks, full[0].from.display_ranks);
});

test('軽量形では表示用本文を持たず、通常形の取得を汚染しない', async () => {
  const { serializePostsBatch, clearImmutablePostCache } = require('./serialize');
  const db = new InMemoryAdapter();
  db.users.set(2, { id: 2, name: 'author', handle_id: 'author' });
  const post = {
    id: 901, userId: 2, user_id: 2,
    content: '本文 [spoiler]秘密[/spoiler] 続き',
    createdAt: '2026-12-01T00:00:00.000Z',
    updated_at: '2026-12-01T00:00:00.000Z',
  };
  db.posts.set(901, post);
  clearImmutablePostCache();
  clearUserBriefCache();
  const light = await withSdkVersion('0.3.0', () => serializePostsBatch(db, [post], null));
  assert.equal(light.length, 1);
  assert.ok(!('view_content' in light[0]));
  assert.ok(!('user' in light[0]));
  const full = await withSdkVersion('0.2.9', () => serializePostsBatch(db, [post], null));
  assert.equal(full.length, 1);
  assert.equal(typeof full[0].view_content, 'string');
  assert.ok(full[0].view_content.length > 0);
  const lightAgain = await withSdkVersion('0.3.0', () => serializePostsBatch(db, [post], null));
  assert.ok(!('view_content' in lightAgain[0]));
  assert.equal(lightAgain[0].content, full[0].content);
});

test('返信可否は可視性判定の関係を使い、投票なしでは投票取得をしない', async () => {
  const { serializePostsBatch } = require('./serialize');
  const db = new InMemoryAdapter();
  db.users.set(2, { id: 2, name: 'author', handle_id: 'author', settings: {}, block: [] });
  db.users.set(3, { id: 3, name: 'viewer', handle_id: 'viewer', settings: {}, block: [] });
  db.follows.set('2:3', new Date().toISOString());
  let pollCalls = 0;
  const originalPolls = db.getPollsByIds.bind(db);
  db.getPollsByIds = async (...args) => { pollCalls += 1; return originalPolls(...args); };
  let snapshotCalls = 0;
  const originalSnapshot = db.getViewerRelationshipSnapshot.bind(db);
  db.getViewerRelationshipSnapshot = async (...args) => { snapshotCalls += 1; return originalSnapshot(...args); };
  const post = {
    id: 902, userId: 2, user_id: 2, content: '本文',
    reply_control: 'following', replyControl: 'following',
    createdAt: '2026-12-01T00:00:00.000Z', updated_at: '2026-12-01T00:00:00.000Z',
  };
  db.posts.set(902, post);
  const [serialized] = await serializePostsBatch(db, [post], 3);
  assert.equal(serialized.can_reply, true);
  assert.equal(pollCalls, 0);
  assert.equal(snapshotCalls, 1);
});

test('継続月数は UTC の登録時刻を基準にし、月末と閏日を正しく扱う', () => {
  const { accountTenureBadge } = require('./accountTenureBadge');
  const from = '2024-01-31T22:36:47.890Z';
  const at = (date, createdAt = from) => accountTenureBadge(createdAt, Date.parse(date));
  assert.equal(at('2024-02-29T22:36:47.889Z'), null);
  assert.deepEqual(at('2024-02-29T22:36:47.890Z'), {
    id: 'reward:months_with_nyaitter', type: 'reward', name: '1 Month with Nyaitter', unit: 'month', months: 1,
  });
  assert.equal(at('2024-03-30T23:59:59.999Z').months, 1);
  assert.equal(at('2024-03-31T22:36:47.890Z').name, '2 Months with Nyaitter');
  assert.equal(at('2025-02-28T22:36:47.890Z', '2025-01-31 22:36:47.890').months, 1);
  assert.equal(at('2025-02-28T22:36:47.890Z', '2025-02-01T07:36:47.890+09:00').months, 1);
  assert.deepEqual(at('2025-02-28T22:36:47.890Z', new Date('2024-02-29T22:36:47.890Z')), {
    id: 'reward:months_with_nyaitter', type: 'reward', name: '1 Year with Nyaitter', unit: 'year', months: 12, years: 1,
  });
  assert.equal(at('2025-04-30T22:36:47.890Z', from).name, '1 Year with Nyaitter');
  assert.equal(at('2026-01-31T22:36:47.890Z', from).name, '2 Years with Nyaitter');
  assert.equal(at('2024-01-01T00:00:00Z', null), null);
  assert.equal(at('2024-01-01T00:00:00Z', 'invalid'), null);
  assert.equal(at('2024-01-01T00:00:00Z'), null);
});

test('装着した Nyaitter 継続バッジは同じ ID のまま更新され、未来の実績は装着できない', async (t) => {
  const { serializeUser, serializeUserBrief } = require('./serialize');
  const { validateBadgeSelection } = require('./accountBadges');
  const id = 'reward:months_with_nyaitter';
  const start = Date.parse('2026-01-31T13:00:00Z');
  t.mock.timers.enable({ apis: ['Date'], now: start });

  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'monthtest' });
  assert.ok(validateBadgeSelection([id], user, []));
  assert.ok(!(await serializeUser(db, user, user.id)).available_badges.some(b => b.id === id));

  t.mock.timers.setTime(Date.parse('2026-02-28T13:00:00Z'));
  assert.equal(validateBadgeSelection([id], user, []), null);
  const own = await serializeUser(db, user, user.id);
  assert.equal(own.available_badges.find(b => b.id === id).months, 1);
  assert.ok(!own.default_badges.includes(id));
  assert.deepEqual((await serializePublicProfile(db, user)).badges, []);
  await db.updateUserProfile(user.id, { settings: { display_badges: [id] } });
  assert.equal(serializeUserBrief(user).badges[0].name, '1 Month with Nyaitter');

  t.mock.timers.setTime(Date.parse('2026-03-31T13:00:00Z'));
  assert.equal((await serializePublicProfile(db, user)).badges[0].name, '2 Months with Nyaitter');
  assert.deepEqual((await serializeUser(db, user, user.id)).settings.display_badges, [id]);
  assert.deepEqual(user.reward_badges || [], []);
});

test('公開バッジにタイトルと説明を出し、公開されていないグループの説明は混ぜない', async () => {
  const { db, user } = await fixture();
  await db.updateGroup('g-open', { description: '公開の活動紹介' });
  await db.updateGroup('g-priv', { description: '非公開の活動紹介' });
  user.admin = true;
  user.verify = true;
  user.reward_badges = ['reward:first_post'];
  user.settings = { display_badges: ['role:admin', 'role:verified', 'role:group:g-open', 'reward:first_post'] };
  clearUserBriefCache();
  const profile = await serializePublicProfile(db, user);
  assert.deepEqual(profile.badges.map(b => b.title), ['NyaitterTeam', 'Verified', 'open-group', '_Poster_']);
  assert.equal(profile.badges[2].summary, '公開の活動紹介');
  assert.ok(!JSON.stringify(profile).includes('非公開の活動紹介'));
  assert.ok(!Object.hasOwn(profile.group_badges[0], 'badge_summary'));
  assert.equal(profile.badges[3].name, '初ポスト');
  assert.equal(profile.badges[3].flavor, '初めての一歩、大きな一歩');
});


test('種類に関係なく保存済みの装着順を保ち、重複や資格を失ったバッジだけ除く', () => {
  const { badgeFields } = require('./accountBadges');
  const user = {
    admin: true,
    verify: false,
    reward_badges: ['reward:first_post'],
    settings: { display_badges: ['role:verified', 'role:group:g1', 'reward:first_post', 'role:admin', 'role:group:g1', 'unknown'] },
  };
  const groups = [{ id: 'g1', name: '公開グループ', icon_data: 'data:image/png;base64,iVBORw0KGgo=' }];
  const ids = ['role:group:g1', 'reward:first_post', 'role:admin'];
  assert.deepEqual(badgeFields(user, groups).badges.map(b => b.id), ids);
  assert.deepEqual(badgeFields(user, groups, true).badges.map(b => b.id), ids);
  assert.deepEqual(badgeFields(user, []).badges.map(b => b.id), ['reward:first_post', 'role:admin']);
  assert.deepEqual(badgeFields({ ...user, settings: {} }, groups).badges.map(b => b.id), ['role:admin', 'role:group:g1']);
});

test('ユーザー検索は一時的なバッジ取得失敗をキャッシュせず、確認済みの空はキャッシュする', async (t) => {
  const { db } = await fixture();
  clearUserBriefCache();
  db.users.set(3, { id: 3, name: 'target-empty', handle_id: 'target-empty' });
  const read = db.getUsersGroupBadgesBatch.bind(db);
  let reads = 0;
  db.getUsersGroupBadgesBatch = async (ids) => {
    if (++reads === 1) throw new Error('test fetch failed');
    return read(ids);
  };
  const app = require('express')();
  app.locals.dbAdapter = db;
  app.use('/users', require('../routes/users'));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  for (let i = 0; i < 3; i++) {
    const res = await fetch(`http://127.0.0.1:${server.address().port}/users/search?q=target`);
    assert.equal(res.status, 200);
    const { users } = await res.json();
    const byId = new Map(users.map(u => [u.id, u.group_badges.map(b => b.name)]));
    assert.deepEqual(byId.get(2), i === 0 ? [] : ['open-group']);
    assert.deepEqual(byId.get(3), []);
    assert.equal(reads, i === 0 ? 1 : 2);
  }
});

test('翻訳不要ヒントは返却本文と表示するマスク理由だけから得る', async () => {
  const { serializePostsBatch, serializeReply, clearImmutablePostCache } = require('./serialize');
  const { translationNoopHints } = require('./translationLanguage');
  const db = new InMemoryAdapter();
  db.users.set(2, { id: 2, name: 'author', handle_id: 'author', settings: {}, block: [] });
  db.users.set(3, { id: 3, name: 'viewer', handle_id: 'viewer', settings: {}, block: [] });
  const now = '2026-12-01T00:00:00.000Z';
  const posts = [
    { id: 991, content: 'こんにちは、世界', mask: true, mask_reason: '주의하세요' },
    { id: 992, content: 'This is an English sentence', mask: false, mask_reason: 'これは非表示の理由です' },
    { id: 993, content: '[attach=@url-v1 /]\n日本語の本文です', mask: false },
    { id: 994, content: 'See this code: `こんにちは、世界`', mask: false },
    { id: 995, content: 'Hello world', mask: true, mask_reason: '  これは日本語の理由です  ' },
  ].map(p => ({ userId: 2, user_id: 2, createdAt: now, updated_at: now, ...p }));
  for (const p of posts) db.posts.set(p.id,p);
  clearImmutablePostCache();
  const serialized = await serializePostsBatch(db, posts, 3);
  assert.equal(serialized.length, 5);
  assert.equal(serialized[0].translation_noop_language, 'ja');
  assert.equal(serialized[0].translation_noop_mask_language, 'ko');
  assert.equal(serialized[1].translation_noop_language,null);
  assert.equal(serialized[1].translation_noop_mask_language,null);
  assert.equal(serialized[1].mask_reason,null);
  assert.equal(serialized[2].translation_noop_language,null);
  assert.equal(serialized[3].translation_noop_language,null);
  assert.equal(serialized[4].translation_noop_language,null);
  assert.equal(serialized[4].translation_noop_mask_language,'ja');
  const reply = await serializeReply(db, posts[0],3);
  assert.equal(reply.translation_noop_language,'ja');
  assert.equal(reply.translation_noop_mask_language,'ko');
  const updated={...posts[0],content:'A different English sentence',updated_at:'2026-12-02T00:00:00.000Z'};
  db.posts.set(updated.id,updated);
  const [after]=await serializePostsBatch(db,[updated],3);
  assert.equal(after.translation_noop_language,null);
  assert.equal(after.translation_noop_mask_language,'ko');
  assert.deepEqual(translationNoopHints('短い',null),{translation_noop_language:null,translation_noop_mask_language:null});
  assert.deepEqual(translationNoopHints('한국어로 작성했습니다',null),{translation_noop_language:'ko',translation_noop_mask_language:null});
  assert.deepEqual(translationNoopHints('こんにちは、世界'.repeat(1000),null),{translation_noop_language:null,translation_noop_mask_language:null});
});

test('post hydration overlaps independent badge display with metrics, and excludes unused discovery authors', async (t) => {
  const { createPostVisibilityContext } = require('./postVisibility');
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({name:'viewer'});
  const author = await db.createUser({name:'author'});
  const quotedAuthor = await db.createUser({name:'quoted'});
  const spare = await db.createUser({name:'spare'});
  const quoted = await db.createPost({userId:quotedAuthor.id,content:'quoted'});
  const root = await db.createPost({userId:author.id,content:'root',repostTo:quoted.id});
  const unused = await db.createPost({userId:spare.id,content:'not in response'});
  const context = await createPostVisibilityContext(db,[root,quoted,unused],viewer.id);
  const expected = await serializePostsBatch(db,[root],viewer.id,null,viewer,context);
  clearUserBriefCache();
  const originalRanks = db.getReputationProfiles.bind(db);
  const originalReactions = db.getViewerPostReactions.bind(db);
  const originalGroupBadges = db.getUsersGroupBadgesBatch.bind(db);
  const releaseRanks = Promise.withResolvers(), reachedMetrics = Promise.withResolvers();
  let rankIds, badgeIds;
  let finished = false;
  t.mock.method(db,'getReputationProfiles',async ids=>{
    rankIds=ids;
    await releaseRanks.promise;
    return originalRanks(ids);
  });
  t.mock.method(db,'getUsersGroupBadgesBatch',async ids=>{
    badgeIds=ids;
    return originalGroupBadges(ids);
  });
  t.mock.method(db,'getViewerPostReactions',async (...args)=>{
    reachedMetrics.resolve();
    return originalReactions(...args);
  });
  const pending=serializePostsBatch(db,[root],viewer.id,null,viewer,context).then(result=>{finished=true;return result;});
  let timer;
  try {
    await Promise.race([reachedMetrics.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('metrics waited for unrelated display rank operation')),1500)})]);
    assert.equal(finished,false,'response must wait for ranks');
    assert.deepEqual([...rankIds].sort(),[author.id,quotedAuthor.id].sort());
    assert.deepEqual([...badgeIds].sort(),[author.id,quotedAuthor.id].sort());
    assert.ok(context.authorsById.has(spare.id),'full visibility context retained');
  } finally {
    clearTimeout(timer);
    releaseRanks.resolve();
    await pending;
  }
  assert.deepEqual(await pending,expected);
});
