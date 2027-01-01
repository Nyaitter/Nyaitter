'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const DatabaseAdapter = require('../adapters/database/DatabaseAdapter');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { extractMentionedUserIds, isMentionedInText, normalizeMentions } = require('./mentionText');

async function makeDb() {
  const db = new InMemoryAdapter();
  const alice = await db.createUser({ name: 'Alice' });
  const bob = await db.createUser({ name: 'Bob' });
  await db.updateUserProfile(alice.id, { handle_id: 'alice' });
  await db.updateUserProfile(bob.id, { handle_id: 'bob_1' });
  return { db, alice, bob };
}

test('返信制限の数値メンションを一括で調べても単件の判定と一致する', () => {
  const content = 'mail@1! @2a @03 #004 #5, @6_ @7日 https://example.com/@8 @-1 @-9 #10/ @9007199254740992';
  const candidates = [-9, -1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 9007199254740992];
  const ids = extractMentionedUserIds(content);
  assert.deepEqual([...ids].sort((a, b) => a - b), [-1, 1, 4, 7, 8, 10]);
  for (const id of candidates) {
    assert.equal(ids.has(id), isMentionedInText(content, id), String(id));
  }
});

test('ハンドルのみのメンションを番号付きへ書き直す', async () => {
  const { db, alice, bob } = await makeDb();
  assert.equal(await normalizeMentions(`こんにちは @alice さん`, db), `こんにちは @${alice.id} さん`);
  assert.equal(await normalizeMentions(`@bob_1 と @alice`, db), `@${bob.id} と @${alice.id}`);
});

test('番号のみのメンションを番号付きへ書き直す', async () => {
  const { db, alice } = await makeDb();
  assert.equal(await normalizeMentions(`見て #${alice.id}`, db), `見て @${alice.id}`);
  assert.equal(await normalizeMentions(`#${alice.id} さんへ`, db), `@${alice.id} さんへ`);
});

test('表示形式のメンションは番号付きへまとめる', async () => {
  const { db, alice } = await makeDb();
  assert.equal(await normalizeMentions(`@alice#${alice.id} さん`, db), `@${alice.id} さん`);
});

test('存在しない宛先はそのまま残す', async () => {
  const { db, alice } = await makeDb();
  assert.equal(await normalizeMentions('@nobody さん', db), '@nobody さん');
  assert.equal(await normalizeMentions('#999999 さん', db), '#999999 さん');
  assert.equal(await normalizeMentions(`@nobody#${alice.id} さん`, db), `@${alice.id} さん`);
  assert.equal(await normalizeMentions(`@alice#999999 さん`, db), `@${alice.id} さん`);
});

test('ハンドルと番号が別のユーザーを指す組み合わせはそのまま残す', async () => {
  const { db, alice, bob } = await makeDb();
  assert.equal(await normalizeMentions(`@alice#${bob.id} さん`, db), `@alice#${bob.id} さん`);
});

test('番号付きのメンションはそのままにする', async () => {
  const { db, alice } = await makeDb();
  assert.equal(await normalizeMentions(`@${alice.id} さん`, db), `@${alice.id} さん`);
});

test('コードと URL とメールアドレスの中身は触らない', async () => {
  const { db, alice } = await makeDb();
  assert.equal(
    await normalizeMentions(`\`\`\`\n@alice #${alice.id}\n\`\`\`\n@alice`, db),
    `\`\`\`\n@alice #${alice.id}\n\`\`\`\n@${alice.id}`,
  );
  assert.equal(await normalizeMentions(`\`@alice\` と @alice`, db), `\`@alice\` と @${alice.id}`);
  assert.equal(
    await normalizeMentions(`https://example.com/@alice#${alice.id} と @alice`, db),
    `https://example.com/@alice#${alice.id} と @${alice.id}`,
  );
  assert.equal(await normalizeMentions(`mail@example.com と @alice`, db), `mail@example.com と @${alice.id}`);
  assert.equal(await normalizeMentions(`\\@alice と @alice`, db), `\\@alice と @${alice.id}`);
});

test('普通のハッシュタグは触らない', async () => {
  const { db, alice } = await makeDb();
  assert.equal(await normalizeMentions(`#日常 と @alice`, db), `#日常 と @${alice.id}`);
  assert.equal(await normalizeMentions(`#${alice.id}abc と @alice`, db), `#${alice.id}abc と @${alice.id}`);
});

test('解決できないときは本文をそのまま返す', async () => {
  const { db, alice } = await makeDb();
  const failingDb = { getUsersByHandleIds: async () => { throw new Error('down'); }, getUsersByIds: async () => { throw new Error('down'); } };
  assert.equal(await normalizeMentions(`@alice #${alice.id}`, failingDb), `@alice #${alice.id}`);
  assert.equal(await normalizeMentions('@alice', null), '@alice');
  assert.equal(await normalizeMentions('', db), '');
});

test('一括取得が無いときは単件取得へ後退する', async () => {
  const { db, alice } = await makeDb();
  const singleOnlyDb = {
    getUserByHandleId: (handle) => db.getUserByHandleId(handle),
    getUserById: (id) => db.getUserById(id),
  };
  assert.equal(await normalizeMentions(`@alice #${alice.id}`, singleOnlyDb), `@${alice.id} @${alice.id}`);
});

test('単件取得で失敗した宛先だけ残し、他のメンションは解決する', async () => {
  const handles = [];
  const numbers = [];
  const db = {
    async getUsersByHandleIds() { throw new Error('unavailable'); },
    async getUsersByIds() { throw new Error('unavailable'); },
    async getUserByHandleId(handle) {
      handles.push(handle);
      if (handle === 'offline') throw new Error('unavailable');
      return { handle_id: handle, id: 3 };
    },
    async getUserById(id) {
      numbers.push(id);
      if (id === 5) throw new Error('unavailable');
      return { id };
    },
  };
  assert.equal(await normalizeMentions('@alice @offline #5 #4 @alice #4', db), '@3 @offline #5 @4 @3 @4');
  assert.deepEqual(handles, ['alice', 'offline']);
  assert.deepEqual(numbers, [5, 4]);
});

test('ハンドルの単件取得は重複を除き、同時に8件まで完了順に集める', async () => {
  const db = new DatabaseAdapter();
  const handles = Array.from({ length: 10 }, (_, index) => `user${index}`);
  const pending = Promise.withResolvers();
  const started = [];
  db.getUserByHandleId = async (handle) => {
    started.push(handle);
    if (handle === handles[0]) await pending.promise;
    if (handle === handles[1]) throw new Error('unavailable');
    return { handle_id: handle };
  };
  const lookup = db.getUsersByHandleIds([...handles, handles[0]]);
  assert.deepEqual(started, handles.slice(0, 8));
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(started, handles);
  pending.resolve();

  assert.deepEqual((await lookup).map((user) => user.handle_id), [...handles.slice(2), handles[0]]);
});

test('長文中の複数の宛先を解決してもコードやリンク、未解決の宛先は保持する', async () => {
  const { db, alice, bob } = await makeDb();
  const untouched = ['https://example.invalid/@alice', '\\@alice', '`@alice`', '\n```\n@alice\n```\n', '@missing', '@@alice', '@#42', '##42'].join(' ');
  const prefix = '🌸'.repeat(1000);
  const text = prefix + ' @alice ' + untouched + ' #' + bob.id + ' @alice#' + bob.id;
  assert.equal(await normalizeMentions(text, db), prefix + ' @' + alice.id + ' ' + untouched + ' @' + bob.id + ' @alice#' + bob.id);
});
