'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');

const sent = [];
const webpushPath = require.resolve('web-push');
require.cache[webpushPath] = {
  exports: {
    setVapidDetails() {},
    async sendNotification(subscription, payload, options) {
      sent.push({ subscription, payload: JSON.parse(payload), options });
    },
  },
};

const PushNotificationService = require('./PushNotificationService');
const config = require('../config');

function makeService({
  activeSession = false,
  resolveEndpointAgent = async () => ({}),
  proofState = { configured: true, version: 1, proved_version: 1 },
} = {}) {
  const dbAdapter = {
    async getPushSubscriptions(userId) {
      return [{
        endpoint: 'https://push.example.com/sub-1',
        keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
        sessionToken: `session-${userId}`,
      }];
    },
    async getSessionByToken(token) {
      const userId = Number(String(token).replace('session-', ''));
      return Number.isInteger(userId) ? { userId } : null;
    },
    async deletePushSubscription() {},
    async getDmKeyProofState() {
      return proofState;
    },
  };
  return new PushNotificationService({
    dbAdapter,
    pushConfig: {
      vapidSubject: 'mailto:test@example.com',
      vapidPublicKey: 'public-key',
      vapidPrivateKey: 'private-key',
    },
    realtime: { hasActiveSessionConnection: () => activeSession },
    resolveEndpointAgent,
  });
}

test('DM push delivers the message preview to an offline user', async () => {
  sent.length = 0;
  const service = makeService();
  const result = await service.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: 'こんにちは\n  元気？' },
  });
  assert.equal(result.delivered, 1);
  assert.equal(sent.length, 1);
  assert.equal(sent[0].payload.title, '送信者');
  assert.equal(sent[0].payload.body, 'こんにちは 元気？');
  assert.equal(sent[0].payload.tag, 'dm-42');
  assert.equal(sent[0].payload.url, '#dm/42');
  assert.equal(sent[0].payload.user_id, 10);
  assert.equal(sent[0].options.topic, 'nyaitter-dm-42');
});

test('DM push never includes encrypted or empty content', async () => {
  sent.length = 0;
  const service = makeService();
  await service.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: '', e2e: { ct: { 10: 'cipher' } } },
  });
  assert.equal(sent[0].payload.body, '新しいメッセージが届きました');

  sent.length = 0;
  await service.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: '', attachments: [{ id: 'a1' }] },
  });
  assert.equal(sent[0].payload.body, '新しいメッセージが届きました');
});

test('DM push sends the envelope only to a proved session', async () => {
  const envelope = { v: 2, kv: 3, iv: 'aXY', data: 'Y2lwaGVy' };
  sent.length = 0;
  const provedService = makeService();
  await provedService.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: '', e2e: envelope },
  });
  assert.equal(sent[0].payload.body, '新しいメッセージが届きました');
  assert.deepEqual(sent[0].payload.dm_e2e, { dm_id: '42', ...envelope });

  sent.length = 0;
  const unprovedService = makeService({
    proofState: { configured: true, version: 1, proved_version: 0 },
  });
  await unprovedService.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: '', e2e: envelope },
  });
  assert.equal(sent[0].payload.body, '新しいメッセージが届きました');
  assert.equal(sent[0].payload.dm_e2e, undefined);
  assert.ok(!JSON.stringify(sent[0].payload).includes(envelope.data));
});

test('push is skipped for the session that is connected', async () => {
  sent.length = 0;
  const service = makeService({ activeSession: true });
  const result = await service.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: 'hi' },
  });
  assert.equal(result.delivered, 0);
  assert.equal(result.skipped, 1);
  assert.equal(sent.length, 0);
});

test('notification push is skipped while another session is connected', async () => {
  sent.length = 0;
  const ConnectionManager = require('./realtime/ConnectionManager');
  const realtime = new ConnectionManager();
  const socket = {
    readyState: 1,
    isAlive: true,
    on() {},
    send() {},
    close() {},
    terminate() {},
  };
  realtime.register(10, socket, 'session-hash-live', { tokenType: 'session' });
  const service = new PushNotificationService({
    dbAdapter: {
      async getPushSubscriptions() {
        return [{
          endpoint: 'https://push.example.com/sub-1',
          keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
          // 購読に残るセッションは再ログイン後の接続とは別物になる。
          sessionToken: 'session-hash-stale',
        }];
      },
      async getSessionByToken() {
        return { userId: 10 };
      },
      async deletePushSubscription() {},
    },
    pushConfig: {
      vapidSubject: 'mailto:test@example.com',
      vapidPublicKey: 'public-key',
      vapidPrivateKey: 'private-key',
    },
    realtime,
    resolveEndpointAgent: async () => ({}),
  });
  try {
    const result = await service.sendNotificationToUser(10, {
      id: 7,
      type: 'like',
      from: { id: 20, name: '送信者' },
      target: { kind: 'post', id: 5 },
    });
    assert.equal(result.delivered, 0);
    assert.equal(result.skipped, 1);
    assert.equal(sent.length, 0);
  } finally {
    realtime.unregister(10, socket);
  }
});

test('notification push resumes after the session disconnects', async () => {
  sent.length = 0;
  const ConnectionManager = require('./realtime/ConnectionManager');
  const realtime = new ConnectionManager();
  const socket = {
    readyState: 1,
    isAlive: true,
    on() {},
    send() {},
    close() {},
    terminate() {},
  };
  realtime.register(10, socket, 'session-hash-live', { tokenType: 'session' });
  realtime.unregister(10, socket);
  const service = new PushNotificationService({
    dbAdapter: {
      async getPushSubscriptions() {
        return [{
          endpoint: 'https://push.example.com/sub-1',
          keys: { p256dh: 'p256dh-key', auth: 'auth-key' },
          sessionToken: 'session-hash-stale',
        }];
      },
      async getSessionByToken() {
        return { userId: 10 };
      },
      async deletePushSubscription() {},
    },
    pushConfig: {
      vapidSubject: 'mailto:test@example.com',
      vapidPublicKey: 'public-key',
      vapidPrivateKey: 'private-key',
    },
    realtime,
    resolveEndpointAgent: async () => ({}),
  });
  const result = await service.sendNotificationToUser(10, {
    id: 7,
    type: 'like',
    from: { id: 20, name: '送信者' },
    target: { kind: 'post', id: 5 },
  });
  assert.equal(result.delivered, 1);
  assert.equal(sent.length, 1);
});

test('notification push still builds its payload after the shared fan-out refactor', async () => {
  sent.length = 0;
  const service = makeService();
  const result = await service.sendNotificationToUser(10, {
    id: 7,
    type: 'like',
    from: { id: 20, name: '送信者' },
    target: { kind: 'post', id: 5 },
  });
  assert.equal(result.delivered, 1);
  assert.equal(sent[0].payload.tag, 'notification-7');
  assert.equal(sent[0].options.topic, 'nyaitter-7');
  assert.match(sent[0].payload.title, /送信者/);
});

test('aggregated like push names the two latest actors and the remaining count', async () => {
  sent.length = 0;
  const service = makeService();
  const result = await service.sendNotificationToUser(10, {
    id: 8,
    type: 'like',
    from: { id: 22, name: '三人目' },
    actors: [
      { id: 22, name: '三人目' },
      { id: 21, name: '二人目' },
      { id: 20, name: '一人目' },
    ],
    actor_count: 3,
    target: { kind: 'post', id: 5 },
  });
  assert.equal(result.delivered, 1);
  assert.equal(sent[0].payload.title, '@三人目 さん、@二人目 さん、他1人があなたのポストにいいねしました。');
});

test('push is skipped when the endpoint does not resolve to a public address', async () => {
  sent.length = 0;
  const service = makeService({ resolveEndpointAgent: async () => null });
  const result = await service.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: 'hi' },
  });
  assert.equal(result.delivered, 0);
  assert.equal(result.skipped, 1);
  assert.equal(sent.length, 0);
});

test('disabled push service sends nothing', async () => {
  sent.length = 0;
  const service = new PushNotificationService({ dbAdapter: {}, pushConfig: {} });
  assert.equal(service.enabled, false);
  const result = await service.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: 'hi' },
  });
  assert.equal(result.attempted, 0);
  assert.equal(sent.length, 0);
});

test('DM push hides the preview from an unproved session', async () => {
  sent.length = 0;
  const service = makeService({
    proofState: { configured: true, version: 1, proved_version: 0 },
  });
  const result = await service.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: '秘密の本文' },
  });
  assert.equal(result.delivered, 1);
  assert.equal(sent[0].payload.body, '新しいメッセージが届きました');
});

test('DM push hides the preview when the key code is not set up', async () => {
  sent.length = 0;
  const service = makeService({
    proofState: { configured: false, version: 0, proved_version: 0 },
  });
  const result = await service.sendDmMessageToUser(10, {
    dmId: '42',
    sender: { id: 20, name: '送信者' },
    message: { userid: 20, type: 'user', content: '秘密の本文' },
  });
  assert.equal(result.delivered, 1);
  assert.equal(sent[0].payload.body, '新しいメッセージが届きました');
});

test('DM push keeps the preview while E2E is disabled', async () => {
  sent.length = 0;
  const service = makeService({
    proofState: { configured: false, version: 0, proved_version: 0 },
  });
  const previous = config.dm.e2eEnabled;
  config.dm.e2eEnabled = false;
  try {
    const result = await service.sendDmMessageToUser(10, {
      dmId: '42',
      sender: { id: 20, name: '送信者' },
      message: { userid: 20, type: 'user', content: 'こんにちは' },
    });
    assert.equal(result.delivered, 1);
    assert.equal(sent[0].payload.body, 'こんにちは');
  } finally {
    config.dm.e2eEnabled = previous;
  }
});
