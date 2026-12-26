'use strict';

// ノート削除で作成クレームが一緒に消えることの回帰テスト。
// 削除口は replaceReputationEvents の status='deleted' 分岐で、
// 3経路（Postgres／D1・SQLite／InMemory）とも同じ単位
// (postId, userId) だけを消す。InMemory の振る舞いは
// CommunityNoteService.test.js で確認する。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { sqliteReputationStatements } = require('./reputation');

test('Postgres: ノート削除で作成クレームだけが消え、ノート行の削除より先に発行される', async () => {
  const adapter = new PostgresAdapter({});
  const calls = [];
  const client = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      if (String(sql).includes('SELECT rating_version FROM community_notes')) {
        return { rows: [{ rating_version: 0 }] };
      }
      return { rows: [], rowCount: 0 };
    },
    release() {},
  };
  adapter.pool = { async connect() { return client; } };

  const applied = await adapter.replaceReputationEvents('note:7', [], {
    noteId: 7, version: 0, status: 'deleted', stage: 1, penalty: 0,
  });
  assert.equal(applied, true);

  const claimDelete = calls.findIndex((c) => c.sql.includes('DELETE FROM note_creation_claims'));
  const noteDelete = calls.findIndex((c) => c.sql.includes('DELETE FROM community_notes'));
  assert.ok(claimDelete >= 0, '作成クレームの削除が発行される');
  assert.ok(noteDelete > claimDelete, 'クレーム削除はノート行の削除より先');
  assert.deepEqual(calls[claimDelete].params, [7]);
  assert.match(calls[claimDelete].sql, /USING community_notes/);
});

function sqliteBinding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        run() { return sqlite.prepare(sql).run(...args); },
        all() { return { results: sqlite.prepare(sql).all(...args) }; },
        first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
  };
}

function sqliteNoteDb() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE reputation_events(scope TEXT, event_key TEXT, user_id INTEGER, dimension TEXT, amount REAL, successes INTEGER, day TEXT, cap INTEGER, metadata TEXT);
    CREATE TABLE reviewer_outcome_candidates(note_id INTEGER, user_id INTEGER, author_id INTEGER, day TEXT, rated_at TEXT, amount REAL, successes INTEGER, cap INTEGER, metadata TEXT);
    CREATE TABLE community_notes(id INTEGER PRIMARY KEY, post_id INTEGER, user_id INTEGER, status TEXT, stage INTEGER, rating_version INTEGER, published_at TEXT, updated_at TEXT);
    CREATE TABLE posts(id INTEGER PRIMARY KEY, recommendation_penalty REAL);
    CREATE TABLE note_creation_claims(post_id INTEGER, user_id INTEGER, created_at TEXT, PRIMARY KEY(post_id, user_id));
    INSERT INTO posts VALUES(10, 0);
    INSERT INTO community_notes VALUES(7, 10, 100, 'limited', 1, 0, NULL, '2026-01-01T00:00:00.000Z');
    INSERT INTO note_creation_claims VALUES(10, 100, '2026-01-01T00:00:00.000Z');
    INSERT INTO note_creation_claims VALUES(10, 200, '2026-01-01T00:00:00.000Z');
  `);
  return sqlite;
}

test('D1/SQLite: ノート削除の statements で作成クレームとノート行が消え、他人のクレームは残る', () => {
  const sqlite = sqliteNoteDb();
  const statements = sqliteReputationStatements(sqliteBinding(sqlite), 'note:7', [], {
    noteId: 7, version: 0, status: 'deleted', stage: 1, penalty: 0,
  });
  // Worker は db.batch で順に実行し、最後の文の changes を成否に使う。
  const results = statements.map((statement) => statement.run());
  assert.equal(sqlite.prepare('SELECT COUNT(*) c FROM community_notes WHERE id=7').get().c, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) c FROM note_creation_claims WHERE post_id=10 AND user_id=100').get().c, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) c FROM note_creation_claims WHERE post_id=10 AND user_id=200').get().c, 1);
  assert.equal(results[results.length - 1].changes, 1, '最後の文はノート行の削除のまま');
});

test('D1移行: ノート行のない作成クレームだけが掃除される', () => {
  const sqlite = sqliteNoteDb();
  sqlite.prepare("INSERT INTO community_notes VALUES(8, 10, 200, 'limited', 1, 0, NULL, '2026-01-01T00:00:00.000Z')").run();
  sqlite.prepare('DELETE FROM community_notes WHERE id=7').run();
  const migration = fs.readFileSync(
    path.join(__dirname, '../../../workers/d1-proxy/migrations/0058_note_creation_claims_orphan_cleanup.sql'),
    'utf8',
  );
  sqlite.exec(migration);
  sqlite.exec(migration);
  assert.equal(sqlite.prepare('SELECT COUNT(*) c FROM note_creation_claims WHERE post_id=10 AND user_id=100').get().c, 0);
  assert.equal(sqlite.prepare('SELECT COUNT(*) c FROM note_creation_claims WHERE post_id=10 AND user_id=200').get().c, 1);
});
