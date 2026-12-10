'use strict';

// Botトークンを際限なく発行して保存量を増やせないことと、名前の長さに
// 上限があることの回帰テスト。一覧は200件までしか返らないため、それを
// 超える発行は管理もできないまま残る。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
const BotTokenManager = require('./BotTokenManager');

test('200件に達したら新規発行を拒否する', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ scid: 'bot_limit_user', name: 'BotLimit', auth_provider: 'scratch' });
  for (let i = 0; i < 200; i += 1) {
    await db.createBotToken(user.id, `token-${i}`, 'hash', `bot ${i}`);
  }
  const manager = new BotTokenManager({ dbAdapter: db });
  await assert.rejects(
    manager.createBotToken(user.id, { name: 'one more' }),
    (error) => error.statusCode === 400,
  );
  assert.equal((await manager.getUserBotTokens(user.id)).length, 200);
});

test('名前が長すぎる発行を拒否する', async () => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ scid: 'bot_name_user', name: 'BotName', auth_provider: 'scratch' });
  const manager = new BotTokenManager({ dbAdapter: db });
  await assert.rejects(
    manager.createBotToken(user.id, { name: 'x'.repeat(101) }),
    (error) => error.statusCode === 400,
  );
  const created = await manager.createBotToken(user.id, { name: 'x'.repeat(100) });
  assert.equal(created.name.length, 100);
});
