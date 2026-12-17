'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { equalBase64UrlSignature } = require('./compareSignature');
const { encodeSignedCursor, decodeSignedCursor } = require('./signedCursor');
const { signPushHandoff, verifyPushHandoff } = require('./pushHandoff');
const { setRememberedAccountsCookie, readRememberedAccounts } = require('../services/auth/RememberedAccountService');

test('署名比較は同じ長さの ASCII base64url として扱う', () => {
  assert.equal(equalBase64UrlSignature('abc_-', 'abc_-'), true);
  assert.equal(equalBase64UrlSignature('xyz_-', 'abc_-'), false);
  for (const invalid of [null, '', 'abc', '署名の例文', 'ab c_', 'abc_\n']) {
    assert.equal(equalBase64UrlSignature(invalid, 'abc_-'), false);
  }
});

test('有効な既存形式のカーソル・通知の引き継ぎ・記憶済みアカウントを読み続けられる', () => {
  const state = { offset: 50 };
  assert.deepEqual(decodeSignedCursor('page.', encodeSignedCursor('page.', state)), state);
  const handoff = { userId: 1, notificationId: '12', dmId: 'conversation', type: 'dm_call' };
  const signature = signPushHandoff(handoff);
  assert.deepEqual(verifyPushHandoff({ ...handoff, ...signature }), { ...handoff, expiresAt: signature.exp });
  const accounts = [{ userId: 1, token: 'test-session' }];
  let encoded;
  setRememberedAccountsCookie({ cookie(_name, value) { encoded = value; } }, accounts);
  assert.deepEqual(readRememberedAccounts({ headers: { cookie: 'nyaitter_accounts=' + encoded } }), accounts);
});
