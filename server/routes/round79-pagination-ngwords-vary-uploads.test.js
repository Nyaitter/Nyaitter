'use strict';

// 第79ラウンドC: 負のページング値、NGワード照合の二次計算、
// Vary の上書き、不正な添付キーでの500を防ぐ。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { normalizePaginationParams } = require('../middleware/pagination');
const { httpCompression } = require('../middleware/system');
const { flexibleCors } = require('../middleware/auth');
const { isOwnedAttachmentKey } = require('../adapters/storage/safeStoragePath');
const {
  normalizeNgWords,
  filterDiscoverablePosts,
  ngWordsCacheKey,
  MAX_NG_WORDS,
} = require('../utils/postVisibility');
const notificationsRouter = require('./notifications');
const uploadsRouter = require('./uploads');
const usersRouter = require('./users');

async function startApp(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function sessionCookie(db, userId) {
  const session = await new SessionManager({ dbAdapter: db }).createSession(userId, {});
  return `nyaitter_session=${session.token}`;
}

test('負の limit / offset は既定値として扱われ、深い offset の迂回も弾く', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'owner' });
  for (let i = 0; i < 3; i += 1) {
    await db.createNotification({ userId: user.id, type: 'like', fromUserId: user.id });
  }
  const seen = [];
  const original = db.getNotifications.bind(db);
  db.getNotifications = async (userId, limit, offset, filters) => {
    seen.push([limit, offset]);
    return original(userId, limit, offset, filters);
  };
  const app = express();
  app.use(express.json());
  app.use(normalizePaginationParams);
  app.locals.dbAdapter = db;
  app.use('/notifications', notificationsRouter);
  const { server, base } = await startApp(app);
  t.after(() => server.close());
  const cookie = await sessionCookie(db, user.id);

  const negative = await fetch(`${base}/notifications?limit=-2&offset=-3abc`, { headers: { cookie } });
  assert.equal(negative.status, 200);
  assert.equal((await negative.json()).notifications.length, 3);
  // 通知一覧は続きの有無を見るため既定の50件に番兵1件を足して取得する。
  assert.deepEqual(seen, [[51, 0]]);

  const deep = await fetch(`${base}/notifications?offset=10001abc`, { headers: { cookie } });
  assert.equal(deep.status, 400);
  await deep.text();
});

test('NGワードは上限までだけ取り込み、照合は部分文字列の意味を保つ', async () => {
  const many = Array.from({ length: MAX_NG_WORDS + 500 }, (_, i) => `word${i}`);
  assert.equal(normalizeNgWords(many).size, MAX_NG_WORDS);
  assert.equal(normalizeNgWords(' Foo,bar\nFOO,, ').size, 2);

  // 接尾辞が重なるワードや、他のワードの部分文字列になるワードでも
  // 単純な includes 照合と同じ結果になる。
  const words = new Set(['he', 'she', 'hers', 'ushers', 'ねこ', 'こねこ', 'abc', 'bc', 'c']);
  for (let i = 0; i < 40; i += 1) words.add(`filler${i}`);
  const texts = ['ushers', 'she said', 'a cat', 'こねこです', 'ねこ', 'xabcy', 'nothing here', ''];
  const posts = texts.map((content, id) => ({ id, userId: 2, content }));
  const context = {
    viewerId: 1,
    authorsById: new Map(),
    followingIds: new Set(),
    viewerMutedIds: new Set(),
  };
  const kept = await filterDiscoverablePosts(null, posts, 1, context, { ngWords: words });
  const expected = posts.filter((post) => ![...words].some((word) => post.content.includes(word)));
  assert.deepEqual(kept.map((post) => post.id), expected.map((post) => post.id));

  const key = ngWordsCacheKey(words);
  assert.equal(key.length, 64);
  assert.notEqual(key, ngWordsCacheKey(new Set(['other'])));
  assert.equal(ngWordsCacheKey(new Set()), '');
});

test('NGワードの上限超過と型違いはプロフィール更新で弾く', async (t) => {
  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'owner' });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/users', usersRouter);
  const { server, base } = await startApp(app);
  t.after(() => server.close());
  const cookie = await sessionCookie(db, user.id);
  const put = (settings) => fetch(`${base}/users/me`, {
    method: 'PUT',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ settings }),
  });

  const tooMany = await put({
    ng_words: Array.from({ length: MAX_NG_WORDS + 1 }, (_, i) => `word${i}`),
  });
  assert.equal(tooMany.status, 400);
  await tooMany.text();

  const wrongType = await put({ ng_words: { word: 'x' } });
  assert.equal(wrongType.status, 400);
  await wrongType.text();

  const ok = await put({ ng_words: ['ねこ', 'いぬ'] });
  assert.equal(ok.status, 200);
  await ok.text();
});

test('圧縮と CORS は既存の Vary を消さない', async (t) => {
  const app = express();
  app.use(httpCompression);
  app.use((req, res, next) => { res.vary('Cookie'); next(); });
  app.use(flexibleCors);
  app.get('/x', (req, res) => res.json({ data: 'a'.repeat(3000) }));
  const { server, base } = await startApp(app);
  t.after(() => server.close());

  const res = await fetch(`${base}/x`, {
    headers: { 'accept-encoding': 'gzip', origin: 'http://localhost:3000' },
  });
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-encoding'), 'gzip');
  const vary = (res.headers.get('vary') || '').toLowerCase();
  assert.ok(vary.includes('cookie'), vary);
  assert.ok(vary.includes('origin'), vary);
  assert.ok(vary.includes('accept-encoding'), vary);
  await res.text();
});

test('不正な添付キーは500ではなく拒否になる', async (t) => {
  assert.equal(isOwnedAttachmentKey('../etc/passwd', 1), false);
  assert.equal(isOwnedAttachmentKey('attachments/1/file.png', 1), true);
  assert.equal(isOwnedAttachmentKey('attachments/2/file.png', 1), false);

  const db = new InMemoryAdapter();
  const user = await db.createUser({ name: 'uploader' });
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.locals.storageAdapter = {
    delete: async () => {},
    deleteMany: async () => {},
    createUploadTarget: () => ({ id: 'x', url: 'u', key: 'k' }),
  };
  app.use('/uploads', uploadsRouter);
  const { server, base } = await startApp(app);
  t.after(() => server.close());
  const cookie = await sessionCookie(db, user.id);

  const deleted = await fetch(`${base}/uploads`, {
    method: 'DELETE',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ fileIds: ['../etc/passwd'] }),
  });
  assert.equal(deleted.status, 403);
  await deleted.text();

  const prepared = await fetch(`${base}/uploads/prepare`, {
    method: 'POST',
    headers: { cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ fileName: 'a.png', replaceId: '../../x' }),
  });
  assert.equal(prepared.status, 400);
  await prepared.text();
});
