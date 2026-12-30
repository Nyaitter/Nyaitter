'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const { execFileSync } = require('node:child_process');
const express = require('express');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const R2StorageAdapter = require('../adapters/storage/r2/R2StorageAdapter');
const LocalStorageAdapter = require('../adapters/storage/local/LocalStorageAdapter');
const CompositeStorageAdapter = require('../adapters/storage/composite/CompositeStorageAdapter');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ImageNormalizingStorageAdapter = require('../adapters/storage/ImageNormalizingStorageAdapter');
const config = require('../config');
const dmRoutes = require('./dm');
const postRoutes = require('./posts');
const uploadRoutes = require('./uploads');

async function httpDelete(t, db, storage) {
  const previous = config.dm.e2eEnabled;
  config.dm.e2eEnabled = false;
  t.after(() => { config.dm.e2eEnabled = previous; });
  const author = await db.createUser({ name: 'synthetic author' });
  const other = await db.createUser({ name: 'synthetic member' });
  const sessions = new SessionManager({ dbAdapter: db });
  const auth = async (user) => ({ authorization: 'Bearer ' + (await sessions.createSession(user.id, {})).token });
  const owner = await auth(author);
  const member = await auth(other);
  const app = express();
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
  let queued;
  app.locals.postActionQueue = { enqueue(_type, fn) { queued = fn; return 'test'; } };
  app.use('/posts', postRoutes);
  app.use('/dm', dmRoutes);
  app.use('/uploads', uploadRoutes);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const fetchLocal = (path, headers, opts = {}) => fetch('http://127.0.0.1:' + server.address().port + path,
    { method: 'DELETE', headers, ...opts });
  const key = 'attachments/' + author.id + '/shared.webp';
  const legacy = 'attachments/' + author.id + '/legacy.txt';
  const room = await db.createGroupDm({ hostId: author.id, member: [author.id, other.id], accepted: [author.id, other.id] });
  await db.appendToGroupDm(room.id, { id: 'm1', type: 'user', userid: author.id, attachments: [{ id: key }, { id: key }] }, author.id);
  const post = await db.createPost({ userId: author.id, content: 'fixture',
    attachments: [{ id: 'a1', key }, { id: legacy }, { id: 'attachments/' + other.id + '/foreign.webp' },
      { key: 'moderation-reports/123/copy' }, { id: 'poll1', type: 'poll' }] });
  const path = '/dm/' + room.id + '/messages/m1';
  const drain = async () => {
    while (await db.attachmentCleanup.runOne?.()) { /* 候補を処理 */ }
  };
  assert.equal((await fetchLocal(path, member)).status, 404);
  assert.equal((await fetchLocal('/posts/' + post.id, owner)).status, 202);
  assert.deepEqual(storage.deleted, []);
  await queued();
  await drain();
  assert.deepEqual(storage.deleted, [legacy]);
  assert.equal((await fetchLocal(path, owner)).status, 200);
  assert.equal((await fetchLocal(path, owner)).status, 404);
  await drain();
  assert.deepEqual(storage.deleted, [legacy, key]);
  assert.equal(await db.getPostById(post.id), null);
  await assert.rejects(db.createPost({ userId: author.id, content: 'stale', attachments: [{ id: key }] }));
  const upload = await fetchLocal('/uploads/' + legacy, { ...owner, 'content-type': 'text/plain' }, { method: 'PUT', body: 'new file' });
  assert.equal(upload.status, 200);
  await db.createPost({ userId: author.id, content: 'new', attachments: [{ id: legacy }] });
  await drain();
  assert.deepEqual(storage.deleted, [legacy, key]);
}

function fakeStorage() {
  const deleted = [];
  const storage = new ImageNormalizingStorageAdapter({
    delete: async (key) => { deleted.push(key); },
    uploadToId: async ({ id }) => ({ id, key: id }),
  });
  storage.deleted = deleted;
  return storage;
}

test('実際のDELETE経路: 旧IDと共有DM、権限、二重削除、再アップロード', async (t) => {
  await httpDelete(t, new InMemoryAdapter(), fakeStorage());
});

// 空のローカル検証用クラスタだけを使い、テスト専用DBを作って全マイグレーションを通す。
const port = Number(process.env.NYAITTER_TEST_PG_PORT);
test('PostgreSQL: 参照と削除の排他、削除失敗の再試行', { skip: !port }, async (t) => {
  const { Client } = require('pg');
  const root = 'postgres://test@127.0.0.1:' + port + '/';
  const name = 'test_attachments_' + crypto.randomBytes(8).toString('hex');
  const admin = new Client({ connectionString: root + 'postgres' });
  await admin.connect();
  await admin.query('CREATE DATABASE ' + name);
  const db = new PostgresAdapter({ connectionString: root + name });
  t.after(async () => {
    db.attachmentCleanup.stop();
    await db.disconnect();
    try { await admin.query('DROP DATABASE ' + name); } finally { await admin.end(); }
  });
  const migrate = (...args) => execFileSync(process.execPath, [require.resolve('../migrations/migrate'), ...args], {
    env: { ...process.env, DB_ADAPTER: 'postgres', DATABASE_URL: root + name },
    stdio: 'pipe',
  });
  migrate('--up-to', '103');
  await db.connect();
  const pool = db.pool;
  await pool.query("INSERT INTO users(id,name) VALUES (111111,'existing')");
  await pool.query("INSERT INTO posts(user_id,content,attachments) VALUES (111111,'existing',$1)",
    [JSON.stringify([{ id: 'attachments/111111/existing.webp' }])]);
  await pool.query("INSERT INTO moderation_reports(reporter_user_id,target_kind,target_id,target_snapshot) VALUES (111111,'user','111111',$1)",
    [{ subjectUser: { icon_data: 'attachments/111111/existing.webp' } }]);
  migrate();
  assert.equal((await pool.query('SELECT FROM attachment_cleanup')).rowCount, 0);
  const storage = fakeStorage();
  const invalidated = [];
  const start = () => db.attachmentCleanup.start(storage, (k) => invalidated.push(k), {
    autoStart: false, logger: { warn() {} },
  });
  await start();
  await httpDelete(t, db, storage);
  assert.deepEqual(storage.deleted, invalidated);
  const owner = await db.createUser({ name: 'test owner' });
  const key = (file) => 'attachments/' + owner.id + '/' + file + '.webp';
  const insert = (file) => db.createPost({ userId: owner.id, content: 'fixture', attachments: [{ id: 'a', key: key(file) }] });
  const drain = async () => {
    for (let i = 0; i < 25; i++) if (!await db.attachmentCleanup.runOne()) return;
    assert.fail('cleanup did not drain');
  };
  const removed = (file) => storage.deleted.filter((k) => k === key(file)).length;
  const sql = (query, ...values) => pool.query(query, values);

  await t.test('既存の未参照・ロールバック・誤ユーザー・予約投稿・差し替え', async () => {
    const old = await insert('historic');
    await sql('DELETE FROM posts WHERE id=$1', old.id);
    const p = await insert('scheduled');
    const scheduled = await db.createPost({ userId: owner.id, content: 'scheduled',
      attachments: [{ id: key('scheduled') }], scheduledAt: new Date(Date.now() + 60000) });
    await assert.rejects(db._withTransaction(async (c) => {
      await c.query("SET LOCAL nyaitter.track_removal = 'on'");
      await c.query('DELETE FROM posts WHERE id=$1', [p.id]);
      throw new Error('rollback');
    }), /rollback/);
    assert.equal(await db.deletePost(p.id, owner.id + 1), false);
    assert.equal(await db.attachmentCleanup.runOne(), false);
    await db.updatePost(p.id, { attachments: [] });
    await drain();
    assert.equal(removed('scheduled'), 0);
    await db.adminDeletePost(scheduled.id);
    await drain();
    assert.equal(removed('scheduled'), 1);
    assert.equal(removed('historic'), 0);
  });

  await t.test('ユーザー・グループ・スペース・DMアイコン・絵文字・通報が残る間は保持する', async () => {
    const room = await db.createGroupDm({ hostId: owner.id });
    const id = crypto.randomUUID();
    const assets = ['profile', 'group', 'space', 'room', 'emoji', 'report', 'evidence', 'avatar'];
    const p = await db.createPost({ userId: owner.id, content: 'shared', attachments: assets.map((f) => ({ id: key(f) })) });
    await sql('UPDATE users SET icon_data=$1 WHERE id=$2', '/user_files/' + encodeURIComponent(key('profile')), owner.id);
    await sql("INSERT INTO groups(id,owner_id,name,header_image) VALUES ($1,$2,'test',$3)", id, owner.id, key('group'));
    await sql("INSERT INTO spaces(id,owner_id,name,icon_data) VALUES ($1,$2,'test',$3)", id, owner.id, key('space'));
    await db.updateGroupDm(room.id, { icon_data: key('room') });
    await sql('INSERT INTO hub_emoji_sets VALUES ($1,$2,0,$3)', id, owner.id, { emojis: [{ key: key('emoji') }] });
    await sql("INSERT INTO moderation_reports(reporter_user_id,target_kind,target_id,target_snapshot) VALUES ($1,'post',$2,$3)",
      owner.id, String(p.id), { post: { author: { icon_data: key('avatar') }, attachments: [{ key: key('report') }] }, dm: { recentMessages: [{ attachments: [{ id: key('evidence') }] }] } });
    await db.adminDeletePost(p.id);
    await drain();
    for (const f of assets) assert.equal(removed(f), 0, f);
    await sql('UPDATE users SET icon_data=NULL WHERE id=$1', owner.id);
    await sql('DELETE FROM groups WHERE id=$1', id);
    await sql('DELETE FROM spaces WHERE id=$1', id);
    await db.deleteGroupDm(room.id);
    await sql('DELETE FROM hub_emoji_sets WHERE id=$1', id);
    await sql('DELETE FROM moderation_reports WHERE target_id=$1', String(p.id));
    await drain();
    for (const f of assets) assert.equal(removed(f), 1, f);
  });

  await t.test('DM履歴の全置換、世代競合、ルーム解散', async () => {
    const dm = await db.createGroupDm({ hostId: owner.id });
    const messages = ['keep', 'drop'].map((id) => ({ userid: owner.id, type: 'user', id, attachments: [{ id: key(id) }] }));
    await db.updateGroupDm(dm.id, { post: messages });
    assert.equal((await db.deleteGroupDmMessage(dm.id, 'drop', owner.id, { state_version: -1 })).error, 'conflict');
    await db.updateGroupDm(dm.id, { post: [messages[0]] }, messages);
    await drain();
    assert.equal(removed('keep'), 0);
    assert.equal(removed('drop'), 1);
    await db.deleteGroupDm(dm.id);
    await drain();
    assert.equal(removed('keep'), 1);
  });

  await t.test('処理前の参照追加、並列ワーカー、障害再試行、上書きの排他', async () => {
    const first = await insert('retry');
    await db.deletePost(first.id, owner.id);
    const next = await insert('retry');
    await drain();
    assert.equal(removed('retry'), 0);
    await db.deletePost(next.id, owner.id);
    const originalDelete = storage.delete.bind(storage);
    let calls = 0;
    storage.delete = async () => { calls++; throw new Error('simulated'); };
    await Promise.all([db.attachmentCleanup.runOne(), db.attachmentCleanup.runOne()]);
    assert.equal(calls, 1);
    assert.equal(removed('retry'), 0);
    await assert.rejects(insert('retry'), { code: '23503' });
    await assert.rejects(db.attachmentCleanup.write(key('retry'), async () => {}), { statusCode: 409 });
    storage.delete = originalDelete;
    await start();
    await sql("UPDATE attachment_cleanup SET available_at=now() WHERE state='removing'");
    await Promise.all([db.attachmentCleanup.runOne(), db.attachmentCleanup.runOne()]);
    assert.equal(removed('retry'), 1);
    assert.equal((await sql("SELECT FROM attachment_cleanup WHERE state='removed' AND storage_key IS NOT NULL")).rowCount, 0);
  });

  await t.test('参照追加トランザクションが保留の間は削除せず、確定後の共有先を残す', async () => {
    const p = await insert('concurrent');
    await db.deletePost(p.id, owner.id);
    await db._withTransaction(async (client) => {
      await client.query('UPDATE users SET icon_data=$1 WHERE id=$2', [key('concurrent'), owner.id]);
      assert.equal(await db.attachmentCleanup.runOne(), false);
    });
    await drain();
    assert.equal(removed('concurrent'), 0);
    await sql('UPDATE users SET icon_data=NULL WHERE id=$1', owner.id);
    await drain();
    assert.equal(removed('concurrent'), 1);
  });

  await t.test('削除確定直後の再起動、ローカル実体とR2の部分失敗を再試行', async () => {
    const file = key('crash');
    const p = await insert('crash');
    await db.deletePost(p.id, owner.id);
    assert.equal((await db.attachmentCleanup.claim()).key, file);
    await assert.rejects(insert('crash'), { code: '23503' });
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'nyaitter-attachment-'));
    t.after(() => fs.rm(dir, { recursive: true, force: true }));
    const local = new LocalStorageAdapter({ uploadDir: dir });
    await local.uploadToId({ key: file, file: Buffer.from('fixture') });
    const r2 = Object.create(R2StorageAdapter.prototype);
    let requests = 0;
    r2.bucket = 'synthetic';
    r2.signedUrlCache = new Map([['download:' + file, {}]]);
    r2._send = async (command) => {
      assert.equal(command.constructor.name, 'DeleteObjectCommand');
      assert.equal(command.input.Key, file);
      if (++requests === 1) throw new Error('transport unavailable');
    };
    const composite = new CompositeStorageAdapter({ primary: local, fallback: r2 });
    const { AttachmentCleanup } = require('../adapters/database/postgres/AttachmentCleanup');
    const resumed = new AttachmentCleanup(db);
    await resumed.start(composite, null, { autoStart: false, logger: { warn() {} } });
    const retry = async () => {
      await sql("UPDATE attachment_cleanup SET available_at=now() WHERE state='removing'");
      assert.equal(await resumed.runOne(), true);
    };
    await retry();
    await assert.rejects(local.read(file), { code: 'ENOENT' });
    assert.equal(r2.signedUrlCache.size, 1);
    await retry();
    assert.equal(r2.signedUrlCache.size, 0);
    assert.equal(requests, 2);
    assert.equal(await resumed.runOne(), false);
  });
});
