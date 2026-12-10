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
