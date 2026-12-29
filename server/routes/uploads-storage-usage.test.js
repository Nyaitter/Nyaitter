'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const LocalStorageAdapter = require('../adapters/storage/local/LocalStorageAdapter');
const SessionManager = require('../services/auth/SessionManager');
const BotTokenManager = require('../services/auth/BotTokenManager');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const uploads = require('./uploads');

async function setup(t, { scoped = false } = {}) {
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'nyaitter-storage-'));
  const storage = new LocalStorageAdapter({ uploadDir, publicEndpoint: '/files' });
  const db = new InMemoryAdapter();
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = storage;
  if (scoped) app.use('/uploads', require('../middleware/appScopeGuard').createAppScopeGuard('uploads'));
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
  const session = (id) => new SessionManager({ dbAdapter: db }).createSession(id, {});
  const cookieAuth = (value) => ({ cookie: `nyaitter_session=${value.token}` });
  const bearerAuth = (token) => ({ authorization: `Bearer ${token}` });
  return { db, storage, origin, session, cookieAuth, bearerAuth };
}

async function uploadFile(origin, headers, fileName, content = 'fixture') {
  const response = await fetch(origin + '/uploads', {
    method: 'POST',
    headers: { ...headers, 'content-type': 'application/json' },
    body: JSON.stringify({
      file: Buffer.from(content).toString('base64'),
      fileName,
      contentType: 'text/plain',
    }),
  });
  assert.equal(response.status, 200);
  return response.json();
}

test('ストレージ画面は保存したアプリごとにタブとファイルの出どころを返す', async (t) => {
  const { db, origin, session, cookieAuth, bearerAuth } = await setup(t);
  const owner = await db.createUser({ name: 'storage-owner' });
  const sessionToken = (await session(owner.id)).token;
  const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(owner.id, { name: '投稿Bot' });
  const appTokenId = 'appgrant1';
  const appRawToken = 'appsecret1';
  await db.createAuthorizedApp(
    owner.id,
    'app-storage',
    crypto.createHash('sha256').update('app-storage-token').digest('hex'),
    'ストレージ連携アプリ',
    null,
    ['profile:read', 'storage:access'],
    appTokenId,
    crypto.createHash('sha256').update(appRawToken).digest('hex'),
  );
  const appToken = `nyauth_${appTokenId}_${appRawToken}`;
  await db.createAuthorizedApp(
    owner.id,
    'app-readonly',
    crypto.createHash('sha256').update('readonly-token').digest('hex'),
    '閲覧だけのアプリ',
    null,
    ['profile:read'],
  );

  const sessionFile = await uploadFile(origin, cookieAuth({ token: sessionToken }), 'from-nyaitter.txt');
  const botFile = await uploadFile(origin, bearerAuth(bot.token), 'from-bot.txt');
  const appFile = await uploadFile(origin, bearerAuth(appToken), 'from-app.txt');

  const listResponse = await fetch(origin + '/uploads/storage', { headers: cookieAuth({ token: sessionToken }) });
  assert.equal(listResponse.status, 200);
  const payload = await listResponse.json();
  assert.equal(payload.app, 'all');
  assert.equal(payload.total_files, 3);
  const byId = new Map(payload.files.map((file) => [file.id, file]));
  assert.equal(byId.get(sessionFile.key).source_app, 'nyaitter');
  assert.equal(byId.get(botFile.key).source_app, `bot:${bot.tokenId}`);
  assert.equal(byId.get(botFile.key).source_name, '投稿Bot');
  assert.equal(byId.get(appFile.key).source_app, 'app:app-storage');
  assert.equal(byId.get(appFile.key).source_name, 'ストレージ連携アプリ');

  const nyaitterTab = payload.apps.find((app) => app.id === 'nyaitter');
  const botTab = payload.apps.find((app) => app.id === `bot:${bot.tokenId}`);
  const appTab = payload.apps.find((app) => app.id === 'app:app-storage');
  assert.ok(nyaitterTab);
  assert.equal(nyaitterTab.name, 'Nyaitter');
  assert.equal(nyaitterTab.file_count, 1);
  assert.ok(botTab);
  assert.equal(botTab.name, '投稿Bot');
  assert.equal(botTab.kind, 'bot');
  assert.equal(botTab.file_count, 1);
  assert.ok(appTab);
  assert.equal(appTab.name, 'ストレージ連携アプリ');
  assert.equal(appTab.kind, 'app');
  assert.equal(appTab.file_count, 1);
  assert.equal(payload.apps.some((app) => app.id === 'app:app-readonly'), false);

  const filtered = async (app) => {
    const response = await fetch(`${origin}/uploads/storage?app=${encodeURIComponent(app)}`, { headers: cookieAuth({ token: sessionToken }) });
    assert.equal(response.status, 200);
    return response.json();
  };
  const botOnly = await filtered(`bot:${bot.tokenId}`);
  assert.deepEqual(botOnly.files.map((file) => file.id), [botFile.key]);
  assert.equal(botOnly.total_files, 1);
  const appOnly = await filtered('app:app-storage');
  assert.deepEqual(appOnly.files.map((file) => file.id), [appFile.key]);
  const nyaitterOnly = await filtered('nyaitter');
  assert.deepEqual(nyaitterOnly.files.map((file) => file.id), [sessionFile.key]);
  const unknown = await filtered('app:unknown');
  assert.deepEqual(unknown.files, []);
  assert.equal(unknown.total_files, 0);
});

test('ストレージ画面は使用箇所を閲覧できる範囲だけで返し、孤立ファイルを0件と数える', async (t) => {
  const { db, storage, origin, session, cookieAuth } = await setup(t);
  const owner = await db.createUser({ name: 'usage-owner' });
  const peer = await db.createUser({ name: 'usage-peer' });
  const stranger = await db.createUser({ name: 'usage-stranger' });
  const sessionToken = (await session(owner.id)).token;
  const headers = cookieAuth({ token: sessionToken });
  const upload = async (name) => {
    const key = `attachments/${owner.id}/${name}`;
    await storage.uploadToId({ key, file: Buffer.from(name) });
    return key;
  };

  const postKey = await upload('post.txt');
  const dmKey = await upload('dm.txt');
  const dmIconKey = await upload('dm-icon.txt');
  const avatarKey = await upload('avatar.txt');
  const groupKey = await upload('group.txt');
  const privateGroupKey = await upload('private-group.txt');
  const foreignDmKey = await upload('foreign-dm.txt');
  const orphanKey = await upload('orphan.txt');

  const post = await db.createPost({ userId: owner.id, content: 'fixture post', attachments: [{ id: 'a1', key: postKey }] });
  const room = await db.createGroupDm({ hostId: owner.id, member: [owner.id, peer.id], accepted: [owner.id, peer.id] });
  await db.appendToGroupDm(room.id, { id: 'm1', type: 'user', userid: owner.id, attachments: [{ id: dmKey }] }, owner.id);
  await db.updateGroupDm(room.id, { icon_data: dmIconKey });
  const strangerRoom = await db.createGroupDm({ hostId: stranger.id, member: [stranger.id, peer.id], accepted: [stranger.id, peer.id] });
  await db.appendToGroupDm(strangerRoom.id, { id: 'm2', type: 'user', userid: stranger.id, attachments: [{ id: foreignDmKey }] }, stranger.id);
  await db.updateUserProfile(owner.id, { icon_data: avatarKey });
  const group = await db.createGroup({ id: 'group-public', ownerId: owner.id, name: '公開グループ', visibility: 'open', iconData: groupKey });
  await db.createGroup({ id: 'group-private', ownerId: stranger.id, name: '非公開グループ', visibility: 'private', iconData: privateGroupKey });

  const response = await fetch(origin + '/uploads/storage?limit=100', { headers });
  assert.equal(response.status, 200);
  const payload = await response.json();
  const byId = new Map(payload.files.map((file) => [file.id, file]));

  assert.equal(byId.get(postKey).usage_count, 1);
  assert.deepEqual(byId.get(postKey).usages, [{ type: 'post', id: String(post.id) }]);

  assert.equal(byId.get(dmKey).usage_count, 1);
  assert.deepEqual(byId.get(dmKey).usages, [{ type: 'dm', id: String(room.id) }]);

  assert.equal(byId.get(dmIconKey).usage_count, 1);
  assert.deepEqual(byId.get(dmIconKey).usages, [{ type: 'dm', id: String(room.id) }]);

  assert.equal(byId.get(avatarKey).usage_count, 1);
  assert.equal(byId.get(avatarKey).usages[0].type, 'profile');
  assert.equal(byId.get(avatarKey).usages[0].id, String(owner.id));

  assert.equal(byId.get(groupKey).usage_count, 1);
  assert.equal(byId.get(groupKey).usages[0].type, 'group');
  assert.equal(byId.get(groupKey).usages[0].id, String(group.id));

  // 閲覧できない非公開グループと他人のDMは参照としては数えるが、遷移先は返さない。
  assert.ok(byId.get(privateGroupKey).usage_count >= 1);
  assert.deepEqual(byId.get(privateGroupKey).usages, []);
  assert.ok(byId.get(foreignDmKey).usage_count >= 1);
  assert.deepEqual(byId.get(foreignDmKey).usages, []);

  assert.equal(byId.get(orphanKey).usage_count, 0);
  assert.deepEqual(byId.get(orphanKey).usages, []);
});

test('連携アプリのトークンは許可された対象の使用箇所だけを受け取る', async (t) => {
  const { db, storage, origin, session, cookieAuth, bearerAuth } = await setup(t);
  const owner = await db.createUser({ name: 'scope-owner' });
  const sessionToken = (await session(owner.id)).token;
  const appId = 'scope-app';
  const rawToken = 'scopesecret';
  await db.createAuthorizedApp(
    owner.id,
    appId,
    crypto.createHash('sha256').update('scope-app-token').digest('hex'),
    'ストレージだけのアプリ',
    null,
    ['storage:access'],
    'scopeGrant',
    crypto.createHash('sha256').update(rawToken).digest('hex'),
  );
  const key = `attachments/${owner.id}/scope.txt`;
  await storage.uploadToId({ key, file: Buffer.from('scope') });
  await db.createPost({ userId: owner.id, content: 'fixture post', attachments: [{ id: 'a1', key }] });

  const response = await fetch(origin + '/uploads/storage', { headers: bearerAuth(`nyauth_scopeGrant_${rawToken}`) });
  assert.equal(response.status, 200);
  const payload = await response.json();
  assert.equal(payload.files.length, 1);
  assert.equal(payload.files[0].usage_count, 1);
  assert.deepEqual(payload.files[0].usages, []);

  const ownerView = await fetch(origin + '/uploads/storage', { headers: cookieAuth({ token: sessionToken }) });
  const ownerPayload = await ownerView.json();
  assert.equal(ownerPayload.files[0].usages[0].type, 'post');
});

test('Postgres アダプタはファイルごとの参照先とアプリの出どころをまとめて引く', { skip: !process.env.NYAITTER_TEST_PGLITE_MODULE }, async (t) => {
  const { PGlite } = require(process.env.NYAITTER_TEST_PGLITE_MODULE);
  const pool = new PGlite();
  await pool.waitReady;
  t.after(() => pool.close());
  const previousCleanup = await readFile(path.join(__dirname, '../migrations/105_attachment_lifecycle.sql'), 'utf8');
  const assetFunctions = previousCleanup.slice(
    previousCleanup.indexOf('CREATE OR REPLACE FUNCTION ny_asset_key'),
    previousCleanup.indexOf('CREATE OR REPLACE FUNCTION ny_report_keys'),
  );
  await pool.exec(`
    CREATE TABLE users (id serial PRIMARY KEY, name text, icon_data text, header_image text);
    CREATE TABLE posts (
      id serial PRIMARY KEY, user_id int NOT NULL, content text, view_content text, tags jsonb, genres jsonb,
      tags_generated_at timestamptz, extraction_version int, attachments jsonb, mask boolean, mask_reason text,
      language text, lock boolean, age_rating int, announcement boolean, group_id uuid, group_announcement boolean,
      scheduled_at timestamptz, reply_control text, reply_to int, repost_to int, like_count int, star_count int,
      repost_count int, reply_count int, impression_view_count int, impression_reaction_count int,
      impression_detail_count int, impression_raw_count int, recommendation_penalty int,
      created_at timestamptz DEFAULT NOW(), post_options jsonb
    );
    CREATE TABLE group_dms (id text PRIMARY KEY, host_id int NOT NULL, member int[] NOT NULL, unread jsonb NOT NULL, icon_data text);
    CREATE TABLE group_dm_messages (dm_id text NOT NULL, body jsonb NOT NULL);
    CREATE TABLE groups (id uuid PRIMARY KEY, owner_id int NOT NULL, name text NOT NULL, visibility text NOT NULL, deleted_at timestamptz, icon_data text, header_image text);
    CREATE TABLE spaces (id uuid PRIMARY KEY, owner_id int NOT NULL, name text NOT NULL, visibility text NOT NULL, icon_data text, header_image text);
    CREATE TABLE hub_emoji_sets (id text PRIMARY KEY, owner_id int NOT NULL, created_at bigint NOT NULL, data jsonb NOT NULL);
    INSERT INTO users (id, name, icon_data) VALUES (1, 'owner', 'attachments/1/avatar.png');
    INSERT INTO users (id, name) VALUES (2, 'other');
    INSERT INTO posts (id, user_id, content, attachments) VALUES
      (10, 1, 'post', '[{"id":"a1","key":"attachments/1/post.png"},{"key":"attachments/1/shared.png"}]');
    INSERT INTO group_dms (id, host_id, member, unread, icon_data) VALUES
      ('dm-1', 1, ARRAY[1,2], '{"_accepted":[1,2]}', 'attachments/1/dm-icon.png');
    INSERT INTO group_dm_messages (dm_id, body) VALUES
      ('dm-1', '{"userid":1,"attachments":[{"id":"attachments/1/dm.png"}]}');
    INSERT INTO groups (id, owner_id, name, visibility, icon_data) VALUES
      ('00000000-0000-0000-0000-000000000010', 1, 'group', 'open', 'attachments/1/group.png');
    INSERT INTO spaces (id, owner_id, name, visibility, header_image) VALUES
      ('00000000-0000-0000-0000-000000000020', 1, 'space', 'public', 'attachments/1/space.png');
    INSERT INTO hub_emoji_sets (id, owner_id, created_at, data) VALUES
      ('set1', 1, 1, '{"emojis":[{"id":"e1","name":"e1","key":"attachments/1/emoji.png","format":"png"}]}');
  `);
  await pool.exec(assetFunctions);
  await pool.exec(await readFile(path.join(__dirname, '../migrations/129_attachment_sources.sql'), 'utf8'));

  const adapter = Object.create(PostgresAdapter.prototype);
  adapter.pool = pool;
  const keys = [
    'attachments/1/post.png', 'attachments/1/shared.png', 'attachments/1/dm.png',
    'attachments/1/dm-icon.png', 'attachments/1/avatar.png', 'attachments/1/group.png',
    'attachments/1/space.png', 'attachments/1/emoji.png', 'attachments/1/orphan.png',
  ];
  const batch = await adapter.findAttachmentUsageBatch(keys, { profileUserIds: [1] });
  assert.deepEqual(batch['attachments/1/post.png'].posts.map((post) => post.id), [10]);
  assert.deepEqual(batch['attachments/1/shared.png'].posts.map((post) => post.id), [10]);
  assert.deepEqual(batch['attachments/1/dm.png'].groupDms.map((dm) => dm.id), ['dm-1']);
  assert.deepEqual(batch['attachments/1/dm.png'].groupDms[0].accepted, [1, 2]);
  assert.deepEqual(batch['attachments/1/dm-icon.png'].groupDmIcons.map((dm) => dm.id), ['dm-1']);
  assert.deepEqual(batch['attachments/1/avatar.png'].profiles, [{ id: 1, name: 'owner', kind: 'avatar' }]);
  assert.deepEqual(batch['attachments/1/group.png'].groups.map((group) => [group.id, group.name]), [['00000000-0000-0000-0000-000000000010', 'group']]);
  assert.deepEqual(batch['attachments/1/space.png'].spaces.map((space) => [space.id, space.name]), [['00000000-0000-0000-0000-000000000020', 'space']]);
  assert.deepEqual(batch['attachments/1/emoji.png'].hubEmojiSets.map((set) => set.id), ['set1']);
  assert.deepEqual(batch['attachments/1/orphan.png'], { posts: [], groupDms: [], groupDmIcons: [], groups: [], profiles: [], spaces: [], hubEmojiSets: [] });

  await adapter.recordAttachmentSource('attachments/1/post.png', { userId: 1, kind: 'bot', sourceId: 'tok1', sourceName: '投稿Bot' });
  await adapter.recordAttachmentSource('attachments/1/dm.png', { userId: 1, kind: 'app', sourceId: 'app1', sourceName: 'アプリ' });
  assert.deepEqual(await adapter.getAttachmentSources(['attachments/1/post.png', 'attachments/1/dm.png', 'attachments/1/orphan.png']), {
    'attachments/1/post.png': { kind: 'bot', sourceId: 'tok1', sourceName: '投稿Bot' },
    'attachments/1/dm.png': { kind: 'app', sourceId: 'app1', sourceName: 'アプリ' },
  });
  assert.equal(await adapter.deleteAttachmentSources(['attachments/1/post.png']), 1);
  assert.deepEqual(await adapter.getAttachmentSources(['attachments/1/post.png']), {});
});

test('ファイル名の完全一致検索は自分の所有領域だけを読み、新しい同名ファイルを返す', async (t) => {
  const { utimes } = require('node:fs/promises');
  const { db, storage, origin, session, cookieAuth } = await setup(t, { scoped: true });
  const owner = await db.createUser({ name: 'lookup-owner' });
  const stranger = await db.createUser({ name: 'lookup-stranger' });
  const headers = cookieAuth(await session(owner.id));
  const name = 'nyaitter-advanced-themes.json';
  const oldFile = await uploadFile(origin, headers, name, '{"old":true}');
  const newFile = await uploadFile(origin, headers, name, '{"new":true}');
  const almost = await uploadFile(origin, headers, name + '.backup');
  const otherHeaders = cookieAuth(await session(stranger.id));
  const otherFile = await uploadFile(origin, otherHeaders, name);
  const setTime = (file, time) => utimes(path.join(storage.uploadDir, file.key), time, time);
  await setTime(oldFile, new Date('2026-01-01'));
  await setTime(newFile, new Date('2026-01-02'));
  await setTime(almost, new Date('2026-01-03'));
  await setTime(otherFile, new Date('2026-01-04'));
  let fullInventoryCalls = 0;
  storage.getInventory = async () => { fullInventoryCalls++; throw new Error('unexpected full inventory'); };
  storage.getUsage = async () => { throw new Error('unexpected usage scan'); };
  db.findStorageUsageForFiles = async () => { throw new Error('unexpected usage query'); };
  const url = `${origin}/uploads/storage?lookup_name=${encodeURIComponent(name)}`;
  const lookup = async (requestHeaders, suffix='') => {
    const response = await fetch(url+suffix, {headers: requestHeaders});
    assert.equal(response.status, 200);
    assert.match(response.headers.get('cache-control'), /private, no-store/);
    return (await response.json()).file;
  };
  const found = await lookup(headers);
  assert.equal(found.id, newFile.key);
  assert.equal(found.name, name);
  assert.equal(found.updatedAt, '2026-01-02T00:00:00.000Z');
  assert.equal(found.size, Buffer.byteLength('{"new":true}'));
  assert.equal((await lookup(otherHeaders)).id, otherFile.key);
  assert.equal((await fetch(url)).status, 401);
  await db.createAuthorizedApp(owner.id, 'lookup-readonly',
    crypto.createHash('sha256').update('lookup-password').digest('hex'),
    'Read Only', null, ['profile:read'], 'lookupgrant',
    crypto.createHash('sha256').update('lookuprsecret').digest('hex'));
  assert.equal((await fetch(url, {headers:{authorization:'Bearer nyauth_lookupgrant_lookuprsecret'}})).status, 403);
  // アプリごとの絞り込みは既存の出どころを使う。
  await db.recordAttachmentSource(newFile.key,{userId: owner.id, kind:'app',sourceId:'theme-app',sourceName:'Theme App'});
  assert.equal((await lookup(headers, '&app=nyaitter')).id, oldFile.key);
  assert.equal((await lookup(headers, '&app=app:theme-app')).id, newFile.key);
  assert.equal(await lookup(headers, '&app=app:unknown'), null);
  await storage.delete(newFile.key);
  assert.equal((await lookup(headers)).id, oldFile.key);
  await storage.delete(oldFile.key);
  assert.equal(await lookup(headers), null);
  assert.equal(fullInventoryCalls, 0);
});

test('ローカル一覧の走査中に削除されたファイルは、一覧にも容量にも含めない', async (t) => {
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'nyaitter-inventory-'));
  t.after(() => rm(uploadDir, {recursive:true, force:true}));
  const storage = new LocalStorageAdapter({uploadDir});
  const folder = 'attachments/1';
  const {id} = await storage.upload({folder, file:Buffer.from('gone'), fileName:'gone.txt'});
  const kept = await storage.upload({folder, file:Buffer.from('kept'), fileName:'kept.txt'});
  const walk = storage._walkFiles.bind(storage);
  storage._walkFiles = (dir, visit) => walk(dir, async (filePath, name) => {
    if (filePath === path.join(uploadDir, id)) await storage.delete(id);
    return visit(filePath, name);
  });
  const inventory = await storage.getInventory(folder);
  assert.deepEqual(inventory.files.map(file => file.id), [kept.id]);
  assert.equal(inventory.usedBytes, 4);
});

test('複合ストレージは各保存先の1000件目以降も一覧・名前検索に含める', async () => {
  const CompositeStorageAdapter = require('../adapters/storage/composite/CompositeStorageAdapter');
  const make = (offset, count, size) => {
    const rows = Array.from({length:count}, (_, i) => ({
      id: 'attachments/1/' + (i + offset), name:'theme.json', size, updatedAt:new Date(200000 - i - offset).toISOString(),
    }));
    return {
      listFiles: async (_, {limit, offset = 0}) => rows.slice(offset, offset + limit),
      getInventory: async (_, {limit}) => ({usedBytes:size * rows.length, files:rows.slice(0,limit)}),
      findFilesByName: async (_, name, {limit}) => rows.filter(file => file.name === name).slice(0,limit),
    };
  };
  const storage = new CompositeStorageAdapter({primary:make(0,1600,2), fallback:make(1500,1200,3)});
  const {usedBytes, files} = await storage.getInventory('attachments/1');
  assert.equal(usedBytes, 3200);
  assert.equal(files.length, 2700);
  assert.equal(files[1550].size, 2);
  assert.deepEqual(await storage.listFiles('attachments/1',{limit:50,offset:1900}),files.slice(1900,1950));
  assert.deepEqual(await storage.findFilesByName('attachments/1','theme.json',{limit:2600}),files.slice(0,2600));
});
