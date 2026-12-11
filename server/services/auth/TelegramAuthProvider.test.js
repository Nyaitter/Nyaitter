'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { test } = require('node:test');
const TelegramAuthProvider = require('./providers/TelegramAuthProvider');

const BOT_TOKEN = 'test-bot-token';
const NOW_MS = 1700000000000;
const NOW_SECONDS = Math.floor(NOW_MS / 1000);

function signedPayload(authDate) {
  const payload = {
    id: 123456789,
    first_name: 'Test',
    username: 'test_user',
    auth_date: authDate,
  };
  const dataCheckString = Object.keys(payload)
    .sort()
    .map((key) => `${key}=${String(payload[key])}`)
    .join('\n');
  const secretKey = crypto.createHash('sha256').update(BOT_TOKEN).digest();
  payload.hash = crypto.createHmac('sha256', secretKey).update(dataCheckString).digest('hex');
  return payload;
}

function config() {
  return {
    auth: {
      methods: {
        telegram: {
          enabled: true,
          botToken: BOT_TOKEN,
          botUsername: 'test_bot',
        },
      },
    },
  };
}

async function verifyAt(authDate) {
  const provider = new TelegramAuthProvider();
  const originalNow = Date.now;
  Date.now = () => NOW_MS;
  try {
    return await provider.verify({}, signedPayload(authDate), { config: config() });
  } finally {
    Date.now = originalNow;
  }
}

test('Telegram認証は5分以内のペイロードを受け付ける', async () => {
  for (const ageSeconds of [0, 299, 300]) {
    const result = await verifyAt(NOW_SECONDS - ageSeconds);
    assert.equal(result.success, true);
    assert.equal(result.identity.authProvider, 'telegram');
    assert.equal(result.identity.externalId, '123456789');
  }
});

test('Telegram認証は5分を超えたペイロードを期限切れにする', async () => {
  for (const ageSeconds of [301, 3600]) {
    await assert.rejects(
      () => verifyAt(NOW_SECONDS - ageSeconds),
      (error) => {
        assert.equal(error.status, 400);
        assert.equal(error.code, 'telegram_auth_date_stale');
        assert.equal(error.message, 'Telegram の認証情報の有効期限が切れています。もう一度ログインしてください。');
        return true;
      },
    );
  }
});

test('Telegram認証は期限切れの後に新しいペイロードでログインできる', async () => {
  await assert.rejects(
    () => verifyAt(NOW_SECONDS - 301),
    (error) => error.code === 'telegram_auth_date_stale',
  );
  const result = await verifyAt(NOW_SECONDS);
  assert.equal(result.success, true);
});
