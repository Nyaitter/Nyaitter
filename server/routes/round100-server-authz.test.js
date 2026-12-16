'use strict';

// 第100ラウンド（サーバー認可・脆弱性）の回帰テスト。InMemory + 実ルーター。
// 130: view_content NULL の投稿の検索漏れと補填スイープ。
// 131: リポスト・引用を含むページでの元投稿の二重取得。
// 132: グループから禁止／抜けたホストのグループ限定ステージ権限。
// 133: ゲスト昇格による speaker_ids の null 汚染。
// 134: スペースを抜けたスピーカーの権限残存。
// 138: グループ限定ステージへの非メンバーの招待・スピーカー指定。
// 141: 鍵アカウントの関係一覧の露出。
// 142: ハッシュタグ検索のブロック無視。
// 143: ゲストによる生の表示回数 raw の水増し。
// 144: 運営処分・AutoMod 後の購読への変更イベントの継続。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const crypto = require('node:crypto');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { CallService } = require('../services/CallService');
const config = require('../config');

config.dm.e2eEnabled = false;

const GROUP_ID = '123e4567-e89b-42d3-a456-426614174003';

async function listen(app) {
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${server.address().port}` };
}

async function call(base, method, path, token, body = undefined, extraHeaders = {}) {
  const headers = { ...extraHeaders };
  if (token) headers.authorization = `Bearer ${token}`;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const res = await fetch(`${base}${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body),
  });
  let parsed = null;
  try { parsed = await res.json(); } catch (_) { parsed = null; }
  return { status: res.status, body: parsed };
}

async function makeUsers(db, names) {
  const users = {};
  for (const name of names) users[name] = await db.createUser({ name });
  const sm = new SessionManager({ dbAdapter: db });
  const tokens = {};
  for (const name of names) {
    const session = await sm.createSession(users[name].id, {});
    tokens[name] = session.token;
  }
  return { users, tokens };
}

async function tokenFor(db, userId) {
  return (await new SessionManager({ dbAdapter: db }).createSession(userId, {})).token;
}

function fakeSocket() {
  return {
    readyState: 1, bufferedAmount: 0, sent: [],
    send(data) { this.sent.push(String(data)); },
    close() {},
  };
}

function sentOfType(socket, type) {
  return socket.sent.map((raw) => JSON.parse(raw)).filter((msg) => msg.type === type);
}

function mountAll(db) {
  const app = express();
  app.use(express.json());
  const realtime = new ConnectionManager();
  const calls = new CallService(realtime, () => db, { recover: false });
  app.locals.dbAdapter = db;
  app.locals.realtime = realtime;
  app.locals.calls = calls;
  app.use('/calls', require('./calls'));
  app.use('/groups', require('./groups'));
  app.use('/spaces', require('./spaces'));
  app.use('/users', require('./users'));
  app.use('/posts', require('./posts'));
  return { app, realtime, calls };
}

async function makeGroup(db, owner, members = []) {
  const group = await db.createGroup({ id: GROUP_ID, ownerId: owner.id, name: 'g', visibility: 'open' });
  await db.createGroupMembership({ groupId: group.id, userId: owner.id, status: 'active' });
  for (const member of members) {
    await db.createGroupMembership({ groupId: group.id, userId: member.id, status: 'active' });
  }
  return group;
}

async function stageSettings(db, stageId) {
  const space = await db.getSpaceById(stageId);
  return JSON.parse(space.stage_settings);
}

test('130: view_content が NULL でも高度検索で見つかり、補填スイープが表示本文を埋める', async () => {
  const db = new InMemoryAdapter();
  const { users } = await makeUsers(db, ['author']);
  const post = await db.createPost({
    userId: users.author.id, content: 'hello unique130word world',
    tagsGeneratedAt: new Date().toISOString(),
  });
  const { resolvePostSearchQuery } = require('../utils/postSearchQuery');
  const { needsExtraction: needs } = require('../services/PostKeywordBackfillService');
  const searchFilters = await resolvePostSearchQuery(db, '"unique130word"');
  const stored = db.posts.get(Number(post.id));
  assert.deepEqual((await db.searchPostIds('"unique130word"', 30, 0, null, null, { searchFilters })).ids, [Number(post.id)]);
  // 064 移行相当: view_content を NULL 化し、版は 1 のままにする。
  stored.viewContent = null;
  stored.view_content = null;
  assert.equal(needs(stored), true, '表示本文が無い行は付け直しの対象');
  assert.ok((await db.getStaleExtractionPostIds(1, 100)).includes(Number(post.id)), 'スイープの窓に入る');
  assert.deepEqual((await db.searchPostIds('"unique130word"', 30, 0, null, null, { searchFilters })).ids, [Number(post.id)],
    '補填前でも高度検索で見つかる');
  const PostKeywordBackfillService = require('../services/PostKeywordBackfillService');
  const jobs = [];
  const service = new PostKeywordBackfillService({ postActionQueue: { enqueue(_name, job) { jobs.push(job); } } });
  assert.equal(await service.sweep(db, { limit: 100 }), 1);
  for (const job of jobs) await job();
  const healed = db.posts.get(Number(post.id));
  assert.equal(healed.view_content, 'hello unique130word world');
  assert.equal(Number(healed.extraction_version), 1);
  assert.deepEqual((await db.searchPostIds('"unique130word"', 30, 0, null, null, { searchFilters })).ids, [Number(post.id)]);
});

function stripImpressions(value) {
  if (Array.isArray(value)) return value.map(stripImpressions);
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, val] of Object.entries(value)) {
      if (key.startsWith('impression_')) continue;
      out[key] = stripImpressions(val);
    }
    return out;
  }
  return value;
}

test('131: 取得済みの元投稿を直列化へ渡すと再取得が省け、直列化結果は変わらない', async () => {
  const { filterDiscoverablePosts } = require('../utils/postVisibility');
  const { serializePostsBatch } = require('../utils/serialize');
  async function runOnce(db, users, byId, pageIds, viewerId, usePrefetch) {
    let getPostsByIdsCalls = 0;
    let getPostReferencesByIdsCalls = 0;
    const origGetPostsByIds = db.getPostsByIds.bind(db);
    const origGetRefs = db.getPostReferencesByIds.bind(db);
    db.getPostsByIds = async (...args) => { getPostsByIdsCalls += 1; return origGetPostsByIds(...args); };
    db.getPostReferencesByIds = async (...args) => { getPostReferencesByIdsCalls += 1; return origGetRefs(...args); };
    try {
      const page = pageIds.map((key) => byId[key]);
      const prefetchedPosts = usePrefetch ? new Map() : null;
      const discoverable = await filterDiscoverablePosts(
        db, page, viewerId, null, prefetchedPosts ? { prefetchedPosts } : {},
      );
      const serialized = await serializePostsBatch(
        db, discoverable, viewerId, 'http://localhost', null, null,
        prefetchedPosts ? { prefetchedPosts } : {},
      );
      return { getPostsByIdsCalls, getPostReferencesByIdsCalls, serialized };
    } finally {
      db.getPostsByIds = origGetPostsByIds;
      db.getPostReferencesByIds = origGetRefs;
    }
  }
  async function fixture(pageIds) {
    const db = new InMemoryAdapter();
    const { users } = await makeUsers(db, ['author', 'reposter', 'viewer', 'viewer2']);
    const original = await db.createPost({ userId: users.author.id, content: 'original body 131' });
    const chain = await db.createPost({ userId: users.author.id, content: 'chain root 131', repostTo: original.id });
    const repost = await db.createPost({ userId: users.reposter.id, content: '', repostTo: chain.id });
    const plainRepost = await db.createPost({ userId: users.reposter.id, content: '', repostTo: original.id });
    const reply = await db.createPost({ userId: users.author.id, content: 'reply 131', replyTo: original.id });
    const byId = { original, chain, repost, plainRepost, reply };
    // 同一DB・閲覧者を変えて2回走らせ、記録副作用を分ける。
    const baseline = await runOnce(db, users, byId, pageIds, users.viewer.id, false);
    const wired = await runOnce(db, users, byId, pageIds, users.viewer2.id, true);
    return { baseline, wired };
  }
  const chain = await fixture(['repost', 'reply']);
  assert.equal(chain.baseline.getPostReferencesByIdsCalls, 1);
  assert.equal(chain.wired.getPostReferencesByIdsCalls, 1, '返信先だけを取り直す');
  assert.deepEqual(stripImpressions(chain.wired.serialized), stripImpressions(chain.baseline.serialized));
  const plain = await fixture(['plainRepost']);
  assert.equal(plain.baseline.getPostReferencesByIdsCalls, 1);
  assert.equal(plain.wired.getPostReferencesByIdsCalls, 0, '元投稿の再取得が要らない');
  assert.deepEqual(stripImpressions(plain.wired.serialized), stripImpressions(plain.baseline.serialized));
  assert.equal(plain.wired.serialized[0].reposted_post?.content, 'original body 131');
});
