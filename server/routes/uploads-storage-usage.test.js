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

async function setup(t, { wrapStorage = false } = {}) {
  const uploadDir = await mkdtemp(path.join(os.tmpdir(), 'nyaitter-storage-'));
  const storage = new LocalStorageAdapter({ uploadDir, publicEndpoint: '/files' });
  const db = new InMemoryAdapter();
  const app = express();
  app.use(express.json({ limit: '2mb' }));
  app.locals.dbAdapter = db;
  const ImageNormalizingStorageAdapter = require('../adapters/storage/ImageNormalizingStorageAdapter');
  app.locals.storageAdapter = wrapStorage ? new ImageNormalizingStorageAdapter(storage) : storage;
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
  await pool.exec('BEGIN;' + await readFile(path.join(__dirname, '../migrations/135_post_impression_metrics.sql'), 'utf8') + 'COMMIT;');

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

test('ローカル一覧は一度の走査で全容量・5000件上限・ページ・プールを維持する', async (t) => {
  const { mkdir, writeFile, utimes } = require('node:fs/promises');
  const { db, storage, origin, session, cookieAuth } = await setup(t, { wrapStorage: true });
  const owner = await db.createUser({ name: 'inventory-owner' });
  const imposter = await db.createUser({
    name: 'inventory-imposter', auth_provider: 'imposter',
    settings: { imposter: { parent_id: owner.id, members: [] } },
  });
  const outsider = await db.createUser({ name: 'inventory-outsider' });
  // 実際のプール解決処理を通す。自身の一覧に共有先のファイルは混ぜない。
  assert.deepEqual(
    (await require('../services/ImposterService').resolveStoragePoolUserIds(db, owner.id)).sort((a,b)=>a-b),
    [owner.id, imposter.id].sort((a,b)=>a-b),
  );
  const count = 5003;
  const folder = 'attachments/' + owner.id;
  const dir = path.join(storage.uploadDir, folder);
  await mkdir(dir, { recursive: true });
  for (let base = 0; base < count; base += 100) {
    await Promise.all(Array.from({length: Math.min(100,count-base)}, async (_,i) => {
      const idx = base+i, filename = path.join(dir, 'file-' + idx + '.txt');
      await writeFile(filename, Buffer.alloc(3));
      const updatedAt = new Date(1700000000000 + idx*1000);
      await utimes(filename, updatedAt, updatedAt);
    }));
  }
  const childKey = 'attachments/' + imposter.id + '/child.txt';
  await storage.uploadToId({ key: childKey, file: Buffer.alloc(17) });
  await storage.uploadToId({ key: 'attachments/' + outsider.id + '/private.txt', file: Buffer.alloc(97) });

  let ownVisits = 0, childVisits = 0;
  const walk = storage._walkFiles.bind(storage);
  storage._walkFiles = (directory, visit) => walk(directory, (filename, basename) => {
    if (filename.startsWith(dir + path.sep)) ownVisits++;
    if (filename.endsWith('/child.txt')) childVisits++;
    return visit(filename, basename);
  });
  const headers = cookieAuth(await session(owner.id));
  const payload = await fetch(origin+'/uploads/storage?limit=3&offset=999', { headers }).then(async response => {
    assert.equal(response.status, 200);
    return response.json();
  });
  assert.equal(ownVisits, count, '自身の全ファイルを二度以上走査しない');
  assert.equal(childVisits, 1, 'プールの別フォルダは容量だけを1回取得');
  assert.equal(payload.used_bytes, count*3+17);
  assert.equal(payload.total_files, 5000);
  assert.deepEqual(payload.files.map(row=>row.id), [4003,4002,4001].map(id=>folder+'/file-'+id+'.txt'));
  assert.equal(payload.apps.find(a=>a.id==='nyaitter').file_count,5000);
  assert.equal(payload.apps.find(a=>a.id==='nyaitter').total_bytes,5000*3);

  // 次のリクエストでは更新後の容量・一覧。リクエスト間キャッシュは置かない。
  const newest = folder+'/newest.txt';
  await storage.uploadToId({ key: newest, file: Buffer.alloc(5) });
  await storage.delete(folder+'/file-5002.txt');
  ownVisits = childVisits = 0;
  const after = await fetch(origin+'/uploads/storage?limit=1', {headers}).then(r=>r.json());
  assert.equal(after.used_bytes,count*3+17+5-3);
  assert.equal(after.files[0].id,newest);
  assert.equal(ownVisits,count);
  assert.equal(childVisits,1);
});

test('ローカルの一覧中に削除されたファイルは容量にも一覧にも含めない', async (t) => {
  const uploadDir = await mkdtemp(path.join(os.tmpdir(),'nyaitter-inventory-delete-'));
  t.after(()=>rm(uploadDir,{recursive:true,force:true}));
  const storage = new LocalStorageAdapter({uploadDir});
  const folder='attachments/1';
  const removed=await storage.upload({folder,file:Buffer.from('gone'),fileName:'gone.txt'});
  const kept=await storage.upload({folder,file:Buffer.from('kept'),fileName:'kept.txt'});
  const walk=storage._walkFiles.bind(storage);
  storage._walkFiles=(directory,visit)=>walk(directory,async(filename,name)=>{
    if(filename===path.join(uploadDir,removed.id)) await storage.delete(removed.id);
    return visit(filename,name);
  });
  const inventory=await storage.getInventory(folder);
  assert.equal(inventory.usedBytes,4);
  assert.deepEqual(inventory.files.map(file=>file.id),[kept.id]);
});

test('従来型ストレージのinventoryは使用量と既存ページの結果を維持する', async () => {
  const StorageAdapter = require('../adapters/storage/StorageAdapter');
  const ImageNormalizingStorageAdapter = require('../adapters/storage/ImageNormalizingStorageAdapter');
  const rows=Array.from({length:2001},(_,i)=>({id:String(i),size:8}));
  const calls=[];
  const legacy={
    async getUsage(folder){calls.push(['usage',folder]);return 2001*8;},
    async listFiles(folder,{limit,offset}){calls.push(['list',folder,limit,offset]);return rows.slice(offset,offset+limit);},
  };
  const wrapper=new ImageNormalizingStorageAdapter(legacy);
  assert.equal(wrapper instanceof StorageAdapter,true);
  const inventory=await wrapper.getInventory('attachments/1');
  assert.deepEqual(inventory,{usedBytes:2001*8,files:rows});
  assert.deepEqual(calls.filter(x=>x[0]==='usage'),[['usage','attachments/1']]);
  assert.deepEqual(calls.filter(x=>x[0]==='list'),[
    ['list','attachments/1',1000,0],['list','attachments/1',1000,1000],
    ['list','attachments/1',1000,2000],
  ]);
});

test('正規化ラッパーを内側に置いても旧式の空ページと予備側の容量未実装を扱う', async () => {
  const ImageNormalizingStorageAdapter = require('../adapters/storage/ImageNormalizingStorageAdapter');
  const CompositeStorageAdapter = require('../adapters/storage/composite/CompositeStorageAdapter');
  const primary = new ImageNormalizingStorageAdapter({getUsage: async () => 12, listFiles: async () => null});
  const fallback = new ImageNormalizingStorageAdapter({listFiles: async () => [{id:'f'}]});
  const storage = new CompositeStorageAdapter({primary, fallback});
  assert.deepEqual(await primary.getInventory('attachments/1'), {usedBytes:12,files:[]});
  assert.deepEqual(await storage.getInventory('attachments/1'), {usedBytes:12,files:[{id:'f'}]});
});

test('ファイル名の完全一致検索は所有者の最新ファイルだけを返し、全一覧の集計を省略する', async t => {
  const { utimes } = require('node:fs/promises');
  const { db, storage, origin, session, cookieAuth } = await setup(t, { wrapStorage: true });
  const owner = await db.createUser({ name: 'lookup-owner' });
  const outsider = await db.createUser({ name: 'lookup-outsider' });
  const ownerAuth = cookieAuth(await session(owner.id));
  const otherAuth = cookieAuth(await session(outsider.id));
  const older = await uploadFile(origin, ownerAuth, 'exact.json');
  const newer = await uploadFile(origin, ownerAuth, 'exact.json');
  await uploadFile(origin, ownerAuth, 'exact.json.backup');
  await uploadFile(origin, otherAuth, 'exact.json');
  await utimes(storage._resolveStorageKey(older.id).resolvedPath, new Date(1000), new Date(1000));
  await utimes(storage._resolveStorageKey(newer.id).resolvedPath, new Date(2000), new Date(2000));
  const expected = { id: newer.id, name: 'exact.json', size: 7, updatedAt: new Date(2000).toISOString() };
  // 既存一覧と一致し、名前検索だけでは容量・出どころ・使用箇所を取得しない。
  const before = await fetch(origin + '/uploads/storage', { headers: ownerAuth }).then(r => r.json());
  assert.equal(before.files.find(file => file.name === 'exact.json').id, expected.id);
  let fullCalls = 0;
  for (const method of ['getUsage', 'listFiles', 'readInventoryWindow']) {
    storage[method] = async () => { fullCalls++; throw new Error('unexpected inventory'); };
  }
  db.getAttachmentSources = async () => { fullCalls++; throw new Error('unexpected source lookup'); };
  const request = async (name, headers = ownerAuth) => fetch(origin + '/uploads/storage?lookup_name=' + encodeURIComponent(name), { headers });
  assert.deepEqual(await (await request('exact.json')).json(), { file: expected });
  assert.deepEqual(await (await request('exact')).json(), { file: null });
  assert.equal((await (await request('exact.json', otherAuth)).json()).file.id.startsWith(`attachments/${outsider.id}/`), true);
  assert.equal((await request('exact.json', {})).status, 401);
  assert.equal((await request('')).status, 400);
  assert.equal((await request('x'.repeat(513))).status, 400);
  assert.equal((await fetch(origin + '/uploads/storage?lookup_name=x&lookup_name=y', { headers: ownerAuth })).status, 400);
  assert.equal(fullCalls, 0);
});
