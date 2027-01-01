'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const { setRememberedAccountsCookie } = require('../services/auth/RememberedAccountService');
const { emptyState } = require('../utils/postDrafts');
const drafts = require('./postDrafts');
const uploads = require('./uploads');

function fixture(content, files = []) {
  return { full: { content, files, polls: [] }, quick: null, manual: [] };
}
function file(key, id = 'f1') {
  return { key, id, name: 'synthetic.txt', type: 'text/plain', mask: false };
}
function cookieFor(token, userId) {
  let cookie;
  setRememberedAccountsCookie({ cookie: (_, value) => { cookie = value; } }, [{ token, userId }]);
  return 'nyaitter_accounts=' + encodeURIComponent(cookie);
}

async function setup(t) {
  const db = new InMemoryAdapter();
  const a = await db.createUser({ name: 'Author' });
  const b = await db.createUser({ name: 'Other' });
  const imposter = await db.createUser({
    name: 'Delegated', auth_provider: 'imposter', settings: { imposter: { parent_id: a.id, members: [] } },
  });
  const session = new SessionManager({ dbAdapter: db });
  const aToken = (await session.createSession(a.id, {})).token;
  const bToken = (await session.createSession(b.id, {})).token;
  const own = { authorization: 'Bearer ' + aToken };
  const other = { authorization: 'Bearer ' + bToken };
  const delegated = { ...own, cookie: cookieFor(aToken, a.id) };
  const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(a.id, { name: 'fixture bot' });
  const key = 'attachments/' + imposter.id + '/synthetic.txt';
  const otherKey = 'attachments/' + imposter.id + '/not-in-draft.txt';
  const deleted = [];
  const storage = {
    async read(k) {
      if (![key, otherKey].includes(k) || deleted.includes(k)) throw Object.assign(new Error('Not present'), { code: 'ENOENT' });
      return { buffer: Buffer.from('synthetic attachment'), contentType: 'text/plain' };
    },
    async delete(k) { deleted.push(k); },
  };
  const app = express();
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
  app.use(express.json({ limit: '2mb' }));
  app.use('/post-drafts', drafts);
  app.use('/uploads', uploads);
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  async function call(path = '/post-drafts', headers = own, body, method = body == null ? 'GET' : 'PUT') {
    return fetch('http://127.0.0.1:' + server.address().port + path, {
      method, headers: { ...headers, ...(body != null ? { 'Content-Type': 'application/json' } : {}) },
      ...(body == null ? {} : { body: JSON.stringify(body) }),
    });
  }
  return { db, call, a, b, imposter, key, otherKey, deleted, own, other, delegated, bot };
}

test('authenticated draft HTTP CAS: no lost updates, no cross-account access, clear maintains revision', async t => {
  const { call, own, other, delegated, imposter, a, b, bot, db } = await setup(t);
  const denied = await call('/post-drafts', {});
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('cache-control'), /private, no-store/);
  assert.equal((await call('/post-drafts', { authorization: 'Bearer ' + bot.token })).status, 403);
  const initial = await call();
  assert.match(initial.headers.get('cache-control'), /private, no-store/);
  assert.deepEqual(await initial.json(), { revision: 0, state: emptyState() });
  const saves = await Promise.all(['alpha', 'beta', 'gamma'].map(content =>
    call('/post-drafts', own, { base_revision: 0, state: fixture(content) })));
  assert.deepEqual(saves.map(r => r.status).sort(), [200, 409, 409]);
  const winner = await saves.find(r => r.status === 200).json();
  for (const result of saves.filter(r => r.status === 409)) {
    assert.match(result.headers.get('cache-control'), /private, no-store/);
    assert.deepEqual(await result.json(), { error: 'draft_revision_conflict', ...winner });
  }
  assert.deepEqual(await (await call()).json(), winner);
  assert.deepEqual(await (await call('/post-drafts', other)).json(), { revision: 0, state: emptyState() });
  assert.equal((await call('/post-drafts?as_user_id=' + a.id, other)).status, 403);
  assert.equal((await call('/post-drafts?as_user_id=' + b.id, own)).status, 403);
  assert.equal((await call('/post-drafts?as_user_id=' + imposter.id, own)).status, 403);
  const saved = await call('/post-drafts', delegated, { as_user_id: imposter.id, base_revision: 0, state: fixture('delegated') });
  assert.equal(saved.status, 200);
  assert.deepEqual(await saved.json(), { revision: 1, state: fixture('delegated') });
  assert.deepEqual(await (await call('/post-drafts?as_user_id=' + imposter.id, delegated)).json(), { revision: 1, state: fixture('delegated') });
  assert.deepEqual(await (await call()).json(), winner);
  const x = await call('/post-drafts', own, { base_revision: winner.revision, state: emptyState() });
  assert.deepEqual(await x.json(), { revision: 2, state: emptyState() });
  assert.equal((await call('/post-drafts', own, { base_revision: 0, state: fixture('stale') })).status, 409);
  const snapshot = await db.exportDataSnapshot();
  const restored = new InMemoryAdapter();
  await restored.importDataSnapshot(snapshot, { replace: true });
  assert.deepEqual(await restored.getPostDrafts(a.id, imposter.id), { revision: 1, state: fixture('delegated') });
  assert.deepEqual(await restored.getPostDrafts(a.id, a.id), { revision: 2, state: emptyState() });
});

test('draft attachment download scopes ownership and reference; failed validation leaves previous revision', async t => {
  const { call, own, other, delegated, imposter, key, otherKey, deleted, a, db } = await setup(t);
  const params = k => '/post-drafts/attachment?as_user_id=' + imposter.id + '&file_id=' + encodeURIComponent(k);
  const draft = fixture('draft', [file(key)]);
  const saved = await call('/post-drafts', delegated, { as_user_id: imposter.id, base_revision: 0, state: draft });
  assert.equal(saved.status, 200);
  // The ordinary upload path is unchanged: parent cannot read an unrelated imposter file.
  const regular = await call('/uploads/download?file_id=' + encodeURIComponent(key), own);
  assert.equal(regular.status, 403);
  const attachment = await call(params(key), delegated);
  assert.equal(attachment.status, 200);
  assert.match(attachment.headers.get('cache-control'), /private, no-store/);
  assert.match(attachment.headers.get('content-disposition'), /attachment/);
  assert.equal(await attachment.text(), 'synthetic attachment');
  assert.equal((await call(params(otherKey), delegated)).status, 403);
  assert.equal((await call(params(key), other)).status, 403);
  assert.equal((await call(params(key), own)).status, 403);
  const attempts = [
    fixture('foreign', [file('attachments/' + a.id + '/foreign.txt')]),
    fixture('raw', [{ ...file(key), data: 'raw data' }]),
    fixture('oversized'.repeat(10000)),
    { ...draft, full: { ...draft.full, settings: { unknown: true } } },
  ];
  for (const state of attempts) {
    assert.equal((await call('/post-drafts', delegated, { as_user_id: imposter.id, base_revision: 1, state })).status, 400);
  }
  assert.deepEqual(await (await call('/post-drafts?as_user_id=' + imposter.id, delegated)).json(), { revision: 1, state: draft });
  assert.equal(await db.hasPostDraftAttachmentKeys([key]), true);
  assert.equal(db.attachmentCleanup.referenced(key), true);
  const deletion = await call('/uploads', delegated, { fileIds: [key], as_user_id: imposter.id }, 'DELETE');
  assert.equal(deletion.status, 409);
  assert.deepEqual(deleted, []);

  // A draft cannot be used to obtain access to a private DM attachment that normal policy denies.
  const room = await db.createGroupDm({ hostId: imposter.id, member: [imposter.id, a.id + 100000], accepted: [imposter.id] });
  await db.appendToGroupDm(room.id, { id: 'dm', type: 'user', userid: imposter.id, attachments: [{ key: otherKey }] }, imposter.id);
  const second = await call('/post-drafts', delegated, { as_user_id: imposter.id, base_revision: 1, state: fixture('draft', [file(otherKey)]) });
  assert.equal(second.status, 200);
  assert.equal((await call(params(otherKey), delegated)).status, 403);
  assert.equal((await call(params(key), delegated)).status, 403);

  await db.updateUserProfile(imposter.id, { settings: { imposter: { parent_id: a.id + 100000, members: [] } } });
  assert.equal((await call('/post-drafts?as_user_id=' + imposter.id, delegated)).status, 403);
  assert.equal((await call(params(otherKey), delegated)).status, 403);
});

test('explicit attachment deletion and cloud draft CAS serialize even during delayed storage I/O', async t => {
  const { call, delegated, imposter, key, db } = await setup(t);
  let entered, resume;
  const started = new Promise(resolve => { entered = resolve; });
  const claim = db.claimPostDraftAttachmentDeletion.bind(db);
  const finish = db.finishPostDraftAttachmentDeletion.bind(db);
  // Hold the actual DELETE HTTP handler after its database claim, before storage.
  db.claimPostDraftAttachmentDeletion = async keys => {
    const result = await claim(keys);
    entered();
    await new Promise(resolve => { resume = resolve; });
    return result;
  };
  db.finishPostDraftAttachmentDeletion = finish;
  const deleting = call('/uploads', delegated, { fileIds: [key], as_user_id: imposter.id }, 'DELETE');
  await started;
  const state = fixture('race', [file(key)]);
  const save = await call('/post-drafts', delegated, { as_user_id: imposter.id, base_revision: 0, state });
  assert.equal(save.status, 409);
  assert.equal((await save.json()).error, 'draft_attachment_unavailable');
  resume();
  assert.equal((await deleting).status, 200);
  assert.equal((await call('/post-drafts', delegated, { as_user_id: imposter.id, base_revision: 0, state })).status, 409);
  assert.deepEqual(await db.getPostDrafts((await db.getUserById(imposter.id)).settings.imposter.parent_id, imposter.id), { revision: 0, state: emptyState() });
});
