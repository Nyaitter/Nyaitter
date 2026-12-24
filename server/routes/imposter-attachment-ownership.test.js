'use strict';

// インポスター（親アカウントが所有する別アカウント）とストレージプール:
// - 自分のフォルダのファイルは従来どおり同じキーで差し替えられる。
// - インポスターのプロフィール画像が親アカウントのフォルダのファイルを指している
//   場合でも、差し替えは新しい保存先を自分のフォルダに発行して成功する
//   （親のファイルは上書きしない）。
// - プール内の画像はプロフィール画像として指定・公開表示できる。
// - 無関係な第三者のキー差し替え・上書き・削除・参照・アイコン指定は拒否される。

const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const LocalStorageAdapter = require('../adapters/storage/local/LocalStorageAdapter');
const SessionManager = require('../services/auth/SessionManager');
const {
  resolveAttachmentOwnerIds,
  isAttachmentKeyOwnedBy,
  isDirectUploadKeyOwnedBy,
} = require('../utils/attachmentOwnership');
const { validateAttachmentReferences } = require('../utils/attachments');
const { isAcceptableDesignatedImageValue } = require('../utils/designatedImage');
const uploads = require('./uploads');
const usersRouter = require('./users');
const dmRouter = require('./dm');

// キーコード証明のゲートは DM 以外の権限テストの対象外なので無効化する。
config.dm.e2eEnabled = false;

async function setup(t) {
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'nyaitter-imposter-own-'));
  const storage = new LocalStorageAdapter({ uploadDir, publicEndpoint: '/files' });
  const db = new InMemoryAdapter();
  const app = express();
  app.use(express.json({ limit: '5mb' }));
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
  app.use('/uploads', uploads);
  app.use('/users', usersRouter);
  app.use('/dm', dmRouter);
  const server = await new Promise((resolve) => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(async () => {
    server.closeAllConnections();
    await new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
    await rm(uploadDir, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const session = (id) => new SessionManager({ dbAdapter: db }).createSession(id, {});
  const auth = (value) => ({ authorization: `Bearer ${value.token}`, 'content-type': 'application/json' });
  return { db, storage, origin, session, auth };
}

async function createPoolUsers(db) {
  const parent = await db.createUser({ name: 'parent' });
  const imposter = await db.createUser({
    name: 'imposter',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [] } },
  });
  const sibling = await db.createUser({
    name: 'sibling',
    auth_provider: 'imposter',
    settings: { imposter: { parent_id: parent.id, members: [] } },
  });
  const outsider = await db.createUser({ name: 'outsider' });
  return { parent, imposter, sibling, outsider };
}

const keyOf = (userId, name = 'upload.webp') => `attachments/${userId}/${name}`;

test('ストレージプールの所有者 ID は親と所有インポスターで共有され、第三者には広がらない', async () => {
  const db = new InMemoryAdapter();
  const { parent, imposter, sibling, outsider } = await createPoolUsers(db);

  const parentPool = await resolveAttachmentOwnerIds(db, parent.id);
  const imposterPool = await resolveAttachmentOwnerIds(db, imposter.id);
  const outsiderPool = await resolveAttachmentOwnerIds(db, outsider.id);

  assert.deepEqual([...parentPool].sort(), [parent.id, imposter.id, sibling.id].sort());
  assert.deepEqual([...imposterPool].sort(), [...parentPool].sort());
  assert.deepEqual(outsiderPool, [outsider.id]);

  const parentKey = keyOf(parent.id);
  assert.equal(isAttachmentKeyOwnedBy(parentKey, imposterPool), true);
  assert.equal(isDirectUploadKeyOwnedBy(parentKey, imposterPool), true);
  assert.equal(isAttachmentKeyOwnedBy(parentKey, outsiderPool), false);
  assert.equal(isDirectUploadKeyOwnedBy(parentKey, outsiderPool), false);
  // 単一 ID を渡す従来の呼び方もそのまま使える。
  assert.equal(isAttachmentKeyOwnedBy(parentKey, parent.id), true);
  assert.equal(isAttachmentKeyOwnedBy(parentKey, outsider.id), false);
});

test('prepare: 本人とインポスター自身のフォルダの差し替えは同じキーのまま成功する', async (t) => {
  const { db, origin, session, auth } = await setup(t);
  const { parent, imposter } = await createPoolUsers(db);
  const json = auth(await session(imposter.id));

  const ownKey = keyOf(imposter.id);
  const own = await fetch(`${origin}/uploads/prepare`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ fileName: 'upload.png', contentType: 'image/png', replaceId: ownKey }),
  });
  assert.equal(own.status, 200);
  const ownBody = await own.json();
  assert.equal(ownBody.key, ownKey);
  assert.equal(ownBody.replaced, true);

  const parentJson = auth(await session(parent.id));
  const parentKey = keyOf(parent.id);
  const asParent = await fetch(`${origin}/uploads/prepare`, {
    method: 'POST', headers: parentJson,
    body: JSON.stringify({ fileName: 'upload.png', contentType: 'image/png', replaceId: parentKey }),
  });
  assert.equal(asParent.status, 200);
  assert.equal((await asParent.json()).key, parentKey);
});

test('prepare: インポスターが親アカウントのフォルダの画像を差し替えると自分のフォルダに新キーが発行される', async (t) => {
  const { db, storage, origin, session, auth } = await setup(t);
  const { parent, imposter, sibling } = await createPoolUsers(db);
  const parentKey = keyOf(parent.id, 'header.webp');
  await storage.uploadToId({ key: parentKey, file: Buffer.from('parent-original'), contentType: 'image/webp' });
  await db.updateUserProfile(parent.id, { header_image: parentKey });
  await db.updateUserProfile(imposter.id, { header_image: parentKey });

  const json = auth(await session(imposter.id));
  const res = await fetch(`${origin}/uploads/prepare`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ fileName: 'upload.png', contentType: 'image/png', replaceId: parentKey }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  const prepared = await res.json();
  assert.equal(prepared.replaced, undefined);
  assert.match(prepared.key, new RegExp(`^attachments/${imposter.id}/`));
  assert.notEqual(prepared.key, parentKey);

  // 新キーへアップロードすると成功し、親のファイルは書き換わらない。
  const put = await fetch(`${origin}/uploads/${prepared.key}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${(await session(imposter.id)).token}`, 'content-type': 'image/webp' },
    body: Buffer.from('imposter-new'),
  });
  assert.equal(put.status, 200, await put.clone().text());
  assert.equal(Buffer.from(await storage.read(parentKey).then((f) => f.buffer)).toString(), 'parent-original');

  // 兄弟インポスターのフォルダの画像も同様に自分のフォルダへ新キーが発行される。
  const siblingKey = keyOf(sibling.id, 'icon.webp');
  const fromSibling = await fetch(`${origin}/uploads/prepare`, {
    method: 'POST', headers: json,
    body: JSON.stringify({ fileName: 'upload.png', contentType: 'image/png', replaceId: siblingKey }),
  });
  assert.equal(fromSibling.status, 200);
  assert.match((await fromSibling.json()).key, new RegExp(`^attachments/${imposter.id}/`));
});

test('prepare: 無関係な第三者の replaceId は改ざんしても 403 で拒否される', async (t) => {
  const { db, origin, session, auth } = await setup(t);
  const { parent, imposter, outsider } = await createPoolUsers(db);
  const json = auth(await session(outsider.id));
  for (const replaceId of [
    keyOf(parent.id),
    keyOf(imposter.id),
    'attachments/999999/upload.webp',
    '../attachments/1/upload.webp',
    'attachments/1/../../etc/passwd',
  ]) {
    const res = await fetch(`${origin}/uploads/prepare`, {
      method: 'POST', headers: json,
      body: JSON.stringify({ fileName: 'upload.png', contentType: 'image/png', replaceId }),
    });
    assert.ok([400, 403].includes(res.status), `${replaceId} -> ${res.status}`);
  }
});

test('PUT /uploads/:key はプールの別アカウントのファイルを上書きできない', async (t) => {
  const { db, storage, origin, session, auth } = await setup(t);
  const { parent, imposter, outsider } = await createPoolUsers(db);
  const parentKey = keyOf(parent.id, 'header.webp');
  await storage.uploadToId({ key: parentKey, file: Buffer.from('parent-original'), contentType: 'image/webp' });

  const imposterToken = (await session(imposter.id)).token;
  const directOverwrite = await fetch(`${origin}/uploads/${parentKey}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${imposterToken}`, 'content-type': 'image/webp' },
    body: Buffer.from('should-not-write'),
  });
  assert.equal(directOverwrite.status, 403);
  assert.equal(Buffer.from(await storage.read(parentKey).then((f) => f.buffer)).toString(), 'parent-original');

  const outsiderOverwrite = await fetch(`${origin}/uploads/${parentKey}`, {
    method: 'PUT',
    headers: { authorization: `Bearer ${(await session(outsider.id)).token}`, 'content-type': 'image/webp' },
    body: Buffer.from('should-not-write'),
  });
  assert.equal(outsiderOverwrite.status, 403);
});

test('DELETE /uploads は自分のファイルだけ削除でき、プールの別アカウントのファイルは消さない', async (t) => {
  const { db, storage, origin, session, auth } = await setup(t);
  const { parent, imposter, outsider } = await createPoolUsers(db);
  const parentKey = keyOf(parent.id, 'header.webp');
  const imposterKey = keyOf(imposter.id, 'icon.webp');
  await storage.uploadToId({ key: parentKey, file: Buffer.from('parent-original'), contentType: 'image/webp' });
  await storage.uploadToId({ key: imposterKey, file: Buffer.from('imposter-icon'), contentType: 'image/webp' });

  const imposterJson = auth(await session(imposter.id));
  const sharedDelete = await fetch(`${origin}/uploads/`, {
    method: 'DELETE', headers: imposterJson, body: JSON.stringify({ fileIds: [parentKey] }),
  });
  assert.equal(sharedDelete.status, 403);
  assert.ok(await storage.read(parentKey));

  const outsiderJson = auth(await session(outsider.id));
  const outsiderDelete = await fetch(`${origin}/uploads/`, {
    method: 'DELETE', headers: outsiderJson, body: JSON.stringify({ fileIds: [imposterKey] }),
  });
  assert.equal(outsiderDelete.status, 403);

  const ownDelete = await fetch(`${origin}/uploads/`, {
    method: 'DELETE', headers: imposterJson, body: JSON.stringify({ fileIds: [imposterKey] }),
  });
  assert.equal(ownDelete.status, 200, await ownDelete.clone().text());
  await assert.rejects(() => storage.read(imposterKey));
});

test('プロフィール更新: インポスターはプール内の画像を指定できるが第三者の画像は指定できない', async (t) => {
  const { db, origin, session, auth } = await setup(t);
  const { parent, imposter, outsider } = await createPoolUsers(db);
  const parentKey = keyOf(parent.id, 'shared.webp');
  const ownImposterKey = keyOf(imposter.id, 'icon.webp');
  const outsiderKey = keyOf(outsider.id, 'secret.webp');

  const imposterJson = auth(await session(imposter.id));
  const setPoolHeader = await fetch(`${origin}/users/me`, {
    method: 'PUT', headers: imposterJson,
    body: JSON.stringify({ header_image: parentKey }),
  });
  assert.equal(setPoolHeader.status, 200, await setPoolHeader.clone().text());

  const setOwnIcon = await fetch(`${origin}/users/me`, {
    method: 'PUT', headers: imposterJson,
    body: JSON.stringify({ icon_data: ownImposterKey }),
  });
  assert.equal(setOwnIcon.status, 200, await setOwnIcon.clone().text());

  const setOutsiderIcon = await fetch(`${origin}/users/me`, {
    method: 'PUT', headers: imposterJson,
    body: JSON.stringify({ icon_data: outsiderKey }),
  });
  assert.equal(setOutsiderIcon.status, 400);

  const outsiderJson = auth(await session(outsider.id));
  const stealImposterIcon = await fetch(`${origin}/users/me`, {
    method: 'PUT', headers: outsiderJson,
    body: JSON.stringify({ icon_data: ownImposterKey }),
  });
  assert.equal(stealImposterIcon.status, 400);
});

test('プールの親フォルダにあるインポスターのプロフィール画像は公開取得・アイコン配信できる', async (t) => {
  const { db, storage, origin, session, auth } = await setup(t);
  const { parent, imposter, outsider } = await createPoolUsers(db);
  const sharedIconKey = keyOf(parent.id, 'shared-icon.webp');
  const outsiderIconKey = keyOf(outsider.id, 'outsider-icon.webp');
  await storage.uploadToId({ key: sharedIconKey, file: Buffer.from('imposter-icon-bytes'), contentType: 'image/webp' });
  await storage.uploadToId({ key: outsiderIconKey, file: Buffer.from('outsider-icon-bytes'), contentType: 'image/webp' });
  await db.updateUserProfile(parent.id, { icon_data: keyOf(parent.id, 'parent-own.webp') });
  await db.updateUserProfile(imposter.id, { icon_data: sharedIconKey });
  await db.updateUserProfile(outsider.id, { icon_data: outsiderIconKey });

  const anonymous = await fetch(`${origin}/uploads/file?file_id=${encodeURIComponent(sharedIconKey)}`);
  assert.equal(anonymous.status, 200, await anonymous.clone().text());
  assert.equal(Buffer.from(await anonymous.arrayBuffer()).toString(), 'imposter-icon-bytes');

  // アイコン配信ルートも既定アイコンへフォールバックしない。
  const iconRoute = await fetch(`${origin}/users/${imposter.id}/icon`, { redirect: 'manual' });
  assert.ok(!(iconRoute.status === 302 && String(iconRoute.headers.get('location') || '').includes('neko.svg')),
    `unexpected redirect: ${iconRoute.headers.get('location')}`);

  // 第三者アイコンは依然としてインポスターのものとして扱われない（第三者自身のもの）。
  const outsiderFile = await fetch(`${origin}/uploads/file?file_id=${encodeURIComponent(outsiderIconKey)}`);
  assert.equal(outsiderFile.status, 200);
  // 誰のプロフィールにも使われていないプール外のファイルは匿名取得できない。
  const unreferenced = keyOf(outsider.id, 'unused.webp');
  await storage.uploadToId({ key: unreferenced, file: Buffer.from('secret'), contentType: 'image/webp' });
  const denied = await fetch(`${origin}/uploads/file?file_id=${encodeURIComponent(unreferenced)}`);
  assert.equal(denied.status, 403);
});

test('プール内のファイルは投稿・DM・指定画像の参照として使え、第三者のファイルは拒否される', async (t) => {
  const { db, storage, origin, session, auth } = await setup(t);
  const { parent, imposter, outsider } = await createPoolUsers(db);
  const parentKey = keyOf(parent.id, 'pool.webp');
  const outsiderKey = keyOf(outsider.id, 'other.webp');
  await storage.uploadToId({ key: parentKey, file: Buffer.from('pool'), contentType: 'image/webp' });
  await storage.uploadToId({ key: outsiderKey, file: Buffer.from('other'), contentType: 'image/webp' });

  const imposterOwnerIds = await resolveAttachmentOwnerIds(db, imposter.id);
  const outsiderOwnerIds = await resolveAttachmentOwnerIds(db, outsider.id);
  assert.doesNotThrow(() => validateAttachmentReferences([{ key: parentKey }], imposterOwnerIds));
  assert.throws(() => validateAttachmentReferences([{ key: parentKey }], outsiderOwnerIds));
  assert.equal(isAcceptableDesignatedImageValue(parentKey, imposterOwnerIds), true);
  assert.equal(isAcceptableDesignatedImageValue(parentKey, outsiderOwnerIds), false);

  // DM: インポスターは親フォルダの添付を参照でき、第三者は拒否される。
  const dm = await db.createGroupDm({
    hostId: parent.id, member: [parent.id, imposter.id], accepted: [parent.id, imposter.id], title: '',
  });
  const sendAs = (user, key) => fetch(`${origin}/dm/${dm.id}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${user.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ message: { content: '', attachments: [{ id: key, type: 'image', key }] } }),
  });
  const imposterSession = await session(imposter.id);
  const allowed = await sendAs(imposterSession, parentKey);
  assert.equal(allowed.status, 201, await allowed.clone().text());

  const outsiderSession = await session(outsider.id);
  const outsiderDm = await db.createGroupDm({
    hostId: parent.id, member: [parent.id, outsider.id], accepted: [parent.id, outsider.id], title: '',
  });
  const denied = await fetch(`${origin}/dm/${outsiderDm.id}/messages`, {
    method: 'POST',
    headers: { authorization: `Bearer ${outsiderSession.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ message: { content: '', attachments: [{ id: parentKey, type: 'image', key: parentKey }] } }),
  });
  assert.equal(denied.status, 400);
});
