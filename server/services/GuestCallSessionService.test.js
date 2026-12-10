'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const {
  createGuestCallSession,
  getGuestCallSession,
  revokeGuestCallSession,
} = require('./GuestCallSessionService');

test('ゲストセッションは作成・取得・失効が従来どおり動く', () => {
  const first = createGuestCallSession('stage-a');
  const second = createGuestCallSession('stage-b');
  assert.equal(getGuestCallSession(first.token)?.stageId, 'stage-a');
  assert.equal(getGuestCallSession(second.token)?.stageId, 'stage-b');
  revokeGuestCallSession(first.token);
  assert.equal(getGuestCallSession(first.token), null);
  assert.equal(getGuestCallSession(second.token)?.stageId, 'stage-b');
  assert.equal(getGuestCallSession('unknown-token'), null);
  revokeGuestCallSession(second.token);
});

test('ゲストセッションの保持総数には上限がある', () => {
  const tokens = [];
  try {
    let rejected = false;
    for (let i = 0; i < 10001; i += 1) {
      try {
        tokens.push(createGuestCallSession('stage-cap').token);
      } catch (error) {
        assert.equal(error.statusCode, 429);
        rejected = true;
        break;
      }
    }
    assert.equal(rejected, true);
    assert.ok(tokens.length <= 10000);
  } finally {
    for (const token of tokens) revokeGuestCallSession(token);
  }
});
