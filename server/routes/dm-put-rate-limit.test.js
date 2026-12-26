'use strict';

// DM設定変更（PUT /:dmId）に送信回数の制限がかかることの回帰テスト。
// 制限がないと、設定変更のたびに履歴・未読が量産される。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const dmRouter = require('./dm');

// キーコードのゲートは切っておく
config.dm.e2eEnabled = false;

let server;
let base;
let db;
let token;
let dmId;

before(async () => {
  db = new InMemoryAdapter();
  const viewer = await db.createUser({ scid: 'rl_viewer', name: 'Viewer', auth_provider: 'scratch' });
  const member = await db.createUser({ scid: 'rl_member', name: 'Member', auth_provider: 'scratch' });
  const dm = await db.createGroupDm({ hostId: viewer.id, member: [viewer.id, member.id], title: 'g' });
  dmId = dm.id;
  const session = await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {});
  token = session.token;
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/dm', dmRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('DM設定変更は短時間の繰り返しで制限される', async () => {
  let succeeded = 0;
  let limitedAt = null;
  for (let attempt = 1; attempt <= 40; attempt += 1) {
    const res = await fetch(`${base}/dm/${dmId}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: `title ${attempt}` }),
    });
    if (res.status === 200) {
      succeeded += 1;
      continue;
    }
    if (res.status === 429) {
      limitedAt = attempt;
      break;
    }
    assert.fail(`想定外の応答: ${res.status} ${await res.text()}`);
  }
  assert.ok(succeeded >= 1, '最初の設定変更は通る');
  assert.ok(limitedAt != null, '短時間の繰り返しで制限がかかる');
});
