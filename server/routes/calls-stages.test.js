'use strict';

// ステージ一覧の has_more が、総数がちょうどページ上限と一致するときに
// 偽陽性にならないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const callsRouter = require('./calls');

const BASE_TIME = Date.UTC(2026, 0, 1, 0, 0, 0);

async function setup(stageCount) {
  const db = new InMemoryAdapter();
  const owner = await db.createUser({ name: 'owner' });
  for (let i = 0; i < stageCount; i += 1) {
    await db.createSpace({
      ownerId: owner.id,
      name: `stage${i}`,
      visibility: 'public',
      stage_settings: JSON.stringify({ version: 1, status: 'live', speaker_ids: [], allow_guest_join: false }),
      createdAt: new Date(BASE_TIME + i * 1000),
    });
  }
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/calls', callsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return server;
}

async function getStages(server, offset) {
  const res = await fetch(`http://127.0.0.1:${server.address().port}/calls/stages?offset=${offset}`);
  const body = await res.json();
  assert.equal(res.status, 200, JSON.stringify(body));
  return body;
}

test('stages は総数がちょうど100件なら has_more が false になる', async (t) => {
  const server = await setup(100);
  t.after(() => server.close());
  const page = await getStages(server, 0);
  assert.equal(page.stages.length, 100);
  assert.equal(page.has_more, false);
});

test('stages は101件あると has_more が true で次ページに1件届く', async (t) => {
  const server = await setup(101);
  t.after(() => server.close());
  const page1 = await getStages(server, 0);
  assert.equal(page1.stages.length, 100);
  assert.equal(page1.has_more, true);
  const page2 = await getStages(server, 100);
  assert.equal(page2.stages.length, 1);
  assert.equal(page2.has_more, false);
});

test('stages は100件未満なら has_more が false になる', async (t) => {
  const server = await setup(50);
  t.after(() => server.close());
  const page = await getStages(server, 0);
  assert.equal(page.stages.length, 50);
  assert.equal(page.has_more, false);
});
