'use strict';

const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');

// D1 プロキシの保持掃除が、Postgres 実装と同じ対象・同じ条件で
// 削除することを、実物の Worker を SQLite スタブで実行して固定する。
function d1Binding(sqlite, onRun = () => {}) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          onRun(sql, Number(info.changes));
          return { meta: { changes: info.changes } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      sqlite.exec('BEGIN');
      try {
        for (const statement of statements) await statement.run();
        sqlite.exec('COMMIT');
      } catch (error) {
        sqlite.exec('ROLLBACK');
        throw error;
      }
    },
  };
}

const DAY = 24 * 60 * 60 * 1000;

test('D1 の保持掃除は全対象を Postgres と同じ条件で削除する', async () => {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE mod_logs (id TEXT PRIMARY KEY, action TEXT, result TEXT, created_at TEXT);
    CREATE TABLE notifications (id INTEGER PRIMARY KEY, created_at TEXT);
    CREATE TABLE sessions (token TEXT PRIMARY KEY, user_id INTEGER, expires_at TEXT);
    CREATE TABLE users (id INTEGER PRIMARY KEY);
    CREATE TABLE dm_e2e_session_state (user_id INTEGER, session_hash TEXT, PRIMARY KEY (user_id, session_hash));
    CREATE TABLE login_approvals (id INTEGER PRIMARY KEY, expires_at TEXT);
    CREATE TABLE device_login_requests (id INTEGER PRIMARY KEY, expires_at TEXT);
    CREATE TABLE translations (id INTEGER PRIMARY KEY, created_at INTEGER);
    CREATE TABLE translation_terms (translation_id INTEGER NOT NULL REFERENCES translations(id) ON DELETE CASCADE, term TEXT NOT NULL, PRIMARY KEY (translation_id, term));
    CREATE TABLE post_events (id TEXT PRIMARY KEY, status TEXT, processed_at TEXT, created_at TEXT);
    CREATE TABLE account_recovery_requests (id INTEGER PRIMARY KEY, status TEXT, consumed_at TEXT, decided_at TEXT, started_at TEXT);
    CREATE TABLE logs (id INTEGER PRIMARY KEY, log_time TEXT);
    CREATE TABLE group_dm_send_requests (dm_id TEXT, sender_id INTEGER, request_id TEXT, created_at TEXT, PRIMARY KEY (dm_id, sender_id, request_id));
    CREATE TABLE group_invites (id TEXT PRIMARY KEY, status TEXT, responded_at TEXT, created_at TEXT);
    CREATE TABLE group_join_requests (id TEXT PRIMARY KEY, status TEXT, reviewed_at TEXT, created_at TEXT);
    CREATE TABLE community_notes (id INTEGER PRIMARY KEY);
    CREATE TABLE reputation_notice_claims (notice_key TEXT PRIMARY KEY, created_at TEXT);
  `);
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  // 期限切れ（消える）と新しい（残る）を1件ずつ入れる。
  sqlite.prepare('INSERT INTO translations (id, created_at) VALUES (?, ?)').run(1, now - 200 * DAY);
  sqlite.prepare('INSERT INTO translations (id, created_at) VALUES (?, ?)').run(2, now);
  const insertTerm = sqlite.prepare('INSERT INTO translation_terms (translation_id, term) VALUES (?, ?)');
  for (let i = 0; i < 5; i += 1) insertTerm.run(1, String(i));
  insertTerm.run(2, 'live');
  sqlite.prepare('INSERT INTO post_events (id, status, processed_at, created_at) VALUES (?, ?, ?, ?)').run('e1', 'completed', iso(now - 40 * DAY), iso(now - 40 * DAY));
  sqlite.prepare('INSERT INTO post_events (id, status, processed_at, created_at) VALUES (?, ?, ?, ?)').run('e2', 'completed', iso(now), iso(now));
  sqlite.prepare('INSERT INTO post_events (id, status, processed_at, created_at) VALUES (?, ?, ?, ?)').run('e3', 'failed', iso(now), iso(now - 100 * DAY));
  sqlite.prepare('INSERT INTO post_events (id, status, processed_at, created_at) VALUES (?, ?, ?, ?)').run('e4', 'pending', iso(now), iso(now - 100 * DAY));
  sqlite.prepare('INSERT INTO account_recovery_requests (id, status, consumed_at, decided_at, started_at) VALUES (?, ?, ?, ?, ?)').run(1, 'consumed', iso(now - 200 * DAY), null, iso(now - 210 * DAY));
  sqlite.prepare('INSERT INTO account_recovery_requests (id, status, consumed_at, decided_at, started_at) VALUES (?, ?, ?, ?, ?)').run(2, 'pending', null, null, iso(now - 200 * DAY));
  sqlite.prepare('INSERT INTO logs (id, log_time) VALUES (?, ?)').run(1, iso(now - 100 * DAY));
  sqlite.prepare('INSERT INTO logs (id, log_time) VALUES (?, ?)').run(2, iso(now));
  // device_login_requests は「期限＋30日」が締め切り。期限から10日の行は残り、40日の行は消える。
  sqlite.prepare('INSERT INTO device_login_requests (id, expires_at) VALUES (?, ?)').run(1, iso(now - 10 * DAY));
  sqlite.prepare('INSERT INTO device_login_requests (id, expires_at) VALUES (?, ?)').run(2, iso(now - 40 * DAY));
  // グループDM送信の冪等記録は作成から30日が締め切り。31日の行は消え、29日の行は残る。
  sqlite.prepare('INSERT INTO group_dm_send_requests (dm_id, sender_id, request_id, created_at) VALUES (?, ?, ?, ?)').run('dm1', 1, 'r1', iso(now - 31 * DAY));
  sqlite.prepare('INSERT INTO group_dm_send_requests (dm_id, sender_id, request_id, created_at) VALUES (?, ?, ?, ?)').run('dm1', 1, 'r2', iso(now - 29 * DAY));

  // 応答済みグループ履歴は180日が締め切り。保留中は古くても残る。
  sqlite.prepare('INSERT INTO group_invites (id, status, responded_at, created_at) VALUES (?, ?, ?, ?)').run('i1', 'declined', iso(now - 200 * DAY), iso(now - 200 * DAY));
  sqlite.prepare('INSERT INTO group_invites (id, status, responded_at, created_at) VALUES (?, ?, ?, ?)').run('i2', 'pending', null, iso(now - 200 * DAY));
  sqlite.prepare('INSERT INTO group_invites (id, status, responded_at, created_at) VALUES (?, ?, ?, ?)').run('i3', 'declined', iso(now), iso(now));
  sqlite.prepare('INSERT INTO group_join_requests (id, status, reviewed_at, created_at) VALUES (?, ?, ?, ?)').run('j1', 'approved', iso(now - 200 * DAY), iso(now - 200 * DAY));
  sqlite.prepare('INSERT INTO group_join_requests (id, status, reviewed_at, created_at) VALUES (?, ?, ?, ?)').run('j2', 'pending', null, iso(now - 200 * DAY));
  // 却下通知の記録は、対象ノートが消えた分だけ消える。
  sqlite.prepare('INSERT INTO community_notes (id) VALUES (?)').run(10);
  sqlite.prepare('INSERT INTO reputation_notice_claims (notice_key, created_at) VALUES (?, ?)').run('note-rejected:10', iso(now - 200 * DAY));
  sqlite.prepare('INSERT INTO reputation_notice_claims (notice_key, created_at) VALUES (?, ?)').run('note-rejected:999', iso(now - 200 * DAY));

  // キーコード証明は生きているセッションと利用者全体とBotの行だけ残る。
  sqlite.prepare('INSERT INTO users (id) VALUES (?)').run(1);
  sqlite.prepare('INSERT INTO sessions (token, user_id, expires_at) VALUES (?, ?, ?)').run('live', 1, iso(now + DAY));
  sqlite.prepare('INSERT INTO dm_e2e_session_state (user_id, session_hash) VALUES (?, ?)').run(1, 'live');
  sqlite.prepare('INSERT INTO dm_e2e_session_state (user_id, session_hash) VALUES (?, ?)').run(1, 'dead');
  sqlite.prepare('INSERT INTO dm_e2e_session_state (user_id, session_hash) VALUES (?, ?)').run(1, '');
  sqlite.prepare('INSERT INTO dm_e2e_session_state (user_id, session_hash) VALUES (?, ?)').run(999, '');
  sqlite.prepare('INSERT INTO dm_e2e_session_state (user_id, session_hash) VALUES (?, ?)').run(1, 'bot:0123456789abcdef');

  const workerUrl = pathToFileURL(path.join(__dirname, '../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const request = new Request('https://d1-proxy.test/maintenance/retention-sweep', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-token' },
    body: JSON.stringify({
      modLogRetryBefore: iso(now),
      modLogSuccessBefore: iso(now),
      notificationsBefore: iso(now),
      translationTermsBefore: iso(now - 30 * DAY),
      translationsBefore: iso(now - 180 * DAY),
      postEventsCompletedBefore: iso(now - 30 * DAY),
      postEventsFailedBefore: iso(now - 90 * DAY),
      deviceLoginBefore: iso(now - 30 * DAY),
      accountRecoveryBefore: iso(now - 180 * DAY),
      logsBefore: iso(now - 90 * DAY),
      groupDmSendRequestsBefore: iso(now - 30 * DAY),
      groupHistoryBefore: iso(now - 180 * DAY),
      expiredBefore: iso(now),
      batchSize: 2,
    }),
  });
  const termBatches = [];
  const binding = d1Binding(sqlite, (sql, count) => {
    if (/^\s*DELETE FROM translation_terms\b/i.test(sql)) termBatches.push(count);
  });
  const response = await worker.fetch(request, { DB: binding, AUTH_TOKEN: 'test-token' }, {});
  assert.equal(response.status, 200);
  const counts = await response.json();
  assert.equal(counts.translations, 1);
  assert.equal(counts.translationTerms, 5);
  assert.deepEqual(termBatches, [2, 2, 1]);
  assert.equal(counts.postEventsCompleted, 1);
  assert.equal(counts.postEventsFailed, 1);
  assert.equal(counts.accountRecoveryRequests, 1);
  assert.equal(counts.logs, 1);
  assert.equal(counts.deviceLoginRequests, 1);
  assert.equal(counts.groupDmSendRequests, 1);
  assert.equal(counts.dmE2eSessionStates, 2);
  assert.equal(counts.groupInvites, 1);
  assert.equal(counts.groupJoinRequests, 1);
  assert.equal(counts.reputationNoticeClaims, 1);

  const remaining = (table) => sqlite.prepare(`SELECT COUNT(*) AS c FROM ${table}`).get().c;
  assert.equal(remaining('translations'), 1);
  assert.equal(remaining('translation_terms'), 1);
  assert.equal(remaining('post_events'), 2);
  assert.equal(remaining('account_recovery_requests'), 1);
  assert.equal(remaining('logs'), 1);
  assert.equal(remaining('device_login_requests'), 1);
  assert.equal(remaining('group_dm_send_requests'), 1);
  assert.equal(remaining('dm_e2e_session_state'), 3);
  assert.equal(remaining('group_invites'), 2);
  assert.equal(remaining('group_join_requests'), 1);
  assert.equal(remaining('reputation_notice_claims'), 1);
});
