'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

// D1 プロキシの本人向けバッジ取得が、公開範囲やアイコンの有無で選別せず、
// 参加順（新しい順）に全所属グループのバッジ項目だけを返すことを固定する。
function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
  };
}

test('group-badges-self は選別なしで参加順にバッジ項目を返す', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE groups (id TEXT PRIMARY KEY, name TEXT, description TEXT, icon_data TEXT, visibility TEXT, deleted_at TEXT, created_at TEXT);
    CREATE TABLE group_memberships (group_id TEXT, user_id INTEGER, status TEXT, joined_at TEXT);
  `);
  const insertGroup = sqlite.prepare('INSERT INTO groups (id, name, icon_data, visibility, deleted_at, created_at) VALUES (?, ?, ?, ?, ?, ?)');
  insertGroup.run('g1', '公開', 'icon-1', 'open', null, '2026-01-01T00:00:00.000Z');
  insertGroup.run('g2', '非公開', null, 'private', null, '2026-01-02T00:00:00.000Z');
  insertGroup.run('g3', '削除済み', 'icon-3', 'open', '2026-02-01T00:00:00.000Z', '2026-01-03T00:00:00.000Z');
  insertGroup.run('g4', '招待制', null, 'invite', null, '2026-01-04T00:00:00.000Z');
  const insertMembership = sqlite.prepare('INSERT INTO group_memberships (group_id, user_id, status, joined_at) VALUES (?, ?, ?, ?)');
  insertMembership.run('g1', 7, 'active', '2026-03-01T00:00:00.000Z');
  insertMembership.run('g2', 7, 'active', '2026-03-03T00:00:00.000Z');
  insertMembership.run('g3', 7, 'active', '2026-03-04T00:00:00.000Z');
  insertMembership.run('g4', 7, 'pending', '2026-03-05T00:00:00.000Z');
  insertMembership.run('g4', 8, 'active', '2026-03-06T00:00:00.000Z');

  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const response = await worker.fetch(new Request('https://d1-proxy.test/users/7/group-badges-self', {
    method: 'GET',
    headers: { Authorization: ['Bearer', 'test-token'].join(' ') },
  }), { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' }, {});
  assert.equal(response.status, 200);
  const rows = await response.json();
  assert.deepEqual(rows, [
    { id: 'g2', name: '非公開', icon_data: null, iconData: null, visibility: 'private' },
    { id: 'g1', name: '公開', icon_data: 'icon-1', iconData: 'icon-1', visibility: 'open' },
  ]);
});
