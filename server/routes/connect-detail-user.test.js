'use strict';

// Connect インスタンス詳細の参加者 user が、生レコードではなく
// 公開用の射影（brief）で返ることの回帰テスト。
// 設定・ブロック関係・年齢推定などの非公開項目が含まれてはならない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const connectRouter = require('./connect');

test('インスタンス詳細の参加者 user に非公開項目が含まれない', async (t) => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ name: 'host' });
  const participant = await db.createUser({ name: 'participant' });
  const viewer = await db.createUser({ name: 'viewer' });

  // 参加者の生レコードに非公開項目を持たせる。
  const stored = db.users.get(participant.id);
  stored.settings = { notifications: { push: true }, imposter: { parent_id: 999 } };
  stored.block = [123, 456];
  stored.age_estimate = 15;
  stored.age_source = 'ai';
  stored.shadow = true;
  stored.freeze = '規約違反';
  stored.external_id = 'ext-123';

  const instance = await db.createConnectInstance({ hostId: host.id, name: '公開インスタンス', type: 'public' });
  await db.createConnectParticipant({ instanceId: instance.id, userId: participant.id, role: 'member' });

  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/connect', connectRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());

  // 参加していない第三者でも、public インスタンスの詳細は取得できる。
  const res = await fetch(`http://127.0.0.1:${server.address().port}/connect/instances/${instance.id}`, {
    headers: { authorization: `Bearer ${session.token}` },
  });
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  assert.equal(body.participants.length, 1);
  const user = body.participants[0].user;
  assert.equal(user.name, 'participant');
  for (const key of ['settings', 'block', 'age_estimate', 'age_source', 'age_samples', 'shadow', 'freeze', 'external_id', 'provider_domain', 'uuid']) {
    assert.equal(Object.hasOwn(user, key), false, `${key} が漏れている`);
  }
  assert.ok(Object.hasOwn(user, 'display_ranks'));
});
