'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getPresenceForUsers } = require('./PresenceService');

test('getPresenceForUsers は100人を超えても全員分を返す', async () => {
  const ids = Array.from({ length: 150 }, (_, i) => i + 1);
  const db = {
    async getUsersPresenceByIds(requested) {
      return requested.map((id) => ({ id, settings: {} }));
    },
  };
  const realtime = {
    getPresenceStates(requested) {
      return new Map(requested.map((id) => [id, 'online']));
    },
  };
  const result = await getPresenceForUsers(db, realtime, ids);
  assert.equal(Object.keys(result).length, ids.length);
  for (const id of ids) {
    assert.equal(result[id].state, 'online');
  }
});

test('在席表示のフォロー照会は表示候補の鍵付き利用者に限る', async () => {
  const users = [
    { id: 1, lock: true, settings: { presence_text: 'self' } },
    { id: 2, settings: { presence_text: 'public' } },
    { id: 3, lock: true, settings: { presence_status: 'private', presence_text: 'private' } },
    { id: 4, lock: true, settings: { presence_text: 'blocked' } },
    { id: 5, lock: true, settings: { presence_status: 'dnd', presence_text: 'follower' } },
    { id: 6, settings: { lock: true, presence_text: 'locked' } },
  ];
  const followLookups = [];
  const db = {
    async getUsersPresenceByIds(ids) {
      return users.filter(({ id }) => ids.includes(id));
    },
    async getUsersBlockListsByIds(ids) {
      return users.filter(({ id }) => ids.includes(id))
        .map(({ id }) => ({ id, block: id === 4 ? [1] : [] }));
    },
    async getFollowRelationshipSnapshot(viewerId, ids) {
      followLookups.push({ viewerId, ids });
      return { followingIds: [5] };
    },
  };
  const realtime = {
    getPresenceStates(ids) {
      return new Map(ids.map((id) => [id, 'online']));
    },
  };

  assert.deepEqual(await getPresenceForUsers(db, realtime, [1, 2, 3, 4, 7], 1), {
    1: { state: 'online', text: 'self' },
    2: { state: 'online', text: 'public' },
    3: { state: 'offline' },
    4: { state: 'offline' },
  });
  assert.deepEqual(await getPresenceForUsers(db, realtime, [5, 6], 1), {
    5: { state: 'dnd', text: 'follower' },
    6: { state: 'offline' },
  });
  assert.deepEqual(followLookups, [{ viewerId: 1, ids: [5, 6] }]);
});
