'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { createHash, randomUUID } = require('node:crypto');
const express = require('express');
const { Client, StreamableHTTPClientTransport } = require('@modelcontextprotocol/client');
const Memory = require('../adapters/database/InMemoryAdapter');
const BotTokenManager = require('../services/auth/BotTokenManager');
const api = require('../utils/ApiRegistry');
const { createAppScopeGuard } = require('../middleware/appScopeGuard');
const { normalizePaginationParams } = require('../middleware/pagination');
const { requireAuth, apiCachePolicy, csrfProtection } = require('../middleware/auth');
const { operations } = require('./catalog');
const { createGate, createEndpoint } = require('./index');
const InboxWakeups = require('../services/realtime/InboxWakeups');

async function fixture(t, env = {}, prefix = '/server') {
  const app = express();
  const db = new Memory();
  const owner = await db.createUser({ name: 'MCP test' });
  const bots = new BotTokenManager({ dbAdapter: db });
  const { token, tokenId } = await bots.createBotToken(owner.id);
  const bearer = 'Bearer ' + token;
  app.locals.dbAdapter = db;
  app.locals.realtime = { inboxWakeups: new InboxWakeups() };
  const apiPath = suffix => prefix + suffix;
  app.all(apiPath('/mcp'), createGate(new Set(['https://client.test']), new Set(['127.0.0.1'])));
  app.use(express.json({ limit: '128kb' }));
  app.use(apiCachePolicy, csrfProtection, normalizePaginationParams);
  const sent = [];
  const posts = api.createRouter({ tag: 'posts', basePath: '/posts' });
  posts.post({ path: '/', summary: 'Capture a test post', auth: 'required' }, requireAuth, (req, res) => {
    sent.push({ id: req.user.id, content: req.body.content });
    if (req.body.content === 'fail-after-write') return res.status(500).json({ message: 'private details' });
    res.status(201).json({ post: sent.at(-1), private_key: 'never-return' });
  });
  posts.get({ path: '/search', summary: 'Search a fixture', auth: 'optional' }, (req, res) => {
    res.json({ q: req.query.q, limit: req.query.limit, items: [] });
  });
  posts.delete({ path: '/:id', summary: 'Remove test post', auth: 'required' }, requireAuth, (req, res) => {
    res.json({ removed: req.params.id });
  });
  app.use(apiPath('/posts'), createAppScopeGuard('posts'), posts, require('../routes/posts'));
  app.use(apiPath('/users'), createAppScopeGuard('users'), require('../routes/users'));
  app.use(apiPath('/notifications'), createAppScopeGuard('notifications'), require('../routes/notifications'));
  app.use(apiPath('/auth'), require('../routes/auth'));
  app.use(prefix || '/', require('../routes/status'));
  app.post(apiPath('/mcp'), ...createEndpoint({ apiPath, operations, env }));
  const http = app.listen(0, '127.0.0.1');
  await once(http, 'listening');
  t.after(() => { http.closeAllConnections(); http.close(); });
  const url = new URL('http://127.0.0.1:' + http.address().port + apiPath('/mcp'));
  const connect = async (mode = 'auto', authorization = bearer) => {
    const client = new Client({ name: 'test', version: '1.0.0' }, { versionNegotiation: { mode } });
    t.after(() => client.close());
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { authorization } } }));
    return client;
  };
  return { url, bearer, db, owner, sent, connect, inbox: app.locals.realtime.inboxWakeups, revoke: () => bots.revokeBotToken(owner.id, tokenId) };
}

async function call(client, name, args, error = false) {
  const reply = await client.callTool({ name: 'nyaitter_' + name, arguments: args });
  assert.equal(Boolean(reply.isError), error, JSON.stringify(reply.content).slice(0, 200));
  assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
  return reply.structuredContent;
}

for (const mode of ['legacy', { pin: '2026-07-28' }]) {
  test('official MCP client + Express + real REST status/auth/notifications: ' + JSON.stringify(mode), async t => {
    const { connect, owner } = await fixture(t, {}, mode === 'legacy' ? '' : '/server');
    const client = await connect(mode);
    const { tools } = await client.listTools();
    assert.equal(tools.find(tool => tool.name === 'nyaitter_find').annotations.openWorldHint, false);
    assert.equal(tools.find(tool => tool.name === 'nyaitter_watch').annotations.readOnlyHint, true);
    assert.deepEqual(tools.map(tool => tool.name).sort(), ['nyaitter_describe', 'nyaitter_find', 'nyaitter_read', 'nyaitter_watch']);
    const found = await call(client, 'find', { group: 'posts', query: '検索', limit: 3 });
    assert.ok(found.operations.some(op => op.id === 'posts_search'));
    const desc = await call(client, 'describe', { operation: 'posts_create' });
    assert.equal(desc.blocked, 'DISABLED_BY_SERVER');
    assert.equal((await call(client, 'read', { operation: 'server_status' })).data.server, 'ok');
    assert.equal((await call(client, 'read', { operation: 'users_me' })).data.user.id, owner.id);
    const snapshot = await call(client, 'watch', { kind: 'notifications', timeoutMs: 0 });
    assert.deepEqual(snapshot, { kind: 'notifications', state: 'snapshot', latestId: null });
  });
}

test('explicit group policies, confirmation, selector checks and return filtering', async t => {
  const { connect, owner, sent } = await fixture(t, {
    NYAITTER_MCP_WRITE_GROUPS: 'posts',
    NYAITTER_MCP_DESTRUCTIVE_GROUPS: 'posts',
  });
  const client = await connect();
  const { tools } = await client.listTools();
  assert.equal(tools.find(tool => tool.name === 'nyaitter_write').annotations.openWorldHint, true);
  assert.equal(tools.find(tool => tool.name === 'nyaitter_write').annotations.destructiveHint, true);
  const write = { operation: 'posts_create', body: { content: 'fixture' }, confirm: 'posts_create' };
  assert.equal((await call(client, 'write', { ...write, confirm: 'other' }, true)).code, 'CONFIRMATION_REQUIRED');
  assert.equal((await call(client, 'read', { operation: 'posts_create' }, true)).code, 'WRONG_TOOL');
  assert.equal((await call(client, 'write', { operation: 'dm_send', confirm: 'dm_send' }, true)).code, 'DISABLED_BY_SERVER');
  assert.equal((await call(client, 'read', { operation: 'not_an_operation' }, true)).code, 'UNSUPPORTED_OPERATION');
  assert.equal(sent.length, 0);
  assert.deepEqual(await call(client, 'write', write), { data: { post: { id: owner.id, content: 'fixture' } } });
  assert.equal(sent.length, 1);
  const uncertain = await call(client, 'write', { ...write, body: { content: 'fail-after-write' } }, true);
  assert.deepEqual(uncertain, { code: 'REST_ERROR', status: 500, outcomeUnknown: true });
  assert.equal(sent.length, 2);
  const remove = { operation: 'posts_delete', confirm: 'posts_delete', params: { id: 28 } };
  assert.equal((await call(client, 'destructive', remove)).data.removed, '28');
  const search = { operation: 'posts_search', query: { q: 'ねこ & 空', limit: 3 } };
  assert.deepEqual((await call(client, 'read', search)).data, { q: 'ねこ & 空', limit: '3', items: [] });
  assert.equal((await call(client, 'read', { operation: 'posts_search', query: { q: 'abc', offset: 12001 } }, true)).status, 400);
  assert.equal((await call(client, 'read', { operation: 'posts_search', query: { unknown: 'abc' } }, true)).code, 'INVALID_INPUT');
});

test('MCP posts_page applies the authenticated reaction filters and pagination on the server', async t => {
  const { connect, db, owner } = await fixture(t);
  const author = await db.createUser({ name: 'Filtered post author' });
  for (const id of [11,12,13,14]) {
    await db.createPost({ id, userId: author.id, content: 'needle search',
      createdAt: new Date(Date.UTC(2026, 1, id)).toISOString() });
  }
  for (const id of [11,12,13]) await db.toggleLike(owner.id, id);
  for (const id of [11,13,14]) await db.toggleStar(owner.id, id);
  const window = t.mock.method(db, 'orderedSearchWindow');
  const client = await connect();
  const query = { mode: 'search', q: 'needle', liked: true, bookmarked: true, order: 'oldest', limit: 1 };
  const args = { operation: 'posts_page', query };
  const first = (await call(client, 'read', args)).data;
  assert.deepEqual(first.posts.map(p => Number(p.id)), [11]);
  assert.ok(first.next_cursor);
  const second = (await call(client, 'read', { ...args, query: { ...query, cursor: first.next_cursor } })).data;
  assert.deepEqual(second.posts.map(p => Number(p.id)), [13]);
  assert.ok(window.mock.callCount() > 0);
  const ids = async extra => (await call(client, 'read', { ...args,
    query: { ...query, limit: 10, ...extra } })).data.posts.map(p => Number(p.id));
  assert.deepEqual(await ids({ liked: false, order: 'latest' }), [14,13,11]);
  assert.deepEqual(await ids({ bookmarked: false }), [11,12,13]);
  assert.deepEqual(await ids({ order: 'recommended' }), [13,11]);
  assert.deepEqual(await call(client, 'read', { ...args, query: { liked: true, mode: 'timeline' } }, true),
    { code: 'INVALID_INPUT', field: 'query.liked' });
  assert.deepEqual(await call(client, 'read', { ...args, query: { ...query, bookmarked: 'true' } }, true),
    { code: 'INVALID_INPUT', field: 'query.bookmarked' });
});

test('MCP profile search uses the existing filtered and paginated REST reads', async t => {
  const { connect, db, owner: viewer } = await fixture(t);
  const profile = await db.createUser({ name: 'Public fixture', settings: {
    show_like: true, show_star: true, show_follow: true, show_follower: true,
  } });
  const match = await db.createUser({ name: '猫 match' });
  const noise = await db.createUser({ name: 'Unrelated' });
  for (const other of [match, noise]) {
    await db.toggleFollow(profile.id, other.id);
    await db.toggleFollow(other.id, profile.id);
  }
  const posts = [];
  for (const content of ['猫 first', '無関係', '猫 second']) {
    const post = await db.createPost({ userId: match.id, content });
    posts.push(post);
    await db.toggleLike(profile.id, post.id);
    await db.toggleStar(profile.id, post.id);
  }
  const client = await connect();
  for (const section of ['followers', 'following', 'friends']) {
    const args = { operation: 'users_' + section, params: { userId: profile.id }, query: { q: '猫' } };
    const { data } = await call(client, 'read', args);
    assert.equal(data.search_applied, true);
    assert.deepEqual(data[section].map(user => Number(user.id)), [Number(match.id)]);
    const noFilter = await call(client, 'read', { ...args, query: {} });
    assert.equal(noFilter.data[section].length, 2);
  }
  const likesList = t.mock.method(db, 'getLikeIds');
  const starsList = t.mock.method(db, 'getStarIds');
  for (const section of ['likes', 'stars']) {
    const args = { operation: 'users_' + section, params: { userId: profile.id }, query: { q: '猫', limit: 1 } };
    const first = (await call(client, 'read', args)).data;
    assert.equal(first.posts.length, 1);
    assert.equal(first.has_more, true);
    assert.ok(first.next_cursor);
    const second = (await call(client, 'read', { ...args, query: { ...args.query, cursor: first.next_cursor } })).data;
    assert.deepEqual(new Set([...first.posts, ...second.posts].map(post => Number(post.id))),
      new Set([Number(posts[0].id), Number(posts[2].id)]));
    assert.equal(second.has_more, false);
  }
  assert.equal(likesList.mock.callCount(), 0);
  assert.equal(starsList.mock.callCount(), 0);
  assert.notEqual(viewer.id, profile.id);
});

test('MCP recommendation head is a scoped read and returns only feed additions', async t => {
  const { connect, owner, db } = await fixture(t);
  const author = await db.createUser({ name: 'author' });
  const present = await db.createPost({ userId: author.id, content: 'shown' });
  const added = await db.createPost({ userId: author.id, content: 'unseen' });
  const client = await connect();
  const args = { operation: 'posts_recommended_head', body: { limit: 10,
    present_ids: [Number(present.id)], seen: [{ id: Number(added.id), age_seconds: 60 }] } };
  const reply = await call(client, 'read', args);
  assert.deepEqual(reply.data.posts.map(post => Number(post.id)), [Number(added.id)]);

  const secret = randomUUID();
  db.getAuthorizedAppByAccessTokenId = async () => ({
    userId: owner.id, id: owner.id, appId: 'test', scopes: ['posts:write'],
    accessTokenHash: createHash('sha256').update(secret).digest('hex'),
  });
  const writer = await connect('auto', 'Bearer nyauth_test_' + secret);
  assert.equal((await call(writer, 'read', args, true)).code, 'INSUFFICIENT_SCOPE');
});

test('scoped app identities do not inherit Bot privileges', async t => {
  const { connect, owner, db } = await fixture(t, { NYAITTER_MCP_WRITE_GROUPS: '*' });
  const secret = randomUUID();
  db.getAuthorizedAppByAccessTokenId = async () => ({
    userId: owner.id, id: owner.id, appId: 'test', scopes: ['notifications:read'],
    accessTokenHash: createHash('sha256').update(secret).digest('hex'),
  });
  const client = await connect('auto', 'Bearer nyauth_test_' + secret);
  assert.ok(!(await client.listTools()).tools.some(tool => tool.name === 'nyaitter_watch'));
  assert.equal((await call(client, 'read', { operation: 'posts_search', query: { q: 'x' } }, true)).code, 'INSUFFICIENT_SCOPE');
  assert.deepEqual((await call(client, 'read', { operation: 'notifications_list' })).data.notifications, []);
});

test('HTTP boundary: restricted origin, no session/cookie or anonymous access, no cache', async t => {
  const { bearer, url } = await fixture(t);
  const post = headers => fetch(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  });
  assert.equal((await post({})).status, 401);
  assert.equal((await post({ Authorization: 'Bearer session-only' })).status, 401);
  assert.equal((await post({ Authorization: bearer, Cookie: 'session=test' })).status, 400);
  assert.equal((await post({ Authorization: bearer, Origin: 'null' })).status, 403);
  assert.equal((await post({ Authorization: bearer, Origin: 'https://unlisted.test' })).status, 403);
  const preflight = await fetch(url, { method: 'OPTIONS', headers: { Origin: 'https://client.test' } });
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get('access-control-allow-headers'), /Mcp-Method/);
  assert.match(preflight.headers.get('cache-control'), /no-store/);
  assert.equal((await fetch(url)).status, 405);
});

test('legacy HTTP call: private no-store result and the original bearer credential stays off the wire', async t => {
  const { bearer, url } = await fixture(t);
  const res = await fetch(url, {
    method: 'POST',
    headers: { Authorization: bearer, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'nyaitter_read', arguments: { operation: 'users_me' },
    } }),
  });
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control'), /no-store/);
  const content = await res.text();
  assert.ok(!content.includes(bearer.slice(7)));
  assert.match(content, /structuredContent/);
});

test('disconnect releases pending watches without consuming the next event', { timeout: 5000 }, async t => {
  const { bearer, url, inbox } = await fixture(t);
  const started = Promise.withResolvers();
  const closed = Promise.withResolvers();
  const subscribe = inbox.subscribe.bind(inbox);
  inbox.subscribe = (...args) => {
    const slot = subscribe(...args);
    started.resolve();
    return { next: slot.next, close: () => { slot.close(); closed.resolve(); } };
  };
  const ctrl = new AbortController();
  const response = fetch(url, {
    method: 'POST', signal: ctrl.signal,
    headers: { Authorization: bearer, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
      name: 'nyaitter_watch', arguments: { kind: 'notifications', timeoutMs: 20000 },
    } }),
  }).then(res => res.text()).catch(error => error.name);
  await started.promise;
  ctrl.abort();
  await response;
  await closed.promise;
});

test('MCP hostname matching uses the actual listener header, not an untrusted forwarding hint', () => {
  const check = createGate(new Set(), new Set(['api.example.test']));
  const headers = { host: 'other.test', 'x-forwarded-host': 'api.example.test' };
  let status;
  const res = { setHeader() {}, vary() {}, status(n) { status = n; return res; }, json() {}, end() {} };
  check({ method: 'OPTIONS', headers }, res);
  assert.equal(status, 403);
  headers.host = 'api.example.test:8443';
  check({ method: 'OPTIONS', headers }, res);
  assert.equal(status, 204);
});

test('the selected operation must match the registered route, method and auth before its first handler', async () => {
  const { dispatch } = require('./dispatch');
  const app = express();
  const router = api.createRouter({ tag: 'fixture', basePath: '/fixture' });
  let called = false;
  const action = (_req, res) => { called = true; res.json({ changed: true }); };
  router.get({ path: '/special', summary: 'Special', auth: 'required' }, action);
  router.get({ path: '/:item', summary: 'By item', auth: 'optional' }, action);
  app.use('/fixture', router);
  const req = {
    app, socket: { remoteAddress: '127.0.0.1' }, user: { tokenType: 'bot', id: 1 },
    headers: { host: 'localhost', authorization: 'Bearer fixture' },
  };
  const op = { method: 'GET', path: '/fixture/:item', access: 'read', registryAuth: 'optional', params: ['item'] };
  const run = (item, selected) => dispatch({
    req, op: selected, args: { params: { item } }, apiPath: path => path, signal: AbortSignal.timeout(1000),
  });
  await assert.rejects(run('special', op), err => err.result?.code === 'FORBIDDEN');
  await assert.rejects(run('ordinary', { ...op, registryAuth: 'required' }), err => err.result?.code === 'FORBIDDEN');
  assert.equal(called, false);
});
