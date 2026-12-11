'use strict';

// 第77ラウンドC: 通知の量産、メンションの扇形拡大、SMTP送信の期限と
// 本文の扱い、DM作成と会話鍵保存の制限を防ぐ。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const net = require('node:net');
const express = require('express');
const config = require('../config');

// DMルーター読み込み前に上限を小さくして、制限の効きを確認できるようにする。
config.rateLimit.dmSend.max = 3;
config.dm.e2eEnabled = false;

const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { createNotificationIfAllowed } = require('../services/NotificationDeliveryService');
const { processCreatePostAction } = require('../services/PostActionProcessor');
const EmailService = require('../services/auth/EmailService');
const { buildSmtpMessage, dotStuffSmtpText } = require('../utils/smtpMessage');
const dmRouter = require('./dm');

function makeContext(db, userId) {
  return {
    db,
    storage: undefined,
    realtime: undefined,
    autoModerationService: undefined,
    authRequest: { user: { id: userId }, headers: { cookie: '' } },
  };
}

async function settleNotifications(db, userId, expectedCount, timeoutMs = 3000) {
  const start = Date.now();
  for (;;) {
    const list = await db.getNotifications(userId, 100, 0);
    if (list.length >= expectedCount) return list;
    if (Date.now() - start > timeoutMs) return list;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

test('フォローや招待の繰り返しでは同じ通知を量産しない', async () => {
  const db = new InMemoryAdapter();
  const victim = await db.createUser({ name: 'victim' });
  const actor = await db.createUser({ name: 'actor' });
  const other = await db.createUser({ name: 'other' });

  for (let i = 0; i < 20; i += 1) {
    await createNotificationIfAllowed(db, {
      userId: victim.id, type: 'follow', fromUserId: actor.id,
      target: { kind: 'user', id: victim.id },
    });
  }
  for (let i = 0; i < 5; i += 1) {
    await createNotificationIfAllowed(db, {
      userId: victim.id, type: 'group_invite', fromUserId: actor.id,
      target: { kind: 'route', value: '#groups' },
      message: '「テスト」へのグループ招待が届いています。',
    });
  }
  // 別の相手からのフォローと、別のグループへの招待は従来どおり届く。
  await createNotificationIfAllowed(db, {
    userId: victim.id, type: 'follow', fromUserId: other.id,
    target: { kind: 'user', id: victim.id },
  });
  await createNotificationIfAllowed(db, {
    userId: victim.id, type: 'group_invite', fromUserId: actor.id,
    target: { kind: 'route', value: '#groups' },
    message: '「別」へのグループ招待が届いています。',
  });

  const notifications = await db.getNotifications(victim.id, 100, 0);
  assert.equal(notifications.filter((n) => n.type === 'follow').length, 2);
  assert.equal(notifications.filter((n) => n.type === 'group_invite').length, 2);
});

test('メンションは一括解決し、実在しない宛先へ通知を作らず、作成の同時実行を絞る', async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const targets = [];
  for (let i = 0; i < 30; i += 1) {
    const target = await db.createUser({ name: `target${i}` });
    await db.updateUserProfile(target.id, { handle_id: `target_${i}` });
    targets.push(target);
  }

  let singleHandleCalls = 0;
  const originalHandle = db.getUserByHandleId.bind(db);
  db.getUserByHandleId = async (handle) => { singleHandleCalls += 1; return originalHandle(handle); };
  let concurrent = 0;
  let maxConcurrent = 0;
  const originalCreate = db.createNotification.bind(db);
  db.createNotification = async (data) => {
    concurrent += 1;
    maxConcurrent = Math.max(maxConcurrent, concurrent);
    await new Promise((resolve) => setTimeout(resolve, 10));
    concurrent -= 1;
    return originalCreate(data);
  };

  const handles = targets.map((_, i) => `@target_${i}`).join(' ');
  const missingHandles = Array.from({ length: 50 }, (_, i) => `@missing_${i}`).join(' ');
  const missingIds = Array.from({ length: 50 }, (_, i) => `@${900000 + i}`).join(' ');
  await processCreatePostAction(makeContext(db, author.id), {
    content: `${handles} ${missingHandles} ${missingIds}`,
  });

  const first = await settleNotifications(db, targets[0].id, 1);
  assert.equal(first.filter((n) => n.type === 'mention').length, 1);
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(singleHandleCalls, 0, 'ハンドルは単件取得を繰り返さず一括で解決すること');
  assert.ok(maxConcurrent <= 8, `通知作成の同時実行が絞られること: ${maxConcurrent}`);
  for (const target of targets) {
    const list = await db.getNotifications(target.id, 100, 0);
    assert.equal(list.filter((n) => n.type === 'mention').length, 1);
  }
});

test('SMTP本文のドット行とヘッダーの改行で送信内容を壊せない', () => {
  assert.equal(dotStuffSmtpText('a\n.\n..b'), 'a\r\n..\r\n...b');
  const message = buildSmtpMessage({
    from: 'noreply@example.com\r\nRCPT TO:<x@example.com>',
    to: 'a@example.com',
    subject: '件名\r\nBcc: x@example.com',
    text: 'hello\n.\nQUIT',
  });
  const lines = message.split('\r\n');
  assert.equal(lines.filter((line) => line === '.').length, 1, '終端のドットは最後の1行だけ');
  assert.equal(lines[lines.length - 1], '.');
  assert.ok(!lines.some((line) => line.startsWith('RCPT TO:')), '差出人の改行がコマンド行にならないこと');
  assert.ok(!lines.some((line) => line.startsWith('Bcc:')), '件名の改行がヘッダーにならないこと');
});

test('少しずつ応答し続けるSMTPサーバーでも送信が期限で終わる', async () => {
  const server = net.createServer((socket) => {
    socket.write('220-');
    const timer = setInterval(() => socket.write('x'), 50);
    socket.on('close', () => clearInterval(timer));
    socket.on('error', () => clearInterval(timer));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const service = new EmailService({ config: {} });
    await assert.rejects(
      service._sendViaSmtp(
        { host: '127.0.0.1', port: server.address().port, user: 'u', pass: 'p' },
        { to: 'a@example.com', from: 'noreply@example.com', subject: 's', text: 'hi' },
        { deadlineMs: 300 },
      ),
      /timeout/,
    );
  } finally {
    server.close();
  }
});

let dmServer;
let dmBase;
let dmToken;
let dmMemberIds;

before(async () => {
  const db = new InMemoryAdapter();
  const alice = await db.createUser({ scid: 'alice77', name: 'Alice', auth_provider: 'scratch' });
  dmMemberIds = [];
  for (let i = 0; i < 5; i += 1) {
    const member = await db.createUser({ scid: `member77_${i}`, name: `Member${i}`, auth_provider: 'scratch' });
    dmMemberIds.push(member.id);
  }
  dmToken = (await new SessionManager({ dbAdapter: db }).createSession(alice.id, {})).token;
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  dmServer = await new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
  dmBase = `http://127.0.0.1:${dmServer.address().port}`;
});

after(() => dmServer.close());

test('DMの作成を繰り返すと送信と同じ枠で制限される', async () => {
  const statuses = [];
  for (const memberId of dmMemberIds) {
    const res = await fetch(`${dmBase}/dm`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${dmToken}` },
      body: JSON.stringify({ member: [memberId] }),
    });
    statuses.push(res.status);
    await res.json().catch(() => ({}));
  }
  assert.deepEqual(statuses.slice(0, 3), [201, 201, 201]);
  assert.equal(statuses[3], 429);
});
