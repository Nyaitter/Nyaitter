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
config.dm.e2eEnabled = false;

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
      { id: 'm2', userid: author.id, content: '', e2e: { v: 2, kv: 1, data: 'encrypted-body', iv: 'iv1' }, type: 'user', created_at: '2026-12-25T00:01:00.000Z' },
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

async function preview(data, userId, targetId) {
  return fetch(`${data.base}/reports/dm-message-context?target_id=${encodeURIComponent(targetId)}`, {
    headers: await data.headersFor(userId),
  });
}
function evidence(payload, plaintext = {}) {
  return { confirmed: true, messages: payload.messages.map(row => ({
    id: row.id, version: row.version, plaintext: Object.hasOwn(plaintext, row.id) ? plaintext[row.id] : null,
  })) };
}
async function postReport(data, userId, body) {
  if (body.target_kind === 'dm_message' && !Object.hasOwn(body, 'dm_message_evidence')) {
    const result = await preview(data, userId, body.target_id);
    if (result.ok) body = { ...body, dm_message_evidence: evidence(await result.json(), { m2: 'decoded target' }) };
  }
  return fetch(`${data.base}/reports`, {
    method: 'POST',
    headers: await data.headersFor(userId),
    body: JSON.stringify(body),
  });
}

test('DMのメンバーは対象と直前の本文を報告でき、暗号文・鍵素材をスナップショットへ残さない', async (t) => {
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
  assert.equal(stored.targetSnapshot.message.content, null);
  assert.equal(stored.targetSnapshot.message.e2e, undefined);
  assert.deepEqual(stored.targetSnapshot.dmEvidence[0].messages.map(m => [m.id, m.content, m.source]), [
    ['m1','first message','server'], ['m2','decoded target','reporter'],
  ]);
  assert.equal(stored.targetSnapshot.dm.id, String(data.dm.id));
  assert.equal(stored.targetSnapshot.dm.members.length, 3);
  assert.equal(stored.targetSnapshot.dm.recentMessages, undefined);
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


test('mandatory context is anchored to target, exact 11 rows and no later messages; ciphertext is not evidence plaintext', async t => {
  const data = await setup(t);
  const messages = Array.from({length: 25}, (_, i) => ({ id: 'p'+i, userid: data.author.id, type: 'user', content: 'msg'+i }));
  messages[13] = { ...messages[13], content:'', e2e:{ v:2, kv:1, iv:'iv', data:'cipher-target' }, attachments:[{ key:'secret-key' }] };
  messages[7] = { ...messages[7], content:'', e2e:{ v:2, kv:0, iv:'iv2', data:'old-cipher' } };
  await data.db.updateGroupDm(data.dm.id, {post: messages});
  const target_id = `${data.dm.id}:p13`;
  const p = await preview(data, data.reporter.id, target_id);
  assert.equal(p.status, 200);
  assert.match(p.headers.get('cache-control'), /no-store/);
  const payload = await p.json();
  assert.deepEqual(payload.messages.map(m=>m.id), messages.slice(3,14).map(m=>m.id));
  assert.equal(payload.messages.filter(m=>m.target).length, 1);
  assert.equal(payload.messages.at(-1).attachment_count, 1);
  assert.doesNotMatch(JSON.stringify(payload), /secret-key/);
  const request = {target_kind:'dm_message', target_id, description:'reason'};
  const missing = await postReport(data,data.reporter.id,{...request,dm_message_evidence:null});
  assert.equal(missing.status,400);
  const noTarget = await postReport(data,data.reporter.id,{...request,dm_message_evidence:evidence(payload)});
  assert.equal(noTarget.status,400);
  const valid = evidence(payload,{p13:'actual unreadable-to-server target'});
  const short = structuredClone(valid); short.messages.shift();
  assert.equal((await postReport(data,data.reporter.id,{...request,dm_message_evidence:short})).status,400);
  const forged=structuredClone(valid); forged.messages[0].id='p14';
  assert.equal((await postReport(data,data.reporter.id,{...request,dm_message_evidence:forged})).status,409);
  const tampered=structuredClone(valid); tampered.messages[0].plaintext='forged nonencrypted';
  assert.equal((await postReport(data,data.reporter.id,{...request,dm_message_evidence:tampered})).status,400);
  const unconfirmed=structuredClone(valid); unconfirmed.confirmed=false;
  assert.equal((await postReport(data,data.reporter.id,{...request,dm_message_evidence:unconfirmed})).status,400);
  const created=await postReport(data,data.reporter.id,{...request,dm_message_evidence:valid});
  assert.equal(created.status,201,await created.clone().text());
  const {report}=await created.json();
  const listed=await fetch(`${data.base}/reports?target_kind=dm_message`,{headers:await data.headersFor(data.admin.id)});
  assert.equal(listed.status,200);
  assert.match(listed.headers.get('cache-control'), /no-store/);
  assert.equal((await listed.json()).reports[0].target_snapshot.dmEvidence,undefined);
  const detail=await fetch(`${data.base}/reports/${report.id}`,{headers:await data.headersFor(data.admin.id)});
  assert.equal(detail.status,200);
  assert.match(detail.headers.get('cache-control'), /no-store/);
  const saved=(await detail.json()).report.target_snapshot;
  assert.deepEqual(saved.dmEvidence[0].messages.map(m=>m.id),messages.slice(3,14).map(m=>m.id));
  assert.equal(saved.dmEvidence[0].messages.find(m=>m.id==='p7').source,'unavailable');
  assert.equal(saved.dmEvidence[0].messages.at(-1).source,'reporter');
  assert.doesNotMatch(JSON.stringify(saved), /cipher-target|old-cipher|secret-key|msg14/);
  assert.equal((await fetch(`${data.base}/reports/${report.id}`,{headers:await data.headersFor(data.outsider.id)})).status,403);
});

test('preview permission and revision checks: rejects stale edits, deleted/empty target, outsider, blocked author',async t=>{
  const data=await setup(t);
  const target_id=`${data.dm.id}:m2`;
  assert.equal((await preview(data,data.outsider.id,target_id)).status,404);
  const p=await (await preview(data,data.reporter.id,target_id)).json();
  const old=evidence(p,{m2:'decoded'});
  const dm=await data.db.getGroupDm(data.dm.id);
  const changed=dm.post.map(m=>m.id==='m2'?{...m,e2e:{...m.e2e,data:'new'}}:m);
  await data.db.updateGroupDm(data.dm.id,{post:changed});
  assert.equal((await postReport(data,data.reporter.id,{target_kind:'dm_message',target_id,dm_message_evidence:old})).status,409);
  await data.db.updateGroupDm(data.dm.id,{post:changed.map(m=>m.id==='m2'?{...m,deleted:true}:m)});
  assert.equal((await preview(data,data.reporter.id,target_id)).status,409);
  await data.db.updateGroupDm(data.dm.id,{post:[{id:'empty',userid:data.author.id,type:'user',content:'',attachments:[{key:'private'}]}]});
  assert.equal((await preview(data,data.reporter.id,`${data.dm.id}:empty`)).status,409);
});

test('historical report review strips raw ciphertext and unrelated context, no synthetic plaintext',async t=>{
  const data=await setup(t);
  const created=await data.db.createModerationReport({reporterUserId:data.reporter.id,targetKind:'dm_message',targetId:`${data.dm.id}:m2`,description:'old',createdAt:new Date().toISOString(),targetSnapshot:{
    message:{id:'m2',userid:data.author.id,e2e:{data:'historical-cipher'},attachments:[{key:'historical-key'}]},
    dm:{id:String(data.dm.id),recentMessages:[{id:'m3',content:'unrelated later'}]},
  }});
  const res=await fetch(`${data.base}/reports/${created.id}`,{headers:await data.headersFor(data.admin.id)});
  assert.equal(res.status,200,await res.clone().text());
  const snap=(await res.json()).report.target_snapshot;
  assert.equal(snap.message.source,'unavailable');
  assert.equal(snap.message.content,null);
  assert.doesNotMatch(JSON.stringify(snap),/historical-cipher|historical-key|unrelated later/);
});

test('preview and submit follow DM key proof, accepted-member and mute gates',async t=>{
  const data=await setup(t);
  const target_id=`${data.dm.id}:m2`;
  const payload=await(await preview(data,data.reporter.id,target_id)).json();
  const valid=evidence(payload,{m2:'decoded target'});
  config.dm.e2eEnabled=true;
  try {
    assert.equal((await preview(data,data.reporter.id,target_id)).status,403);
    assert.equal((await postReport(data,data.reporter.id,{target_kind:'dm_message',target_id,dm_message_evidence:valid})).status,403);
  } finally { config.dm.e2eEnabled=false; }
  await data.db.toggleMute(data.reporter.id,data.author.id);
  assert.equal((await preview(data,data.reporter.id,target_id)).status,404);
  assert.equal((await postReport(data,data.reporter.id,{target_kind:'dm_message',target_id,dm_message_evidence:valid})).status,404);
  await data.db.toggleMute(data.reporter.id,data.author.id);
  await data.db.updateGroupDm(data.dm.id,{accepted:[data.author.id]});
  assert.equal((await preview(data,data.reporter.id,target_id)).status,404);
});

test('co-report evidence is kept per reporter, duplicate cannot replace original',async t=>{
  const data=await setup(t);
  const target_id=`${data.dm.id}:m2`;
  const make=async (uid,plaintext)=> ({
    target_kind:'dm_message',target_id,description:plaintext,
    dm_message_evidence:evidence(await (await preview(data,uid,target_id)).json(),{m2:plaintext}),
  });
  const first=await postReport(data,data.reporter.id,await make(data.reporter.id,'first'));
  assert.equal(first.status,201,await first.clone().text());
  const id=(await first.json()).report.id;
  const second=await postReport(data,data.coReporter.id,await make(data.coReporter.id,'second'));
  assert.equal(second.status,201,await second.clone().text());
  assert.equal((await second.json()).report.id,id);
  const dup=await postReport(data,data.reporter.id,await make(data.reporter.id,'replacement'));
  assert.equal(dup.status,201);
  const saved=await data.service.getReportById(id);
  assert.deepEqual(saved.targetSnapshot.dmEvidence.map(entry=>[entry.reporter_id,entry.messages.at(-1).content]),
    [[data.reporter.id,'first'],[data.coReporter.id,'second']]);
});
