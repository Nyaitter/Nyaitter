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
