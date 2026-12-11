'use strict';

// 第73ラウンド: 報告の相乗り蓄積と同時作成、MX直接配信の試行先、
// 承認済み認証コードの総量、リアルタイム購読集合の上限。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const dns = require('node:dns').promises;
const { test, before, after } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { ModerationReportService } = require('../services/ModerationReportService');
const { EmbeddedMailServer } = require('../services/mail/EmbeddedMailServer');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');

const STORE_FILE = path.resolve(__dirname, '../data/nyaitter-auth-pending.json');
let savedStore = null;
let storeExisted = false;

before(() => {
  storeExisted = fs.existsSync(STORE_FILE);
  if (storeExisted) savedStore = fs.readFileSync(STORE_FILE, 'utf8');
});

after(() => {
  NyaitterAuthManager.pendingRequests.clear();
  NyaitterAuthManager.pendingCodes.clear();
  try { fs.unlinkSync(STORE_FILE); } catch (_) { /* 無ければ何もしない */ }
  if (storeExisted) {
    fs.mkdirSync(path.dirname(STORE_FILE), { recursive: true });
    fs.writeFileSync(STORE_FILE, savedStore, 'utf8');
  }
});

async function reportSetup() {
  const db = new InMemoryAdapter();
  const service = new ModerationReportService({ dbAdapter: db });
  await db.createUser({ name: 'admin', admin: true });
  const author = await db.createUser({ name: 'author' });
  const post = await db.createPost({ userId: author.id, content: 'target' });
  return { db, service, author, post };
}

test('同じ対象への同時報告は1件にまとまり理由が消えない', async () => {
  const { db, service, post } = await reportSetup();
  const reporters = [];
  for (let i = 0; i < 10; i += 1) reporters.push(await db.createUser({ name: `r${i}` }));
  const results = await Promise.all(reporters.map((reporter) => service.createReport({
    reporterUserId: reporter.id,
    targetKind: 'post',
    targetId: post.id,
    description: `reason-${reporter.id}`,
  })));
  assert.equal(new Set(results.map((report) => report.id)).size, 1);
  const open = await db.getOpenModerationReportByTarget('post', post.id);
  assert.equal(open.targetSnapshot.reports.length, 10);
  assert.deepEqual(
    new Set(open.targetSnapshot.reports.map((entry) => entry.reporter_id)),
    new Set(reporters.map((reporter) => reporter.id)),
  );
});

test('報告の相乗りは上限で止まり、既存の超過分は切り詰められる', async () => {
  const { db, service, post } = await reportSetup();
  const first = await db.createUser({ name: 'first' });
  const report = await service.createReport({
    reporterUserId: first.id, targetKind: 'post', targetId: post.id, description: 'first',
  });
  const seeded = Array.from({ length: 150 }, (_, i) => ({
    reporter_id: 10000 + i,
    description: 'x'.repeat(2000),
    created_at: new Date().toISOString(),
  }));
  await db.updateModerationReportSnapshot(report.id, {
    ...(report.targetSnapshot || {}),
    reports: seeded,
  });
  const late = await db.createUser({ name: 'late' });
  const result = await service.createReport({
    reporterUserId: late.id, targetKind: 'post', targetId: post.id, description: 'late reason',
  });
  assert.equal(result.id, report.id);
  const open = await db.getOpenModerationReportByTarget('post', post.id);
  assert.equal(open.targetSnapshot.reports.length, 100);
  assert.equal(open.targetSnapshot.reports.some((entry) => entry.reporter_id === late.id), false);
});

test('MX直接配信の試行先は重複を除いて上限までに収まる', async () => {
  const originalResolveMx = dns.resolveMx;
  const originalWarn = console.warn;
  let attempts = 0;
  console.warn = () => { attempts += 1; };
  try {
    dns.resolveMx = async () => Array.from({ length: 50 }, (_, i) => ({
      exchange: `127.0.0.${i + 1}`,
      priority: i,
    }));
    const server = new EmbeddedMailServer({});
    await assert.rejects(
      () => server.deliverDirect({ to: 'a@example.com', from: 'b@example.com', subject: 's', text: 't' }),
    );
    assert.equal(attempts, 5);

    attempts = 0;
    dns.resolveMx = async () => Array.from({ length: 50 }, (_, i) => ({
      exchange: '127.0.0.1',
      priority: i,
    }));
    await assert.rejects(
      () => server.deliverDirect({ to: 'a@example.com', from: 'b@example.com', subject: 's', text: 't' }),
    );
    assert.equal(attempts, 1);
  } finally {
    dns.resolveMx = originalResolveMx;
    console.warn = originalWarn;
  }
});

test('承認済み認証コードが上限に達したら新規承認だけを断り、リクエストは残る', async () => {
  NyaitterAuthManager.pendingRequests.clear();
  NyaitterAuthManager.pendingCodes.clear();
  try { fs.unlinkSync(STORE_FILE); } catch (_) { /* 無ければ何もしない */ }
  const capture = [];
  const db = {
    async getUserById(id) { return { id, name: 'tester', handle_id: 'tester', settings: {} }; },
    async createAuthorizedApp(...args) { capture.push(args); },
    async getAuthorizedAppByUserAndAppToken() { return null; },
    async getUserAuthorizedApps() { return []; },
  };
  const manager = new NyaitterAuthManager({ dbAdapter: db });
  const created = await manager.createAuthorizationRequest({
    app_id: 'app-1',
    api_token: 'token-1',
    name: 'テストアプリ',
    redirect_uri: 'https://example.com/callback',
    scopes: ['profile:read'],
  }, null);
  for (let i = 0; i < 2000; i += 1) {
    NyaitterAuthManager.pendingCodes.set(`code_fill_${i}`, {
      code: `code_fill_${i}`,
      expiresAt: Date.now() + 60_000,
    });
  }
  await assert.rejects(
    () => manager.approveAuthorization(created.request_id, 42, ['profile:read'], db),
    (err) => err.status === 429,
  );
  assert.equal(capture.length, 0);
  assert.equal(NyaitterAuthManager.pendingRequests.has(created.request_id), true);

  NyaitterAuthManager.pendingCodes.delete('code_fill_0');
  const approved = await manager.approveAuthorization(created.request_id, 42, ['profile:read'], db);
  assert.equal(approved.success, true);
  assert.equal(capture.length, 1);
});

test('リアルタイム購読集合は接続・ユーザー単位で上限に収まる', () => {
  const manager = new ConnectionManager();
  const socket = { readyState: 1, bufferedAmount: 0, send() {}, terminate() {} };
  manager.register(7, socket);
  for (let i = 0; i < 600; i += 1) {
    manager.subscribeTimeline(7, socket, `group:123e4567-e89b-42d3-a456-${String(i).padStart(12, '0')}`);
    manager.subscribeToSpace(7, `123e4567-e89b-42d3-a456-${String(i).padStart(12, '0')}`);
  }
  assert.equal(manager.socketsByTimelineStream.size, 500);
  assert.equal(manager.spaceSubscriptionsByUser.get(7).size, 500);
  // 上限到達後も既存の購読はそのまま使える。
  manager.subscribeTimeline(7, socket, 'group:123e4567-e89b-42d3-a456-000000000000');
  assert.equal(manager.socketsByTimelineStream.get('group:123e4567-e89b-42d3-a456-000000000000').has(socket), true);
});
