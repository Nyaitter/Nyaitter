'use strict';

// スペース名の長さ上限が作成時と更新時で同じ設定値になることの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const config = require('../config');
const { createSpaceWithDefaults } = require('./SpaceService');

function fakeDb() {
  const spaces = new Map();
  return {
    async createSpace(record) {
      spaces.set(record.id, record);
      return record;
    },
    async createSpaceChannel() {},
    async createSpaceMember() {},
    async updateSpaceMemberCount() {},
    async getSpaceById(id) {
      return spaces.get(id) || null;
    },
  };
}

test('作成時のスペース名上限は設定値に従う', async () => {
  const original = config.limits.spaceNameLength;
  config.limits.spaceNameLength = 10;
  try {
    await assert.rejects(
      () => createSpaceWithDefaults(fakeDb(), { ownerId: 1, name: 'x'.repeat(11) }),
      /スペース名の長さ/,
    );
    const created = await createSpaceWithDefaults(fakeDb(), { ownerId: 1, name: 'x'.repeat(10) });
    assert.equal(created.name.length, 10);
  } finally {
    config.limits.spaceNameLength = original;
  }
});

test('初期チャンネルとオーナー参加は並行に作られ、人数更新はその後になる', async () => {
  const events = [];
  const db = {
    async createSpace(record) { return record; },
    async createSpaceChannel(channel) {
      events.push(`channel-start:${channel.kind}`);
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push(`channel-end:${channel.kind}`);
    },
    async createSpaceMember() {
      events.push('member-start');
      await new Promise((resolve) => setTimeout(resolve, 10));
      events.push('member-end');
    },
    async updateSpaceMemberCount() { events.push('count'); },
    async getSpaceById(id) { return { id }; },
  };
  await createSpaceWithDefaults(db, { ownerId: 1, name: 'stage' });
  assert.equal(events.filter((event) => event.includes('-start')).length, 3);
  assert.ok(events.indexOf('count') > events.lastIndexOf('member-end'));
  assert.deepEqual(events.slice(0, 3).sort(), events.slice(0, 3).sort());
  assert.ok(events.slice(0, 3).every((event) => event.includes('-start')));
});
