'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { revision } = require('../services/recommendations/PostAnalysis');
const { getRecommendationService } = require('../services/recommendations/AiRecommendationService');
const postsRouter = require('./posts');
const statusRouter = require('./adminRecommendations');

test('おすすめの全入口で従来応答、降格、表示理由、管理者権限を検証する', async t => {
  const db = new InMemoryAdapter();
  const admin = await db.createUser({ name: 'admin', admin: true });
  const member = await db.createUser({ name: 'member' });
  const locked = await db.createUser({ name: 'locked', settings: { lock: true } });
  await db.createPost({ userId: admin.id, content: '手料理' });
  await db.createPost({ userId: member.id, content: 'ラーメン' });
  await db.createPost({ userId: member.id, content: '手料理', lock: true });
  await db.createPost({ userId: locked.id, content: '手料理' });

  const app = express();
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  app.use('/admin/recommendations', statusRouter);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const session = new SessionManager({ dbAdapter: db });
  const adminToken = (await session.createSession(admin.id)).token;
  const memberToken = (await session.createSession(member.id)).token;
  const get = async (path, token) => {
    const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      headers: token ? { authorization: `Bearer ${token}` } : {},
    });
    return { status: response.status, body: await response.json(), cache: response.headers.get('cache-control') };
  };
  const paths = ['/posts?tab=foryou', '/posts/recommended', '/posts/page?mode=recommended', '/posts/page?tab=foryou'];
  const old = { ...config.aiRecommendations };
  Object.assign(config.aiRecommendations, { enabled: false, shadow: false });
  t.after(() => Object.assign(config.aiRecommendations, old));
  const service = getRecommendationService(db);
  let sends = 0;
  service.ai = { generate: async request => {
    sends++;
    return { choices: [{ message: { content: JSON.stringify({ items: JSON.parse(request.text).map(item => ({
      index: item.index, topics: item.topics.map(id => ({ id, weight: 1 })),
      genres: item.genres.map(id => ({ id, weight: 1 })), confidence: 1, format: 'other',
      quality_flags: [], safety_flags: [],
    })) }) } }] };
  } };
  const legacy = [];
  for (const path of paths) {
    const { status, body } = await get(path);
    assert.equal(status, 200, path);
    assert.equal(body.posts.length, 2);
    assert.ok(body.posts.every(post => !post.why));
    legacy.push(body.posts.map(post => post.id));
  }
  assert.equal(sends, 0);
  Object.assign(config.aiRecommendations, {
    enabled: true, errors: [], provider: 'classifier', model: 'test-model', dailyTokens: 100000,
    dailyBudgetMicroUsd: 1000, inputPrice: 1000, outputPrice: 2000,
  });
  await service.analyze([{ id: 1 }, { id: 2 }, { id: 3 }, { id: 4 }]);
  assert.equal(sends, 1);
  for (let index = 0; index < paths.length; index++) {
    const { status, body, cache } = await get(paths[index]);
    assert.equal(status, 200, paths[index]);
    assert.equal(cache, 'private, no-store');
    assert.deepEqual(new Set(body.posts.map(post => post.id)), new Set(legacy[index]));
    for (const post of body.posts) {
      assert.equal(post.recommendationReason, post.why[0].code);
      assert.deepEqual(post.why, body.context.recommendation_reasons[post.id]);
    }
  }
  config.aiRecommendations.dailyTokens = 1;
  const degraded = await get('/posts/recommended');
  assert.deepEqual(degraded.body.posts.map(post => post.id), legacy[1]);
  assert.ok(degraded.body.posts.every(post => !post.why));
  const endpoint = '/admin/recommendations/status';
  assert.equal((await get(endpoint)).status, 401);
  assert.equal((await get(endpoint, memberToken)).status, 403);
  const status = await get(endpoint, adminToken);
  assert.equal(status.status, 200);
  assert.equal(status.cache, 'private, no-store');
  assert.equal(status.body.runtime.blocked, 'budget');
  assert.ok(status.body.fallbackRates.budget > 0);
});

test('再ランキングから従来順位への切り替え後もおすすめのoffsetで次のページを取得できる', async t => {
  const db = new InMemoryAdapter();
  const app = express();
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const original = { ...config.aiRecommendations };
  t.after(() => Object.assign(config.aiRecommendations, original));
  Object.assign(config.aiRecommendations, {
    enabled: true, errors: [], provider: 'classifier', model: 'test-model', dailyTokens: 100000,
    dailyBudgetMicroUsd: 1000, inputPrice: 1000, outputPrice: 2000,
  });
  const service = getRecommendationService(db);
  for (let index = 0; index < 4; index++) {
    const user = await db.createUser({ name: `user ${index}` });
    const post = await db.createPost({ userId: user.id, content: '料理', createdAt: new Date(Date.now() - 60000 * (4 - index)) });
    service.store(Number(post.id), revision(post), { vector: new Map(), quality: 0.5 });
  }
  const get = async offset => {
    const url = new URL(`http://127.0.0.1:${server.address().port}/posts/page`);
    url.searchParams.set('mode', 'timeline');
    url.searchParams.set('limit', '2');
    if (offset) url.searchParams.set('offset', offset);
    const response = await fetch(url);
    assert.equal(response.status, 200);
    return response.json();
  };
  const first = await get();
  assert.equal(first.posts.length, 2);
  assert.ok(first.posts.every(post => post.why.length > 0));
  assert.equal(first.has_more,true);
  assert.equal(first.next_cursor,null);
  config.aiRecommendations.dailyTokens = 0;
  const next = await get(first.posts.length);
  assert.equal(next.posts.length, 2);
  assert.equal(new Set([...first.posts, ...next.posts].map(post => post.id)).size, 4);
  assert.ok(next.posts.every(post => !post.why));
  assert.equal(next.next_cursor, null);
});

test('AI 推薦が shadow だけのときは応答を変えず、ペイロードキャッシュを使う', async t => {
  const db = new InMemoryAdapter();
  const viewer = await db.createUser({ name: 'shadow-viewer' });
  for (let index = 0; index < 3; index += 1) {
    await db.createPost({ userId: viewer.id, content: `手料理 ${index}`, createdAt: new Date(Date.now() - 60000 * (3 - index)) });
  }
  const timelineCacheManager = require('../utils/TimelineCacheManager');
  timelineCacheManager.clear();
  const app = express();
  app.locals.dbAdapter = db;
  app.use('/posts', postsRouter);
  const server = await new Promise(resolve => {
    const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
  });
  t.after(() => server.close());
  const original = { ...config.aiRecommendations };
  t.after(() => Object.assign(config.aiRecommendations, original));
  Object.assign(config.aiRecommendations, {
    enabled: false, shadow: true, errors: [], provider: 'classifier', model: 'test-model',
    dailyTokens: 100000, dailyBudgetMicroUsd: 1000, inputPrice: 1000, outputPrice: 2000,
  });
  const service = getRecommendationService(db);
  service.ai = { generate: async () => ({ choices: [{ message: { content: '{"items":[]}' } }] }) };
  let recommendationCalls = 0;
  const originalGetRecommendation = db.getRecommendedPostIds.bind(db);
  db.getRecommendedPostIds = async (...args) => { recommendationCalls += 1; return originalGetRecommendation(...args); };
  const get = async () => fetch(`http://127.0.0.1:${server.address().port}/posts/page?mode=timeline&tab=foryou&limit=3`);

  const first = await get();
  assert.equal(first.status, 200);
  assert.notEqual(first.headers.get('cache-control'), 'private, no-store');
  const firstBody = await first.json();
  assert.equal(recommendationCalls, 1);
  assert.ok(firstBody.posts.length > 0);
  assert.ok(firstBody.posts.every(post => !post.why));

  const second = await get();
  const secondBody = await second.json();
  assert.equal(recommendationCalls, 1, '2回目はキャッシュから返す');
  assert.deepEqual(secondBody.posts.map(post => post.id), firstBody.posts.map(post => post.id));
});

test('おすすめの上への追加は表示済みIDを採点窓の前に除外し、他人や従来のページには影響しない', async t => {
  const db = new InMemoryAdapter();
  const [viewer, author] = await Promise.all(['viewer', 'author'].map(name => db.createUser({name})));
  const at = '2026-12-01T00:00:00.000Z';
  for (let id = 1; id <= 1124; id++) {
    const post = { id, userId: author.id, createdAt: at, content: 'fixture', tags: [] };
    db.posts.set(id, post); db._addPostIndexes(post);
  }
  const app = express();
  app.locals.dbAdapter = db;
  app.use(express.json()); app.use('/posts', postsRouter);
  const server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)); });
  t.after(() => server.close());
  const session = new SessionManager({ dbAdapter: db });
  const token = (await session.createSession(viewer.id)).token;
  const origin = 'http://127.0.0.1:' + server.address().port;
  const head = async (body, qs = '') => {
    const response = await fetch(origin + '/posts/recommended/head' + qs, {
      method:'POST', headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify(body),
    });
    return {status:response.status, cache:response.headers.get('cache-control'), data:await response.json()};
  };
  const present_ids = Array.from({length:1024}, (_, i) => 101+i);
  const a = await head({ limit: 5, present_ids }, '?mode=ids&ids=1124');
  assert.equal(a.status, 200);
  assert.equal(a.cache, 'private, no-store');
  assert.equal(a.data.posts.length, 5);
  assert.ok(a.data.posts.every(p => p.id <= 100));
  const b = await head({limit:5});
  assert.deepEqual(b.data.posts.map(p => p.id), [1124,1123,1122,1121,1120]);
  const c = await head({limit:5,seen:b.data.posts.map(p=>({id:p.id,age_seconds:0}))});
  assert.equal(c.data.posts.length,5);
  assert.ok(c.data.posts.every(p=>p.id<1120));
  assert.equal((await head({present_ids:[-1]})).status,400);
});

test('公開済み純リポストは元投稿一件として返し、引用は独立して表示する', async t => {
  const db=new InMemoryAdapter();
  const users=[];
  for(const name of ['source','sharer','second','viewer'])users.push(await db.createUser({name}));
  const original=await db.createPost({userId:users[0].id,content:'元の投稿'});
  await db.repostPost(users[1].id,original.id);
  const wrapper=await db.createPost({userId:users[2].id,content:'',repostTo:original.id});
  const quote=await db.createPost({userId:users[2].id,content:'自分の解説',repostTo:original.id});
  const app=express(); app.locals.dbAdapter=db; app.use(express.json()); app.use('/posts',postsRouter);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>server.close());
  const token=(await new SessionManager({dbAdapter:db}).createSession(users[3].id)).token;
  const head=async present=>{
    const res=await fetch('http://127.0.0.1:'+server.address().port+'/posts/recommended/head',{
      method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},
      body:JSON.stringify({limit:20,present_ids:present}),
    });
    assert.equal(res.status,200);return (await res.json()).posts;
  };
  const first=await head([]);
  const { recommendationIdentity }=require('../utils/recommendationValue');
  assert.deepEqual(first.map(recommendationIdentity).sort((a,b)=>a-b),[original.id,quote.id]);
  const next=await head([original.id, wrapper.id]);
  assert.deepEqual(next.map(p=>p.id),[quote.id]);
  t.mock.method(db,'getRecommendationValueEvidence',async()=>{throw new Error('synthetic metrics unavailable');});
  assert.deepEqual((await head([original.id])).map(p=>p.id),[quote.id],
    'メトリクス障害でも表示済みの元投稿を再配信せず、独立した引用は取得できる');
});

test('HTTP visible offset survives hidden rows and empty windows; the private resume key stays exact and private', async t => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({name:'window-author'});
  const ids = [];
  for (let n=0;n<9;n++) ids.push((await db.createPost({userId:author.id,content:'window '+n,lock:n===1})).id);
  const key=n=>({createdAt:`2030-01-01 00:00:00.00000${n}+00`,id:n});
  const calls=[];
  db.getRecommendedPostIds = async opts => {
    calls.push(opts);
    const page = opts.cursorId || 0;
    const windows = [[ids[2],ids[1],ids[0]],[],[ids[6],ids[5],ids[4],ids[3]],[ids[8],ids[7]]];
    if (page>0) assert.equal(opts.cursorCreatedAt,key(page).createdAt);
    return {ids:windows[page],has_more:page<3,next_offset:999,next_window_key:page<3?key(page+1):null,
      use_offset_pagination:page===0};
  };
  const app=express();app.locals.dbAdapter=db;app.use('/posts',postsRouter);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>server.close());
  const url=`http://127.0.0.1:${server.address().port}/posts/page?mode=recommended&limit=2&offset=2`;
  const r=await fetch(url); assert.equal(r.status,200);
  const page=await r.json();
  assert.deepEqual(page.posts.map(p=>p.id),[ids[6],ids[5]]);
  assert.equal(page.has_more,true);assert.equal(page.next_cursor,null);
  assert.ok(!JSON.stringify(page).includes('next_window_key'));
  assert.deepEqual(calls.map(c=>c.cursorId),[null,1,2]);
  assert.deepEqual(calls.map(c=>c.offset),[0,0,0]);
});
