'use strict';

// DMメッセージの通報は、DMのメンバーだけが対象メッセージを報告でき、
// 管理側の一覧・詳細・対応完了まで既存の報告と同じ流れで扱える。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { ModerationReportService } = require('../services/ModerationReportService');
const config = require('../config');
const reportsRouter = require('./reports');

config.rateLimit.enabled = false;

async function setup(t) {
  const db = new InMemoryAdapter();
  const service = new ModerationReportService({ dbAdapter: db });
  const admin = await db.createUser({ name: 'site-admin' });
  const author = await db.createUser({ name: 'message-author' });
  const reporter = await db.createUser({ name: 'reporter' });
  const coReporter = await db.createUser({ name: 'co-reporter' });
  const outsider = await db.createUser({ name: 'outsider' });
  await db.updateUserProfile(admin.id, { admin: true });
  const dm = await db.createGroupDm({
    hostId: author.id,
    member: [author.id, reporter.id, coReporter.id],
    title: 'private room',
  });
  await db.updateGroupDm(dm.id, {
    post: [
      { id: 'm1', userid: author.id, content: 'first message', type: 'user', created_at: '2026-12-25T00:00:00.000Z' },
      { id: 'm2', userid: author.id, content: '', e2e: { ciphertext: 'encrypted-body', iv: 'iv1' }, type: 'user', created_at: '2026-12-25T00:01:00.000Z' },
      { id: 'm3', userid: reporter.id, content: 'my own message', type: 'user', created_at: '2026-12-25T00:02:00.000Z' },
    ],
  });

  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.moderationReportService = service;
  app.use('/reports', reportsRouter);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;
  const sessions = new SessionManager({ dbAdapter: db });
  const headersFor = async (userId) => {
    const session = await sessions.createSession(userId, {});
    return { authorization: `Bearer ${session.token}`, 'content-type': 'application/json' };
  };
  return { db, service, admin, author, reporter, coReporter, outsider, dm, base, headersFor };
}

async function postReport(data, userId, body) {
  return fetch(`${data.base}/reports`, {
    method: 'POST',
    headers: await data.headersFor(userId),
    body: JSON.stringify(body),
  });
}

test('DMのメンバーは対象メッセージを報告でき、暗号文は復号せずスナップショットへ残る', async (t) => {
  const data = await setup(t);
  const res = await postReport(data, data.reporter.id, {
    target_kind: 'dm_message',
    target_id: `${data.dm.id}:m2`,
    description: '不適切なメッセージです',
  });
  assert.equal(res.status, 201, await res.clone().text());
  const body = await res.json();
  assert.equal(body.report.target_kind, 'dm_message');
  assert.equal(body.report.target_id, `${data.dm.id}:m2`);
  assert.equal(body.report.status, 'assigned');
  assert.equal(body.report.reporter_id, data.reporter.id);

  const stored = await data.service.getReportById(body.report.id);
  assert.equal(stored.targetSnapshot.message.id, 'm2');
  assert.equal(stored.targetSnapshot.message.content, '');
  assert.deepEqual(stored.targetSnapshot.message.e2e, { ciphertext: 'encrypted-body', iv: 'iv1' });
  assert.equal(stored.targetSnapshot.dm.id, String(data.dm.id));
  assert.equal(stored.targetSnapshot.dm.members.length, 3);
  assert.deepEqual(stored.targetSnapshot.dm.recentMessages.map((m) => m.id), ['m1', 'm2', 'm3']);
});

test('DMのメンバーでない利用者は通報できず、不在のDM・メッセージと同じ応答になる', async (t) => {
  const data = await setup(t);
  const outsider = await postReport(data, data.outsider.id, {
    target_kind: 'dm_message', target_id: `${data.dm.id}:m1`, description: 'x',
  });
  const missingMessage = await postReport(data, data.reporter.id, {
    target_kind: 'dm_message', target_id: `${data.dm.id}:missing`, description: 'x',
  });
  const missingDm = await postReport(data, data.reporter.id, {
    target_kind: 'dm_message', target_id: '999999:m1', description: 'x',
  });
  assert.equal(outsider.status, 404);
  assert.equal(missingMessage.status, 404);
  assert.equal(missingDm.status, 404);
  const outsiderBody = await outsider.json();
  assert.deepEqual(await missingMessage.json(), outsiderBody);
  assert.deepEqual(await missingDm.json(), outsiderBody);
  assert.equal(data.db.moderationReports.size, 0);
});

test('非メンバーは対応中の報告へ相乗りできない', async (t) => {
  const data = await setup(t);
  const first = await postReport(data, data.reporter.id, {
    target_kind: 'dm_message', target_id: `${data.dm.id}:m1`, description: 'first reason',
  });
  assert.equal(first.status, 201);
  const reportId = (await first.json()).report.id;

  const coReport = await postReport(data, data.coReporter.id, {
    target_kind: 'dm_message', target_id: `${data.dm.id}:m1`, description: 'second reason',
  });
  assert.equal(coReport.status, 201);
  assert.equal((await coReport.json()).report.id, reportId);

  const outsider = await postReport(data, data.outsider.id, {
    target_kind: 'dm_message', target_id: `${data.dm.id}:m1`, description: 'outsider reason',
  });
  assert.equal(outsider.status, 404);

  const duplicate = await postReport(data, data.reporter.id, {
    target_kind: 'dm_message', target_id: `${data.dm.id}:m1`, description: 'duplicate reason',
  });
  assert.equal(duplicate.status, 201);
  assert.equal((await duplicate.json()).report.id, reportId);

  const stored = await data.service.getReportById(reportId);
  assert.deepEqual(stored.targetSnapshot.reports.map((entry) => entry.description), ['first reason', 'second reason']);
});

test('自分のメッセージと不正なtarget_idは通報できない', async (t) => {
  const data = await setup(t);
  const self = await postReport(data, data.reporter.id, {
    target_kind: 'dm_message', target_id: `${data.dm.id}:m3`, description: 'own message',
  });
  assert.equal(self.status, 400);
  assert.match((await self.json()).error, /自分のメッセージは報告できません/);

  for (const targetId of [null, '', `${data.dm.id}`, `${data.dm.id}:`, `:m1`, `${data.dm.id}:m1:extra`, 'a'.repeat(129) + ':m1', `${'a'.repeat(128)}:${'b'.repeat(128)}`]) {
    const res = await postReport(data, data.reporter.id, {
      target_kind: 'dm_message', target_id: targetId, description: 'x',
    });
    assert.equal(res.status, 400, `target_id=${String(targetId)}`);
  }
  const unknown = await postReport(data, data.reporter.id, {
    target_kind: 'unknown', target_id: 1, description: 'x',
  });
  assert.equal(unknown.status, 400);
});

test('DM全体の報告もメンバーだけが作成できる', async (t) => {
  const data = await setup(t);
  const res = await postReport(data, data.reporter.id, {
    target_kind: 'dm', target_id: String(data.dm.id), description: 'DM全体の問題',
  });
  assert.equal(res.status, 201, await res.clone().text());
  const stored = await data.service.getReportById((await res.json()).report.id);
  assert.equal(stored.targetKind, 'dm');
  assert.equal(stored.targetSnapshot.dm.id, String(data.dm.id));
  assert.equal(stored.targetSnapshot.message, undefined);

  const outsider = await postReport(data, data.outsider.id, {
    target_kind: 'dm', target_id: String(data.dm.id), description: 'x',
  });
  assert.equal(outsider.status, 404);
});

test('管理者はdm_message通報を一覧・詳細・対応完了まで扱える', async (t) => {
  const data = await setup(t);
  const created = await postReport(data, data.reporter.id, {
    target_kind: 'dm_message', target_id: `${data.dm.id}:m1`, description: '確認してください',
  });
  const reportId = (await created.json()).report.id;
  const adminHeaders = await data.headersFor(data.admin.id);

  const list = await fetch(`${data.base}/reports?target_kind=dm_message`, { headers: adminHeaders });
  assert.equal(list.status, 200);
  const listed = await list.json();
  assert.deepEqual(listed.reports.map((row) => row.id), [reportId]);

  const detail = await fetch(`${data.base}/reports/${reportId}`, { headers: adminHeaders });
  assert.equal(detail.status, 200);
  const detailBody = await detail.json();
  assert.equal(detailBody.report.target_kind, 'dm_message');
  assert.equal(detailBody.report.target_state, null);
  assert.equal(detailBody.report.target_snapshot.message.id, 'm1');

  const summary = await fetch(`${data.base}/reports/summary`, { headers: adminHeaders });
  assert.equal(summary.status, 200);
  assert.equal((await summary.json()).summary.by_target_kind.dm_message, 1);

  const resolved = await fetch(`${data.base}/reports/${reportId}/resolve`, {
    method: 'POST', headers: adminHeaders, body: JSON.stringify({ notice: '確認しました', targetUserId: data.author.id }),
  });
  assert.equal(resolved.status, 200, await resolved.clone().text());
  const resolvedBody = await resolved.json();
  assert.equal(resolvedBody.report.status, 'resolved');
  assert.equal(resolvedBody.report.targetKind, 'dm_message');
  assert.equal(resolvedBody.report.resolution.notice, '確認しました');

  const nonAdmin = await fetch(`${data.base}/reports/${reportId}`, {
    headers: await data.headersFor(data.reporter.id),
  });
  assert.equal(nonAdmin.status, 403);
});
