'use strict';

// Pocket はユーザーごとに保持され、一覧は Pocket の中だけから
// サーバー側で絞り込んで返ることの検証。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const hub = require('./HubService');

function emojiSet(id, name, ownerId = 99) {
  return {
    id,
    name,
    summary: '',
    ownerId,
    ownerName: 'owner',
    creditSuffix: '',
    createdAt: 1000,
    likedBy: [],
    emojis: [{ id: 'smile', name: 'smile', key: 'k', format: 'svg' }],
  };
}

test('Pocket の追加・取得・削除はユーザーごとに分かれる', async () => {
  const db = new InMemoryAdapter();
  assert.deepEqual(await hub.getPocketSetIds(db, 1), []);
  assert.deepEqual(await hub.addPocketSets(db, 1, ['gohan', 'nekos', 'gohan']), ['gohan', 'nekos']);
  assert.deepEqual(await hub.addPocketSets(db, 2, ['sakura']), ['sakura']);
  assert.deepEqual(await hub.getPocketSetIds(db, 1), ['gohan', 'nekos']);
  assert.deepEqual(await hub.removePocketSet(db, 1, 'gohan'), ['nekos']);
  assert.deepEqual(await hub.getPocketSetIds(db, 2), ['sakura']);
});

test('Pocket へは不正なセットIDを入れられない', async () => {
  const db = new InMemoryAdapter();
  assert.deepEqual(await hub.addPocketSets(db, 1, ['ok_set', 'bad id!', '', 42, null]), ['ok_set']);
  const tooMany = Array.from({ length: hub.MAX_POCKET_ADD_IDS + 1 }, (_, i) => `set${i}`);
  assert.equal(await hub.addPocketSets(db, 1, tooMany), null);
  assert.deepEqual(await hub.getPocketSetIds(db, 1), ['ok_set']);
});

test('Pocket の一覧は Pocket の中だけを検索語で絞り込む', async () => {
  const db = new InMemoryAdapter();
  await db.createHubEmojiSet(emojiSet('gohan', 'ごはん'));
  await db.createHubEmojiSet(emojiSet('nekos', 'ねこたち'));
  await db.createHubEmojiSet(emojiSet('sakura', 'さくら'));
  await hub.addPocketSets(db, 1, ['gohan', 'nekos']);
  const all = await hub.listPocketEmojiSets(db, 1, { sort: 'latest', limit: 100, offset: 0 });
  assert.deepEqual(all.items.map((set) => set.id).sort(), ['gohan', 'nekos']);
  const filtered = await hub.listPocketEmojiSets(db, 1, { sort: 'latest', query: 'ねこ', limit: 100, offset: 0 });
  assert.deepEqual(filtered.items.map((set) => set.id), ['nekos']);
  const other = await hub.listPocketEmojiSets(db, 2, { sort: 'latest', limit: 100, offset: 0 });
  assert.deepEqual(other.items, []);
});

test('Pocket の総量にも上限があり、繰り返し追加しても超えない', async () => {
  const db = new InMemoryAdapter();
  const first = Array.from({ length: hub.MAX_POCKET_SETS }, (_, i) => `set${i}`);
  assert.equal((await hub.addPocketSets(db, 1, first)).length, hub.MAX_POCKET_SETS);
  assert.equal(await hub.addPocketSets(db, 1, ['one-more']), null);
  assert.equal((await hub.getPocketSetIds(db, 1)).length, hub.MAX_POCKET_SETS);
  // 上限到達後も既に入っているセットの再追加は通る。
  assert.equal((await hub.addPocketSets(db, 1, ['set0'])).length, hub.MAX_POCKET_SETS);
  // 削除すれば空き分だけ追加できる。
  await hub.removePocketSet(db, 1, 'set0');
  assert.equal((await hub.addPocketSets(db, 1, ['one-more'])).length, hub.MAX_POCKET_SETS);
});
