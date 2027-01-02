'use strict';

// 書き込み経路の回帰テスト。
// - グループDM の複合更新と退出で全履歴の取得が増えないこと
// - DM 作成の同時実行で会話が二重にできないこと
// - Connect の同時参加で上限を超えないこと
// - 不在着信の記録が全履歴を読まずにメンバーへ届くこと
// アダプタ境界に setImmediate の遅延を挟み、実DBのような非同期の
// 間隔がある条件で同時実行を再現する。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const config = require('../config');
const dmRouter = require('./dm');

// 書き込み経路の検証のため、キーコードのゲートは切っておく
config.dm.e2eEnabled = false;
const connectRouter = require('./connect');
const { CallService } = require('../services/CallService');
const { ModerationReportService } = require('../services/ModerationReportService');

const tick = () => new Promise((resolve) => setImmediate(resolve));

function delayMethods(db, names) {
  for (const name of names) {
    if (typeof db[name] !== 'function') continue;
    const orig = db[name].bind(db);
    db[name] = async (...args) => { await tick(); const r = await orig(...args); await tick(); return r; };
  }
}

async function startApp(db, mounts) {
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  for (const [path, router] of mounts) app.use(path, router);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function makeUser(db, sm, name) {
  const user = await db.createUser({ scid: `wp_${name}`, name, auth_provider: 'scratch' });
  const session = await sm.createSession(user.id, {});
  return { user, token: session.token };
}

function countGetGroupDm(db) {
  const stats = { calls: 0 };
  const orig = db.getGroupDm.bind(db);
  db.getGroupDm = async (...args) => { stats.calls += 1; return orig(...args); };
  return stats;
}

async function seedHistory(db, dmId, count, userIds) {
  const messages = [];
  for (let i = 0; i < count; i++) {
    messages.push({
      id: `wp${i}`, userid: userIds[i % userIds.length], content: `message ${i}`,
      type: 'user', time: new Date(1700000000000 + i * 1000).toISOString(),
    });
  }
  await db.updateGroupDm(dmId, { post: messages });
}

test('DM作成を同時に投げても同じメンバー集合の会話は1つだけできる', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['findGroupDmByMembers', 'createGroupDm']);
  const sm = new SessionManager({ dbAdapter: db });
  const a = await makeUser(db, sm, 'race_a');
  const b = await makeUser(db, sm, 'race_b');
  const { server, base } = await startApp(db, [['/dm', dmRouter]]);
  try {
    const create = () => fetch(`${base}/dm`, {
      method: 'POST',
      headers: { authorization: `Bearer ${a.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ member: [b.user.id] }),
    }).then(async (r) => ({ status: r.status, body: await r.json() }));
    const results = await Promise.all([create(), create(), create(), create()]);
    const ids = new Set(results.map((r) => r.body?.dm?.id));
    assert.equal(ids.size, 1);
    assert.equal(results.filter((r) => r.status === 201).length, 1);
    assert.equal(results.filter((r) => r.status === 200 && r.body?.created === false).length, 3);
  } finally {
    server.close();
  }
});

test('Connect への同時参加でも参加者数の上限を超えない', async () => {
  const db = new InMemoryAdapter();
  delayMethods(db, ['getConnectInstanceById', 'getConnectParticipant', 'createConnectParticipant', 'updateConnectInstanceParticipantCount']);
  const sm = new SessionManager({ dbAdapter: db });
  const host = await makeUser(db, sm, 'cap_host');
  const instance = await db.createConnectInstance({
    hostId: host.user.id, ownerId: host.user.id, type: 'public', maxParticipants: 2, title: 'cap',
  });
  await db.createConnectParticipant({ instanceId: instance.id, userId: host.user.id, role: 'host' });
  await db.updateConnectInstanceParticipantCount(instance.id);
  const joiners = [];
  for (let i = 0; i < 5; i++) joiners.push(await makeUser(db, sm, `cap_j${i}`));
  const { server, base } = await startApp(db, [['/connect', connectRouter]]);
  try {
    const join = (token) => fetch(`${base}/connect/instances/${instance.id}/join`, {
      method: 'POST', headers: { authorization: `Bearer ${token}` },
    }).then((r) => r.status);
    const statuses = await Promise.all(joiners.map((j) => join(j.token)));
    assert.equal(statuses.filter((s) => s === 200).length, 1);
    assert.equal(statuses.filter((s) => s === 409).length, 4);
    const after = await db.getConnectInstanceById(instance.id);
    assert.equal(after.participantCount, 2);
  } finally {
    server.close();
  }
});

test('グループDMの複合更新では全履歴の取得がメタ分と応答分の2回までに収まる', async () => {
  const db = new InMemoryAdapter();
  const sm = new SessionManager({ dbAdapter: db });
  const host = await makeUser(db, sm, 'multi_host');
  const member = await makeUser(db, sm, 'multi_member');
  const invitee = await makeUser(db, sm, 'multi_invitee');
  const dm = await db.createGroupDm({ hostId: host.user.id, member: [host.user.id, member.user.id], title: 'g' });
  await seedHistory(db, dm.id, 300, [host.user.id, member.user.id]);
  const stats = countGetGroupDm(db);
  const { server, base } = await startApp(db, [['/dm', dmRouter]]);
  try {
    const res = await fetch(`${base}/dm/${dm.id}`, {
      method: 'PUT',
      headers: { authorization: `Bearer ${host.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'renamed', host_id: member.user.id, member: [host.user.id, member.user.id, invitee.user.id] }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    // 応答は従来どおり全履歴を含み、システムイベントが全て末尾に付く。
    assert.equal(body.dm.post.length, 303);
    const tail = body.dm.post.slice(-3).map((m) => m.content);
    assert.ok(tail.some((c) => c.includes('招待しました')));
    assert.ok(tail.some((c) => c.includes('ホスト権限を')));
    assert.ok(tail.some((c) => c.includes('グループ名を')));
    // InMemory では窓メタが内部で1回読む。残りは応答用の1回だけ。
    assert.ok(stats.calls <= 2, `getGroupDm calls=${stats.calls}`);
  } finally {
    server.close();
  }
});

test('グループDMからの退出では応答に使わない全履歴を取得しない', async () => {
  const db = new InMemoryAdapter();
  const sm = new SessionManager({ dbAdapter: db });
  const host = await makeUser(db, sm, 'leave_host');
  const member = await makeUser(db, sm, 'leave_member');
  const dm = await db.createGroupDm({ hostId: host.user.id, member: [host.user.id, member.user.id], title: 'g' });
  await seedHistory(db, dm.id, 300, [host.user.id, member.user.id]);
  const stats = countGetGroupDm(db);
  const { server, base } = await startApp(db, [['/dm', dmRouter]]);
  try {
    const res = await fetch(`${base}/dm/${dm.id}/leave`, {
      method: 'POST', headers: { authorization: `Bearer ${host.token}` },
    });
    assert.equal(res.status, 200);
    // 窓メタの内部取得1回だけ（InMemory の実装分）。退出イベント側の全件取得は無い。
    assert.equal(stats.calls, 1);
    const after = await db.getGroupDm(dm.id);
    assert.equal(after.post.length, 301);
    assert.ok(after.post[after.post.length - 1].content.includes('退出しました'));
  } finally {
    server.close();
  }
});

test('モデレーション報告のDMスナップショットは窓取得でも全履歴と同じ内容になる', async () => {
  const db = new InMemoryAdapter();
  const host = await db.createUser({ scid: 'wp_mod_host', name: 'Host', auth_provider: 'scratch' });
  const member = await db.createUser({ scid: 'wp_mod_member', name: 'Member', auth_provider: 'scratch' });
  const dm = await db.createGroupDm({ hostId: host.id, member: [host.id, member.id], title: 'g' });
  await seedHistory(db, dm.id, 50, [host.id, member.id]);
  const service = new ModerationReportService({ dbAdapter: db });
  const snap = await service._captureTargetSnapshot({
    reporterUserId: member.id, targetKind: 'dm_message', targetId: `${dm.id}:wp10`,
  });
  assert.equal(snap.message.id, 'wp10');
  assert.equal(snap.dm.id, String(dm.id));
  assert.equal(snap.dm.recentMessages, undefined);
  const preview = await service.getDmMessageReportContext({ reporterUserId: member.id, targetId: `${dm.id}:wp10` });
  assert.deepEqual(preview.messages.map(m => m.id), Array.from({length:11},(_,i)=>`wp${i}`));
  assert.deepEqual(snap.dm.members.map((m) => m.id).sort(), [host.id, member.id].sort());
});

test('不在着信の記録は全履歴を読まずに全メンバーへ届く', async () => {
  const db = new InMemoryAdapter();
  const caller = await db.createUser({ scid: 'wp_caller', name: 'Caller', auth_provider: 'scratch' });
  const other = await db.createUser({ scid: 'wp_other', name: 'Other', auth_provider: 'scratch' });
  const dm = await db.createGroupDm({ hostId: caller.id, member: [caller.id, other.id], title: 'g' });
  await seedHistory(db, dm.id, 50, [caller.id, other.id]);
  db.getGroupDm = async () => { throw new Error('full history must not be read'); };
  const delivered = [];
  const realtime = {
    publishDmMessage: (userId, dmId, message) => { delivered.push({ userId, message }); },
    publishDmUnreadCount: async () => {},
  };
  const service = new CallService(realtime, () => db, { recover: false });
  const key = `dm:${dm.id}`;
  service.dmCallSessions.set(key, {
    dmId: dm.id, callerId: caller.id, sender: null,
    notified: new Set([other.id]), joined: new Set([caller.id]),
    invites: new Map([[other.id, 1]]), declined: new Set(),
  });
  service.finalizeDmCall(key);
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.deepEqual(delivered.map((d) => d.userId).sort(), [caller.id, other.id].sort());
  assert.equal(delivered[0].message.content, '不在着信がありました。');
});
