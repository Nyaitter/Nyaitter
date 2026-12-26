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
