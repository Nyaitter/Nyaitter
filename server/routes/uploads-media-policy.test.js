'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { DatabaseSync } = require('node:sqlite');
const express = require('express');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const LocalStorageAdapter = require('../adapters/storage/local/LocalStorageAdapter');
const R2StorageAdapter = require('../adapters/storage/r2/R2StorageAdapter');
const CompositeStorageAdapter = require('../adapters/storage/composite/CompositeStorageAdapter');
const D1Adapter = require('../adapters/database/d1/D1Adapter');
const SessionManager = require('../services/auth/SessionManager');
const uploads = require('./uploads');

async function setup(t) {
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'nyaitter-media-'));
  const storage = new LocalStorageAdapter({ uploadDir, publicEndpoint: '/files' });
  const db = new InMemoryAdapter();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
  app.use('/files', uploads.serveLegacyAttachment, express.static(uploadDir));
  app.use('/uploads', uploads);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await rm(uploadDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const fileUrl = (key) => `${origin}/uploads/file?file_id=${encodeURIComponent(key)}`;
  const session = (id) => new SessionManager({ dbAdapter: db }).createSession(id, {});
  const auth = (value) => ({ cookie: `nyaitter_session=${value.token}` });
  return { app, db, storage, origin, fileUrl, session, auth };
}

test('公開添付の通常 URL と旧 URL は同じ権限・Range ルールを使う', async (t) => {
  const { db, storage, origin, fileUrl, session, auth } = await setup(t);
  const owner = await db.createUser({ name: 'owner' });
  const key = `attachments/${owner.id}/clip.mp4`;
  await storage.uploadToId({ key, file: Buffer.from('fixture media') });
  assert.equal(await storage.getPublicUrl(key), null);
  const post = await db.createPost({ userId: owner.id, content: 'public post', attachments: [{ id: 'clip', key }] });

  const partial = await fetch(fileUrl(key), { headers: { range: 'bytes=0-6' } });
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('content-type'), 'video/mp4');
  assert.equal(partial.headers.get('content-range'), 'bytes 0-6/13');
  assert.equal(partial.headers.get('cache-control'), 'public, no-cache, must-revalidate');
  assert.match(partial.headers.get('content-security-policy'), /^sandbox;/);
  assert.equal(await partial.text(), 'fixture');

  const head = await fetch(fileUrl(key), { method: 'HEAD' });
  assert.equal(head.status, 200);
  assert.equal(head.headers.get('content-length'), '13');
  assert.equal(await head.text(), '');
  const legacy = `${origin}/files/${key}`;
  assert.equal(await (await fetch(legacy)).text(), 'fixture media');

  const outside = await fetch(fileUrl(key), { headers: { range: 'bytes=15-' } });
  assert.equal(outside.status, 416);
  assert.equal(outside.headers.get('content-range'), 'bytes */13');
  await db.updatePost(post.id, { lock: true });
  for (const url of [fileUrl(key), legacy]) {
    const noLongerPublic = await fetch(url);
    assert.equal(noLongerPublic.status, 403);
    assert.equal(noLongerPublic.headers.get('cache-control'), 'private, no-store');
    await noLongerPublic.text();
  }
  const authenticated = await fetch(fileUrl(key), { headers: auth(await session(owner.id)) });
  assert.equal(authenticated.headers.get('cache-control'), 'private, no-store');
  assert.equal(await authenticated.text(), 'fixture media');
});

test('添付の取得は保存先を開いた時間だけを成功応答に載せる', async (t) => {
  const { db, storage, origin, fileUrl } = await setup(t);
  const owner = await db.createUser({ name: 'media-timing' });
  const key = `attachments/${owner.id}/fixture.txt`;
  await storage.uploadToId({ key, file: Buffer.from('fixture') });
  await db.createPost({ userId: owner.id, content: 'fixture', attachments: [{ key }] });

  const original = storage.openRead.bind(storage);
  let opens = 0;
  storage.openRead = async (...args) => {
    opens++;
    await new Promise(resolve => setTimeout(resolve, 24));
    return original(...args);
  };

  for (const [url, options, status, body] of [
    [fileUrl(key), {}, 200, 'fixture'],
    [fileUrl(key), { method: 'HEAD' }, 200, ''],
    [fileUrl(key), { headers: { range: 'bytes=1-3' } }, 206, 'ixt'],
    [origin + '/uploads/download?file_id=' + encodeURIComponent(key), {}, 200, 'fixture'],
    [origin + '/files/' + key, {}, 200, 'fixture'],
  ]) {
    const response = await fetch(url, options);
    assert.equal(response.status, status);
    const timing = /^media-open;dur=(\d+)$/.exec(response.headers.get('server-timing'));
    assert.ok(timing && Number(timing[1]) >= 20, 'storage-open latency only, with no file or user details');
    assert.equal(await response.text(), body);
  }
  assert.equal(opens, 5);
  const invalidRange = await fetch(fileUrl(key), { headers: { range: 'bytes=999-' } });
  assert.equal(invalidRange.status, 416);
  assert.equal(invalidRange.headers.get('server-timing'), null);
  await invalidRange.arrayBuffer();
  const unreferenced = await fetch(fileUrl(`attachments/${owner.id}/unreferenced.txt`));
  assert.equal(unreferenced.status, 403);
  assert.equal(unreferenced.headers.get('server-timing'), null);
  await unreferenced.arrayBuffer();
  assert.equal(opens, 6);
});

test('DM の添付は承認済みの参加者と通常のキー証明で取得できる', async (t) => {
  const { db, storage, fileUrl, session, auth } = await setup(t);
  const previous = config.dm.e2eEnabled;
  config.dm.e2eEnabled = true;
  t.after(() => { config.dm.e2eEnabled = previous; });
  const sender = await db.createUser({ name: 'sender' });
  const member = await db.createUser({ name: 'member' });
  const invited = await db.createUser({ name: 'invited' });
  const key = `attachments/${sender.id}/sample.nye`;
  await storage.uploadToId({ key, file: Buffer.from('encrypted file fixture') });
  const dm = await db.createGroupDm({ hostId: sender.id, member: [sender.id, member.id, invited.id] });
  await db.updateGroupDm(dm.id, { accepted: [sender.id, member.id] });
  await db.appendToGroupDm(dm.id, {
    id: 'msg', type: 'user', userid: sender.id,
    attachments: [{ id: key, e2e: { v: 1, kv: 1 } }],
  }, sender.id);

  const memberSession = await session(member.id);
  const version = await db.setDmKeyMaterial(member.id, {
    wrappedPrivateKey: 'fixture', salt: 'fixture', challenge: 'fixture', verifier: 'fixture',
  });
  const request = () => fetch(fileUrl(key), { headers: { ...auth(memberSession), range: 'bytes=0-8' } });
  const unproved = await request();
  assert.equal(unproved.status, 403);
  await unproved.text();
  await db.markDmProved(member.id, SessionManager.hashToken(memberSession.token), version);
  const partial = await request();
  assert.equal(partial.status, 206);
  assert.equal(partial.headers.get('cache-control'), 'private, no-store');
  assert.equal(partial.headers.get('content-type'), 'application/octet-stream');
  assert.equal(await partial.text(), 'encrypted');

  const pending = await fetch(fileUrl(key), { headers: auth(await session(invited.id)) });
  assert.equal(pending.status, 403);
  await pending.text();
  await db.createPost({ userId: sender.id, content: 'public copy', attachments: [{ id: 'copy', key }] });
  const shared = await fetch(fileUrl(key));
  assert.equal(shared.status, 200);
  await shared.arrayBuffer();
});

test('R2 の Range と HEAD は保存先で処理し、添付キーを直接公開しない', async () => {
  const adapter = new R2StorageAdapter({ bucket: 'fixture', publicDomain: 'https://assets.example.test' });
  const commands = [];
  adapter._send = async (command) => {
    commands.push(command);
    return command.constructor.name === 'HeadObjectCommand'
      ? { ContentLength: 12, ContentType: 'audio/mpeg' }
      : { Body: new Response('fixture').body, ContentLength: 7, ContentType: 'audio/mpeg', ContentRange: 'bytes 0-6/12' };
  };
  const key = 'attachments/12/audio.mp3';
  assert.equal(await adapter.getPublicUrl(key), null);
  assert.deepEqual(await adapter.openRead(key, { head: true }), { stream: null, contentType: 'audio/mpeg', length: 12 });
  const ranged = await adapter.openRead(key, { range: { start: 0, end: 6 } });
  assert.equal(ranged.contentRange, 'bytes 0-6/12');
  assert.equal(await new Response(ranged.stream).text(), 'fixture');
  assert.deepEqual(commands.map((cmd) => [cmd.constructor.name, cmd.input.Range]), [
    ['HeadObjectCommand', undefined], ['GetObjectCommand', 'bytes=0-6'],
  ]);
});

test('D1 Worker は投稿・DM・グループの添付参照を各範囲の判定に必要な情報とともに返す', async (t) => {
  const worker = (await import('../../workers/d1-proxy/src/index.js')).default;
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE posts (id INTEGER, user_id INTEGER, attachments TEXT);
    CREATE TABLE group_dms (id TEXT, member TEXT, unread TEXT, post TEXT);
    CREATE TABLE groups (id TEXT, owner_id INTEGER, visibility TEXT, icon_data TEXT, header_image TEXT, deleted_at TEXT);
  `);
  const key = 'attachments/12/photo.png';
  sqlite.prepare('INSERT INTO posts VALUES (1, 12, ?)').run(JSON.stringify([{ id: 'photo', key }]));
  sqlite.prepare('INSERT INTO group_dms VALUES (?, ?, ?, ?)').run(
    'fixture-dm', '[12,13,14]', '{"_accepted":[12,13]}',
    JSON.stringify([{ id: 'fixture-message', userid: 12, attachments: [{ id: key }] }]),
  );
  sqlite.prepare('INSERT INTO groups VALUES (?, 12, ?, ?, NULL, NULL)').run('fixture-group', 'private', key);
  const env = {
    AUTH_TOKEN: 'fixture-worker-token',
    DB: {
      prepare(sql) {
        const statement = sqlite.prepare(sql);
        return { bind(...values) { return { async all() { return { results: statement.all(...values) }; } }; } };
      },
    },
  };
  const adapter = new D1Adapter({
    workerUrl: 'https://worker.example.test',
    authToken: env.AUTH_TOKEN,
    fetch: (url, init) => worker.fetch(new Request(url, init), env, {}),
  });
  const postAndGroup = await adapter.findAttachmentReferences(key, { includeDms: false, includeGroups: true });
  assert.deepEqual(postAndGroup.posts.map((post) => [post.id, post.userId]), [[1, 12]]);
  assert.deepEqual(postAndGroup.groups.map((group) => [group.id, group.visibility]), [['fixture-group', 'private']]);
  assert.deepEqual(postAndGroup.groupDms, []);
  const dm = await adapter.findAttachmentReferences(key, { includePosts: false });
  assert.deepEqual(dm.groupDms, [{ id: 'fixture-dm', member: [12, 13, 14], accepted: [12, 13], authorIds: [12] }]);
  assert.deepEqual(dm.posts, []);
});

test('同じ保存先にあるプロフィール画像とグループ画像は指定元の権限に従う', async (t) => {
  const { db, storage, fileUrl, session, auth } = await setup(t);
  const owner = await db.createUser({ name: 'owner' });
  const member = await db.createUser({ name: 'member' });
  const profile = `attachments/${owner.id}/profile.png`;
  const banner = `attachments/${owner.id}/banner.png`;
  for (const key of [profile, banner]) await storage.uploadToId({ key, file: Buffer.from('image fixture') });
  await db.updateUserProfile(owner.id, { icon_data: profile });
  const group = await db.createGroup({ id: 'group-demo', ownerId: owner.id, name: 'group', visibility: 'private', headerImage: banner });
  await db.createGroupMembership({ groupId: group.id, userId: member.id, status: 'active' });
  const response = await fetch(fileUrl(profile));
  assert.equal(response.status, 200);
  await response.text();
  const guest = await fetch(fileUrl(banner));
  assert.equal(guest.status, 403);
  await guest.text();
  const permitted = await fetch(fileUrl(banner), { headers: auth(await session(member.id)) });
  assert.equal(permitted.status, 200);
  assert.equal(permitted.headers.get('cache-control'), 'private, no-store');
  await permitted.text();
});

test('ストレージ画面はローカルを容量の正とし、R2 の後続ページと同名ファイルを既存の規則でまとめる', async (t) => {
  const { app, db, storage, origin, session, auth } = await setup(t);
  const owner = await db.createUser({ name: 'inventory-owner' });
  const folder = `attachments/${owner.id}`;
  const key = `${folder}/local.bin`;
  await storage.uploadToId({ key, file: Buffer.from('local bytes') });
  const remote = Object.create(R2StorageAdapter.prototype);
  const calls = [];
  remote.bucket = 'fixture';
  remote._send = async ({ input }) => {
    calls.push(input.ContinuationToken || 'first');
    assert.equal(input.Prefix, folder + '/');
    if (!input.ContinuationToken) {
      return { Contents: [{ Key: key, Size: 999, LastModified: '2099-01-01' }], IsTruncated: true, NextContinuationToken: 'more' };
    }
    return { Contents: [{ Key: folder + '/remote.bin', Size: 400, LastModified: '2000-01-01' }] };
  };
  app.locals.storageAdapter = new CompositeStorageAdapter({ primary: storage, fallback: remote });
  const response = await fetch(origin + '/uploads/storage', { headers: auth(await session(owner.id)) });
  assert.equal(response.status, 200);
  const { used_bytes, files } = await response.json();
  assert.equal(used_bytes, 11);
  assert.deepEqual(files.map(f => [f.id, f.size]), [[key, 11], [folder + '/remote.bin', 400]]);
  assert.deepEqual(calls, ['first', 'more']);
});

test('D1 custody records only future group and DM ownership changes, in the same transaction', async (t) => {
  const { readFile } = require('node:fs/promises');
  const worker = (await import('../../workers/d1-proxy/src/index.js')).default;
  const sqlite = new DatabaseSync(':memory:');
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE groups (id TEXT PRIMARY KEY, owner_id INTEGER, visibility TEXT, icon_data TEXT, header_image TEXT, deleted_at TEXT);
    CREATE TABLE group_dms (id TEXT PRIMARY KEY, host_id INTEGER, member TEXT, unread TEXT, icon_data TEXT);
    INSERT INTO groups VALUES ('fixture', 10, 'private', 'attachments/10/group.png', 'attachments/99/no.png', NULL);
    INSERT INTO group_dms VALUES ('fixture-dm', 10, '[10,11,12]', '{"_accepted":[10,11]}', 'attachments/10/dm.png');
  `);
  sqlite.exec(await readFile(path.resolve(__dirname, '../../workers/d1-proxy/migrations/0071_designated_file_custody.sql'), 'utf8'));
  const env = {
    AUTH_TOKEN: 'fixture-custody-token',
    DB: {
      prepare(sql) {
        const stmt = sqlite.prepare(sql);
        return { bind(...values) { return {
          async all() { return { results: stmt.all(...values) }; },
          async first() { return stmt.get(...values) ?? null; },
        }; } };
      },
    },
  };
  const db = new D1Adapter({ workerUrl: 'https://worker.example.test', authToken: env.AUTH_TOKEN,
    fetch: (url, init) => worker.fetch(new Request(url, init), env, {}) });
  const group = 'attachments/10/group.png', dm = 'attachments/10/dm.png';
  await db._assertDesignatedImageCustody();
  assert.equal(await db.hasDesignatedImageCustody([group, dm]), false);
  sqlite.exec('BEGIN; UPDATE groups SET owner_id = 11; UPDATE group_dms SET host_id = 11; ROLLBACK;');
  assert.equal(await db.hasDesignatedImageCustody([group, dm]), false);
  sqlite.exec(`UPDATE groups SET owner_id = 11;
     UPDATE group_dms SET host_id = 11, member = '[11,12]', unread = '{"_accepted":[11]}';`);
  assert.deepEqual((await db.findDesignatedImageCustody(group)).groups, [{ id: 'fixture', ownerId: 11, visibility: 'private' }]);
  assert.deepEqual((await db.findDesignatedImageCustody(dm)).groupDms, [{ member: [11,12], accepted: [11], authorIds: [11] }]);
  assert.equal(await db.hasDesignatedImageCustody(['attachments/99/no.png']), false);
  assert.equal(await db.hasDesignatedImageCustody([group, dm]), true);
  sqlite.exec('UPDATE groups SET owner_id = 12; UPDATE group_dms SET host_id = 12;');
  assert.equal((await db.findDesignatedImageCustody(group)).groups[0].ownerId, 12);
  assert.deepEqual((await db.findDesignatedImageCustody(dm)).groupDms[0].authorIds, [12]);
  sqlite.exec("UPDATE groups SET icon_data = 'attachments/12/new.png'; UPDATE group_dms SET icon_data = NULL;");
  assert.equal(await db.hasDesignatedImageCustody([group, dm]), false);
});

test('a transferred private group image keeps its bytes and is replaced via the resource, not the old upload path', async (t) => {
  const { db, storage, origin, fileUrl, session, auth } = await setup(t);
  const old = await db.createUser({ name: 'previous' });
  const next = await db.createUser({ name: 'successor' });
  const key = `attachments/${old.id}/group.png`;
  const replacement = `attachments/${next.id}/next.png`;
  await storage.uploadToId({ key, file: Buffer.from('original image fixture') });
  await storage.uploadToId({ key: replacement, file: Buffer.from('replacement fixture') });
  const g = await db.createGroup({ id: 'future-transfer', ownerId: old.id, name: 'fixture', visibility: 'private', iconData: key });
  const oldAuth = auth(await session(old.id));
  const nextAuth = auth(await session(next.id));
  await db.transferGroupOwnership(g.id, next.id);
  assert.equal((await fetch(fileUrl(key), { headers: oldAuth })).status, 403);
  assert.equal(await (await fetch(fileUrl(key), { headers: nextAuth })).text(), 'original image fixture');
  const json = { ...oldAuth, 'content-type': 'application/json' };
  const operations = [
    ['/uploads/prepare', { method: 'POST', headers: json, body: JSON.stringify({ fileName: 'group.png', replaceId: key }) }],
    [`/uploads/${key}`, { method: 'PUT', headers: { ...oldAuth, 'content-type': 'application/octet-stream' }, body: 'updated fixture' }],
    ['/uploads/', { method: 'DELETE', headers: json, body: JSON.stringify({ fileIds: [key] }) }],
  ];
  for (const [path, options] of operations) assert.equal((await fetch(origin + path, options)).status, 409);
  assert.equal(await (await fetch(fileUrl(key), { headers: nextAuth })).text(), 'original image fixture');
  await db.updateGroup(g.id, { iconData: replacement });
  assert.equal(await (await fetch(fileUrl(replacement), { headers: nextAuth })).text(), 'replacement fixture');
  assert.equal((await fetch(fileUrl(key), { headers: nextAuth })).status, 403);
});

test('ストレージ一覧の1000件以降も主ストレージの所有分を優先し、古い複製を混ぜない', async t => {
  const { app, db, storage, origin, session, auth } = await setup(t);
  const owner = await db.createUser({ name: 'inventory-owner' });
  const folder = 'attachments/' + owner.id;
  const localKey = folder + '/local.bin';
  await storage.uploadToId({ key: localKey, file: Buffer.alloc(7) });
  const remote = new R2StorageAdapter({ bucket: 'fixture', inventoryCacheTtlMs: 60000 });
  const objects = Array.from({ length: 6203 }, (_, i) => ({
    Key: folder + '/' + i + '.bin', Size: 9, LastModified: new Date(Date.UTC(2020, 0, 1) + i * 1000),
  }));
  objects.push({ Key: localKey, Size: 99, LastModified: new Date('2099-01-01') });
  const calls = [];
  remote._send = async ({ input }) => {
    assert.equal(input.Prefix, folder + '/');
    const i = Number(input.ContinuationToken || 0);
    calls.push(i);
    return { Contents: objects.slice(i * 1000, (i + 1) * 1000), IsTruncated: (i+1)*1000 < objects.length,
      NextContinuationToken: String(i + 1) };
  };
  app.locals.storageAdapter = new CompositeStorageAdapter({ primary: storage, fallback: remote });
  const headers = auth(await session(owner.id));
  async function getPage(offset) {
    const response = await fetch(origin + '/uploads/storage?limit=3&offset=' + offset, { headers });
    assert.equal(response.status, 200);
    return response.json();
  }
  const later = await getPage(4500);
  assert.equal(later.used_bytes, 7);
  assert.equal(later.total_files, 5000);
  assert.deepEqual(later.files.map(file => file.id), [1703, 1702, 1701].map(id => folder + '/' + id + '.bin'));
  const first = await getPage(0);
  assert.equal(first.files[0].id, localKey);
  assert.equal(first.files[0].size, 7);
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 6]);
});
