'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const { isAnyGroupAdmin, createGroupWithDefaultRoles } = require('./GroupService');

let groupSeq = 0;
async function addGroup(db, { ownerId, userId, role = null, status = 'active', deleted = false }) {
  groupSeq += 1;
  const group = await db.createGroup({ id: `group-${groupSeq}`, name: `g${groupSeq}`, ownerId, visibility: 'open' });
  let roleId = null;
  if (role) {
    roleId = `role-${groupSeq}`;
    await db.createGroupRole({ id: roleId, groupId: group.id, ...role });
  }
  await db.createGroupMembership({ groupId: group.id, userId, roleId, status });
  if (deleted) db.groups.get(group.id).deletedAt = new Date().toISOString();
  return group;
}

// hasAnyGroupAdmin を隠したラッパーで、従来の所属グループ走査経路を再現する。
function legacyDb(db) {
  return new Proxy(db, {
    get(target, prop) {
      if (prop === 'hasAnyGroupAdmin') return undefined;
      const value = target[prop];
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

test('isAnyGroupAdmin は従来の走査経路と同じ判定を返す', async () => {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  const member = await db.createUser({ name: 'member' });
  const admin = await db.createUser({ name: 'admin' });
  const defaultOwnerRole = await db.createUser({ name: 'default-owner-role' });
  const bannedAdmin = await db.createUser({ name: 'banned-admin' });
  const deletedGroupAdmin = await db.createUser({ name: 'deleted-group-admin' });
  const noGroups = await db.createUser({ name: 'no-groups' });

  await addGroup(db, { ownerId: owner.id, userId: owner.id });
  await addGroup(db, { ownerId: owner.id, userId: member.id, role: { name: 'member', permissions: ['post'], isSystem: true } });
  await addGroup(db, { ownerId: owner.id, userId: admin.id, role: { name: 'mod', permissions: ['admin'] } });
  await addGroup(db, { ownerId: owner.id, userId: defaultOwnerRole.id, role: { name: 'owner', permissions: ['admin'], isSystem: true } });
  await addGroup(db, { ownerId: owner.id, userId: bannedAdmin.id, role: { name: 'mod', permissions: ['admin'] }, status: 'banned' });
  await addGroup(db, { ownerId: owner.id, userId: deletedGroupAdmin.id, role: { name: 'mod', permissions: ['admin'] }, deleted: true });

  const expected = new Map([
    [owner.id, true],
    [member.id, false],
    [admin.id, true],
    [defaultOwnerRole.id, false],
    [bannedAdmin.id, false],
    [deletedGroupAdmin.id, false],
    [noGroups.id, false],
  ]);
  for (const [userId, want] of expected) {
    assert.equal(await isAnyGroupAdmin(db, userId), want, `new path user ${userId}`);
    assert.equal(await isAnyGroupAdmin(legacyDb(db), userId), want, `legacy path user ${userId}`);
  }
});

test('isAnyGroupAdmin は所属グループ一覧を取得しない', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'spy' });
  let getUserGroupsCalls = 0;
  const original = db.getUserGroups.bind(db);
  db.getUserGroups = async (...args) => { getUserGroupsCalls += 1; return original(...args); };
  assert.equal(await isAnyGroupAdmin(db, user.id), false);
  assert.equal(getUserGroupsCalls, 0);
});

test('Postgres の hasAnyGroupAdmin は EXISTS 1クエリで判定する', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql, values) {
      queries.push({ sql, values });
      return { rows: [{ is_admin: true }] };
    },
  };
  assert.equal(await adapter.hasAnyGroupAdmin(42), true);
  assert.equal(queries.length, 1);
  assert.match(queries[0].sql, /SELECT EXISTS/);
  assert.match(queries[0].sql, /gm\.status = 'active'/);
  assert.match(queries[0].sql, /g\.deleted_at IS NULL/);
  assert.match(queries[0].sql, /r\.permissions \? 'admin'/);
  assert.deepEqual(queries[0].values, [42]);
  assert.equal(await adapter.hasAnyGroupAdmin('not-a-number'), false);
  assert.equal(queries.length, 1);
});

test('初期ロール作成が失敗したら両方の完了後にグループを片付ける', async () => {
  const events = [];
  const db = {
    async createGroup(record) { events.push('group'); return record; },
    async createGroupRole(role) {
      events.push(`role-start:${role.name}`);
      await new Promise((resolve) => setTimeout(resolve, role.name === 'admin' ? 1 : 20));
      events.push(`role-end:${role.name}`);
      if (role.name === 'admin') throw new Error('role failed');
    },
    async createGroupMembership() { events.push('membership'); },
    async deleteGroup() { events.push('delete'); },
  };
  await assert.rejects(
    () => createGroupWithDefaultRoles(db, { ownerId: 1, name: 'g' }),
    /role failed/,
  );
  assert.deepEqual(events, [
    'group', 'role-start:admin', 'role-start:member',
    'role-end:admin', 'role-end:member', 'delete',
  ]);
});
