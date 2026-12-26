'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

// D1 プロキシの通知一覧が since を WHERE へ入れることを、実物の Worker を
// SQLite スタブで実行して固定する。since が無視されると、古い通知まで返って
// has_more が過大になる。
function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

async function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE notifications (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, type TEXT,
      from_user_id INTEGER, post_id INTEGER, target TEXT, message TEXT,
      read INTEGER DEFAULT 0, clicked INTEGER DEFAULT 0, created_at TEXT,
      actors TEXT, actor_count INTEGER
    );
    CREATE TABLE user_mutes (
      user_id INTEGER NOT NULL, muted_user_id INTEGER NOT NULL
    );
  `);

  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  async function call(method, requestPath, body) {
    const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
      method,
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, {});
    return { status: response.status, body: await response.json() };
  }
  return { sqlite, call };
}

test('通知一覧は since より新しい通知だけを返す', async () => {
  const { sqlite, call } = await setup();
  const insert = sqlite.prepare(`INSERT INTO notifications
    (id, user_id, type, from_user_id, post_id, target, message, created_at)
    VALUES (?, ?, 'like', 2, NULL, NULL, NULL, ?)`);
  for (let i = 1; i <= 5; i++) {
    insert.run(i, 1, `2026-12-01T00:0${i}:00.000Z`);
  }
  insert.run(6, 2, '2026-12-01T00:09:00.000Z');

  const res = await call('GET', '/users/1/notifications?limit=50&since=2026-12-01T00:03:00.000Z');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((n) => n.id), [5, 4]);

  // since なしでは全件返る。
  const all = await call('GET', '/users/1/notifications?limit=50');
  assert.equal(all.status, 200);
  assert.deepEqual(all.body.map((n) => n.id), [5, 4, 3, 2, 1]);

  // since とページングの組み合わせで欠落・重複が出ない。
  const page = await call('GET', '/users/1/notifications?limit=1&offset=1&since=2026-12-01T00:03:00.000Z');
  assert.equal(page.status, 200);
  assert.deepEqual(page.body.map((n) => n.id), [4]);

  // 不正な since は無視される。
  const invalid = await call('GET', '/users/1/notifications?limit=50&since=not-a-date');
  assert.equal(invalid.status, 200);
  assert.deepEqual(invalid.body.map((n) => n.id), [5, 4, 3, 2, 1]);
});

test('D1 Worker は指定された通知だけを宛先で絞って一括既読にする', async t => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec('INSERT INTO notifications (id, user_id) VALUES (1, 10), (2, 20), (3, 10)');
  const route = '/users/10/notifications/read-group';
  assert.equal((await call('POST', route, { notificationIds: [1, '2'] })).status, 400);
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(await call('POST', route, { notificationIds: [1, 2] }), {
      status: 200, body: { success: true },
    });
  }
  assert.deepEqual(sqlite.prepare('SELECT read FROM notifications ORDER BY id').all().map(row => row.read), [1, 0, 0]);
});
