'use strict';

// 外部認証先への通信が返らないとき、要求を際限なく抱えないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const OAuth2ProviderBase = require('./providers/OAuth2ProviderBase');
const WhatsAppCodeService = require('./WhatsAppCodeService');

function captureFetch(response) {
  const calls = [];
  const original = global.fetch;
  global.fetch = async (url, options = {}) => {
    calls.push({ url, options });
    return typeof response === 'function' ? response() : response;
  };
  return { calls, restore: () => { global.fetch = original; } };
}

const jsonResponse = (body) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'content-type': 'application/json' },
});

test('OAuthのトークン交換とユーザー情報取得に打ち切りがある', async () => {
  const provider = new OAuth2ProviderBase({
    authorizeUrl: 'https://example.com/authorize',
    tokenUrl: 'https://example.com/token',
    userinfoUrl: 'https://example.com/userinfo',
    scope: 'openid',
    configKey: 'example',
  });
  Object.defineProperty(provider, 'name', { value: 'example' });
  const config = { auth: { methods: { example: { clientId: 'id', clientSecret: 'secret' } } } };
  const { calls, restore } = captureFetch(() => jsonResponse({ access_token: 'token', sub: '1', email: 'a@example.com' }));
  try {
    await provider._exchangeCode('code', 'https://example.com/cb', { v: 'verifier' }, config);
    await provider._fetchUserInfo('token', null, { n: 'nonce' }, config);
  } finally {
    restore();
  }
  assert.equal(calls.length, 2);
  for (const call of calls) assert.ok(call.options.signal instanceof AbortSignal);
});

test('WhatsAppのコード送信に打ち切りがある', async () => {
  const service = new WhatsAppCodeService({
    config: { auth: { methods: { whatsapp: { phoneNumberId: '1', accessToken: 'token', templateName: 'code' } } } },
  });
  const { calls, restore } = captureFetch(() => jsonResponse({}));
  try {
    await service.sendVerificationCode('+819000000000', '123456');
  } finally {
    restore();
  }
  assert.equal(calls.length, 1);
  assert.ok(calls[0].options.signal instanceof AbortSignal);
  clearInterval(service.cleanupInterval);
});
