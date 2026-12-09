'use strict';

// プロフィールのグループバッジが公開範囲どおりになることの回帰テスト。
// バッジの正規経路（一括取得・フォールバック）は公開グループ＋アイコンありだけを返す。
// knownGroups 経由でも他人向けは同じ範囲に絞り、本人の未選別バッジを共有キャッシュへ入れない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { serializePublicProfile, clearUserBriefCache } = require('./serialize');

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
