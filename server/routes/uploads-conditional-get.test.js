'use strict';

const assert = require('node:assert/strict');
const { mkdtemp, rm, utimes } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const LocalStorageAdapter = require('../adapters/storage/local/LocalStorageAdapter');
const SessionManager = require('../services/auth/SessionManager');
const uploads = require('./uploads');

async function setup(t) {
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'nyaitter-cond-'));
  const storage = new LocalStorageAdapter({ uploadDir });
  const db = new InMemoryAdapter();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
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
  return {
    db,
    storage,
    uploadDir,
    fileUrl: (key) => `${origin}/uploads/file?file_id=${encodeURIComponent(key)}`,
  };
}

function filePathFor(uploadDir, key) {
  return path.join(uploadDir, ...key.split('/'));
}

test('同じ添付の再取得は検証子が一致すれば本文を送らず304を返す', async (t) => {
  const { db, storage, fileUrl } = await setup(t);
  const owner = await db.createUser({ name: 'owner' });
  const key = `attachments/${owner.id}/photo.png`;
  await storage.uploadToId({ key, file: Buffer.from('fixture image body') });
  await db.createPost({ userId: owner.id, content: 'public post', attachments: [{ key }] });

  const first = await fetch(fileUrl(key));
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.ok(etag && etag.startsWith('"'), 'strong ETag from size and mtime');
  const lastModified = first.headers.get('last-modified');
  assert.ok(lastModified);
  assert.equal(first.headers.get('cache-control'), 'public, no-cache, must-revalidate');
  assert.equal(await first.text(), 'fixture image body');

  const again = await fetch(fileUrl(key), { headers: { 'if-none-match': etag } });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get('etag'), etag);
  assert.equal(again.headers.get('cache-control'), 'public, no-cache, must-revalidate');
  assert.equal(await again.text(), '');

  const weak = await fetch(fileUrl(key), { headers: { 'if-none-match': `W/${etag}` } });
  assert.equal(weak.status, 304);
  await weak.text();

  const other = await fetch(fileUrl(key), { headers: { 'if-none-match': '"something-else"' } });
  assert.equal(other.status, 200);
  assert.equal(await other.text(), 'fixture image body');

  const head = await fetch(fileUrl(key), { method: 'HEAD', headers: { 'if-none-match': etag } });
  assert.equal(head.status, 304);
  assert.equal(head.headers.get('etag'), etag);

  const ranged = await fetch(fileUrl(key), { headers: { range: 'bytes=0-6', 'if-none-match': etag } });
  assert.equal(ranged.status, 304);
  await ranged.text();
});

test('更新時刻より古い/同じ If-Modified-Since は304、更新後は新しいETagで200', async (t) => {
  const { db, storage, uploadDir, fileUrl } = await setup(t);
  const owner = await db.createUser({ name: 'owner' });
  const key = `attachments/${owner.id}/note.txt`;
  await storage.uploadToId({ key, file: Buffer.from('v1') });
  await db.createPost({ userId: owner.id, content: 'public post', attachments: [{ key }] });

  const base = new Date('2026-12-01T00:00:00Z');
  await utimes(filePathFor(uploadDir, key), base, base);

  const first = await fetch(fileUrl(key));
  assert.equal(first.status, 200);
  const etag = first.headers.get('etag');
  assert.equal(first.headers.get('last-modified'), base.toUTCString());
  await first.text();

  const same = await fetch(fileUrl(key), { headers: { 'if-modified-since': base.toUTCString() } });
  assert.equal(same.status, 304);
  await same.text();

  const older = await fetch(fileUrl(key), { headers: { 'if-modified-since': new Date(base.getTime() - 1000).toUTCString() } });
  assert.equal(older.status, 200);
  assert.equal(await older.text(), 'v1');

  await storage.uploadToId({ key, file: Buffer.from('v2 updated') });
  const newer = new Date(base.getTime() + 60_000);
  await utimes(filePathFor(uploadDir, key), newer, newer);

  const replaced = await fetch(fileUrl(key), { headers: { 'if-none-match': etag } });
  assert.equal(replaced.status, 200);
  assert.notEqual(replaced.headers.get('etag'), etag);
  assert.equal(await replaced.text(), 'v2 updated');
});

test('閲覧できなくなった添付は検証子が一致しても304にせず拒否する', async (t) => {
  const { db, storage, fileUrl } = await setup(t);
  const owner = await db.createUser({ name: 'owner' });
  const key = `attachments/${owner.id}/hidden.png`;
  await storage.uploadToId({ key, file: Buffer.from('fixture') });
  const post = await db.createPost({ userId: owner.id, content: 'public post', attachments: [{ key }] });

  const first = await fetch(fileUrl(key));
  const etag = first.headers.get('etag');
  await first.text();
  await db.updatePost(post.id, { lock: true });

  const locked = await fetch(fileUrl(key), { headers: { 'if-none-match': etag } });
  assert.equal(locked.status, 403);
  await locked.text();
});

test('ゲスト閲覧を制限していても公開添付の認証済み取得は再検証付きで本人用キャッシュに保存できる', async (t) => {
  const previous = config.server.guestBrowsingDisabled;
  config.server.guestBrowsingDisabled = true;
  t.after(() => { config.server.guestBrowsingDisabled = previous; });
  const { db, storage, fileUrl } = await setup(t);
  const owner = await db.createUser({ name: 'owner' });
  const viewer = await db.createUser({ name: 'viewer' });
  const key = `attachments/${owner.id}/public.png`;
  await storage.uploadToId({ key, file: Buffer.from('public image body') });
  const post = await db.createPost({ userId: owner.id, content: 'public post', attachments: [{ key }] });
  const token = (await new SessionManager({ dbAdapter: db }).createSession(viewer.id, {})).token;
  const headers = { cookie: `nyaitter_session=${token}` };

  const first = await fetch(fileUrl(key), { headers });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-cache, must-revalidate');
  const etag = first.headers.get('etag');
  assert.ok(etag);
  assert.equal(await first.text(), 'public image body');

  const again = await fetch(fileUrl(key), { headers: { ...headers, 'if-none-match': etag } });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get('cache-control'), 'private, no-cache, must-revalidate');
  assert.equal(await again.text(), '');

  // 非公開になったら保存済みの本文は使わせない。
  await db.updatePost(post.id, { lock: true });
  const locked = await fetch(fileUrl(key), { headers: { ...headers, 'if-none-match': etag } });
  assert.equal(locked.status, 403);
  assert.equal(locked.headers.get('cache-control'), 'private, no-store');
  await locked.text();
});

test('DM や限定グループの添付は検証子があっても no-store のままにする', async (t) => {
  const { db, storage, fileUrl } = await setup(t);
  const owner = await db.createUser({ name: 'owner' });
  const member = await db.createUser({ name: 'member' });
  const banner = `attachments/${owner.id}/group-banner.png`;
  await storage.uploadToId({ key: banner, file: Buffer.from('group banner') });
  const group = await db.createGroup({ id: 'group-private', ownerId: owner.id, name: 'group', visibility: 'private', headerImage: banner });
  await db.createGroupMembership({ groupId: group.id, userId: member.id, status: 'active' });
  const token = (await new SessionManager({ dbAdapter: db }).createSession(member.id, {})).token;
  const headers = { cookie: `nyaitter_session=${token}` };

  const first = await fetch(fileUrl(banner), { headers });
  assert.equal(first.status, 200);
  assert.equal(first.headers.get('cache-control'), 'private, no-store');
  const etag = first.headers.get('etag');
  await first.text();

  const again = await fetch(fileUrl(banner), { headers: { ...headers, 'if-none-match': etag } });
  assert.equal(again.status, 304);
  assert.equal(again.headers.get('cache-control'), 'private, no-store');
  await again.text();
});

test('同一添付の複数参照で投稿著者を一括取得し、公開・本人・範囲外の判定を維持する', async () => {
  const { authorizeAttachmentAccess } = require('../utils/attachmentAccess');
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'viewer' });
  const key = 'attachments/' + viewer.id + '/multi.png';
  const posts = [];
  const authors = [];
  for (let i = 0; i < 10; i++) {
    const author = await db.createUser({name: 'author-' + i});
    authors.push(author);
    db.users.get(author.id).settings = {lock: true};
    const post = await db.createPost({userId: author.id, content: 'limited', attachments: [{id: key}]});
    posts.push(post);
  }
  db.findAttachmentReferences = async (_, {includePosts = true} = {}) => ({posts: includePosts ? posts : [], groups: [], groupDms: []});
  db.findDesignatedImageCustody = async () => ({groups: [], groupDms: []});
  let batches = 0;
  const read = db.getPostAuthorsByIds.bind(db);
  db.getPostAuthorsByIds = async ids => { batches++; return read(ids); };
  const principal = {id: viewer.id, tokenType: 'session', visibilityUser: await db.getUserById(viewer.id)};
  assert.equal((await authorizeAttachmentAccess(db, key, null)).allowed, false);
  assert.equal(batches, 1);
  batches = 0;
  assert.equal((await authorizeAttachmentAccess(db, key, principal)).allowed, false);
  assert.equal(batches, 1);
  await db.toggleFollow(viewer.id, authors[9].id);
  await db.toggleFollow(authors[9].id, viewer.id);
  batches = 0;
  const shared = await authorizeAttachmentAccess(db, key, principal);
  assert.equal(shared.allowed, true);
  assert.equal(shared.isPublic, false);
  assert.equal(batches, 1);
  await db.toggleFollow(viewer.id, authors[9].id);
  assert.equal((await authorizeAttachmentAccess(db, key, principal)).allowed, false);
});
