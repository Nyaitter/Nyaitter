'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { readdirSync } = require('node:fs');
const { join } = require('node:path');
const api = require('../utils/ApiRegistry');
const { operations, dmIdPattern } = require('./catalog');

const opById = new Map(operations.map(op => [op.id, op]));
const routeKey = op => op.method + ' ' + (op.registryPath || op.path);

// Compare actual route registrations, not a checked-in Swagger snapshot.
function registeredEndpoints() {
  const dir = join(__dirname, '..', 'routes');
  for (const file of readdirSync(dir)) {
    if (file.endsWith('.js') && !file.endsWith('.test.js')) require(join(dir, file));
  }
  return api.getEndpoints();
}

// Unregistered internal/extension endpoints are outside this REST registry.
function omission(ep) {
  const p = ep.fullPath;
  const key = ep.method + ' ' + p;
  if ((p.startsWith('/auth/') && p !== '/auth/me') || p.startsWith('/nyaitter-auth/')
    || p.startsWith('/users/me/account') || p === '/users/logs' || p === '/connect/ice-servers') return 'credentials';
  // Typing carries ephemeral draft/presence events and requires an interactive session.
  if (key === 'POST /dm/:dmId/typing') return 'interactive';
  // A daily board returns viewer history; post boards have an additional posts:read guard.
  if (/^\/dm\/(?::dmId\/)?keys(?:\/|$)/.test(p)) return 'e2eeKeys';
  if (['session', 'frozen_session'].includes(ep.auth) || p.endsWith('/guest-session')
    || ['DELETE /dm/:dmId', 'DELETE /groups/:groupId', 'POST /groups/:groupId/transfer-owner'].includes(key)) return 'interactive';
  if (ep.auth === 'admin' || (p.startsWith('/reports') && key !== 'POST /reports')
    || p === '/users/:userId/status' || key === 'PUT /users/:userId'
    || (ep.method !== 'GET' && /^\/groups\/:groupId\/(roles|members)/.test(p))
   ) return 'moderation';
  if (p.startsWith('/hub/emoji-file/') || p === '/users/:userId/icon'
    || /^\/uploads\/(prepare|preview|file|download|\*)$/.test(p)) return 'media';
  if (p === '/url-cards') return 'externalFetch';
  if (/^\/(lists|bookmark-folders)(?:\/|$)/.test(p)) return 'collections';
  if (p === '/spec' || p === '/spec/endpoints') return 'registry';
  return null;
}

test('each MCP operation matches the registered REST method, path and authentication', () => {
  const endpoints = registeredEndpoints();
  const registered = new Map(endpoints.map(ep => [ep.method + ' ' + ep.fullPath, ep]));
  const allowed = new Set();
  for (const op of operations) {
    const key = routeKey(op);
    const ep = registered.get(key);
    assert.ok(ep, key);
    assert.equal(ep.auth, op.registryAuth, key);
    assert.equal(omission(ep), null, key);
    assert.ok(['none', 'optional', 'required'].includes(ep.auth));
    if (allowed.has(key)) assert.equal(key, 'GET /users/:userId/:section(likes|stars)');
    allowed.add(key);
  }
  const counts = {};
  for (const ep of endpoints) {
    const key = ep.method + ' ' + ep.fullPath;
    if (allowed.has(key)) continue;
    const reason = omission(ep);
    assert.ok(reason, 'Review new route before exposing: ' + key);
    counts[reason] = (counts[reason] || 0) + 1;
  }
  // The cloud draft API uses an interactive authenticated session; it is
  // intentionally not added to the MCP app-token operation catalog.
  const draftRoutes = endpoints.filter(ep => ep.fullPath === '/post-drafts' || ep.fullPath.startsWith('/post-drafts/'));
  assert.deepEqual(draftRoutes.map(ep => [ep.method + ' ' + ep.fullPath, ep.auth]).sort(), [
    ['GET /post-drafts', 'session'],
    ['GET /post-drafts/attachment', 'session'],
    ['PUT /post-drafts', 'session'],
  ]);
  for (const ep of draftRoutes) assert.equal(allowed.has(ep.method + ' ' + ep.fullPath), false);
  assert.equal(registered.size, 312);
  assert.equal(allowed.size, 169);
  assert.deepEqual(counts, { credentials: 58, e2eeKeys: 13, interactive: 19, moderation: 24, media: 7, externalFetch: 1, registry: 2, collections: 19 });
});

test('unique operations define all placeholders, no unknown types or duplicate fields', () => {
  assert.equal(opById.size, operations.length);
  assert.equal(new Set(operations.map(op => op.group)).size, 23);
  for (const op of operations) {
    assert.match(op.id, /^[a-z][a-z0-9_]+$/);
    assert.ok(op.summary);
    assert.equal(op.group, op.id.split('_')[0]);
    assert.deepEqual(op.params, [...op.path.matchAll(/:(\w+)/g)].map(m => m[1]));
    for (const name of op.params) {
      assert.ok(op.paramPatterns[name], op.id + ':' + name);
      const re = new RegExp('^(?:' + op.paramPatterns[name] + ')$');
      for (const bad of ['/', '..', '?', 'a/b', '#', '']) assert.equal(re.test(bad), false, op.id);
    }
    assert.equal(op.method === 'GET' ? op.body.length : op.query.length, 0);
    const fields = [...op.query, ...op.body];
    assert.equal(new Set(fields.map(f => f.name)).size, fields.length, op.id);
    for (const field of fields) {
      assert.ok(['string', 'integer', 'boolean', 'object', 'array'].includes(field.type));
      assert.equal(typeof field.required, 'boolean');
      assert.doesNotMatch(field.name, /^(?:post_as_user_id|as_user_id|password|authorization|token|host_id)$/);
    }
  }
});

test('read operations do not send messages, create views or mark receipts', () => {
  assert.deepEqual(operations.filter(op => op.access === 'read' && op.method !== 'GET').map(op => op.id).sort(),
    ['hub_emoji_lookup', 'notes_bulk', 'posts_hydrate', 'posts_metrics', 'posts_recommended_head', 'users_presence']);
  assert.equal(operations.filter(op => op.access === 'read').length, 93);
  assert.equal(operations.filter(op => op.access === 'write').length, 53);
  assert.equal(operations.filter(op => op.access === 'destructive').length, 24);
  assert.ok(operations.filter(op => op.method === 'DELETE').every(op => op.access === 'destructive'));
  const room = opById.get('dm_get');
  assert.deepEqual(room.fixedQuery, { mark_read: '0' });
  assert.deepEqual(room.query.map(f => f.name), ['limit', 'before']);
  assert.equal(opById.get('dm_mark_read').access, 'write');
  assert.equal(opById.get('posts_record_view').access, 'write');
  assert.deepEqual(opById.get('calls_dm').omitResult, ['ice_servers']);
  assert.deepEqual(opById.get('stages_get').omitResult, ['ice_servers']);
});

test('application scope hints follow the mounted guard, including exceptions', () => {
  for (const [id, scope] of Object.entries({
    users_me: 'profile:read', ranking_me: 'profile:read', notes_list: 'notes:read',
    posts_recommended_head: 'posts:read', groups_posts: 'posts:read', users_likes: 'posts:read', users_stars: 'posts:read',
    notifications_delete: 'notifications:write', notifications_mark_read: 'notifications:read',
    uploads_create: 'storage:access', calls_dm: 'dm:read', stages_get: 'spaces:read',
    stages_create: 'spaces:write', connect_list: 'connect:use', connect_remove_participant: 'connect:use', dm_send: 'dm:write', imposters_list: 'imposters:manage', ranking_daily: 'profile:read',
  })) assert.ok(opById.get(id).scopes.includes(scope), id);
  for (const id of ['users_update', 'users_mute', 'users_scheduled', 'ui_summary', 'reports_create', 'translate_text'])
    assert.equal(opById.get(id).auth, 'bot', id);
});

test('representative tools describe the actual REST request shapes', () => {
  const re = new RegExp('^' + dmIdPattern + '$');
  assert.ok(re.test('1') && re.test('9c970475-61c5-4fd3-9c4f-825eb757fe96'));
  assert.ok(!re.test('keys') && !re.test('unread'));
  const required = fields => fields.filter(f => f.required).map(f => [f.name, f.type]);
  assert.deepEqual(required(opById.get('dm_send').body), [['message', 'object']]);
  assert.deepEqual(required(opById.get('posts_search').query), [['q', 'string']]);
  assert.deepEqual(required(opById.get('uploads_create').body), [['file', 'string'], ['fileName', 'string']]);
  assert.deepEqual(required(opById.get('polls_vote').body), [['option_ids', 'array']]);
  for (const id of ['posts_timeline', 'posts_search', 'posts_recommended', 'posts_page']) {
    assert.ok(opById.get(id).query.some(f => f.name === 'cursor'), id);
    assert.ok(opById.get(id).query.some(f => f.name === 'before_id'), id);
  }
  const page = opById.get('posts_page');
  assert.deepEqual(page.queryFlags, ['liked', 'bookmarked']);
  for (const name of page.queryFlags) {
    const field = page.query.find(field => field.name === name);
    assert.equal(field.type, 'boolean');
    assert.equal(field.required, false);
  }
  const groupMembers = opById.get('groups_members');
  assert.deepEqual(groupMembers.query.map(({name,type,required}) => ({name,type,required})), [
    {name:'status',type:'string',required:false},
    {name:'q',type:'string',required:false},
    {name:'limit',type:'integer',required:false},
    {name:'offset',type:'integer',required:false},
  ]);
  assert.equal(opById.get('groups_update').body.find(x => x.name === 'icon_data').nullable, true);
  assert.equal(opById.get('users_likes').path, '/users/:userId/likes');
  assert.equal(opById.get('users_stars').path, '/users/:userId/stars');
  assert.equal(opById.get('users_stars').registryPath, opById.get('users_likes').registryPath);
  for (const id of ['users_likes', 'users_stars', 'users_followers', 'users_following', 'users_friends']) {
    const op = opById.get(id);
    assert.equal(op.access, 'read');
    for (const name of ['q', 'cursor']) {
      const field = op.query.find(field => field.name === name);
      assert.equal(field.type, 'string');
      assert.equal(field.required, false);
    }
  }
});

test('live Stage discovery, room controls and published Notes are available to MCP', () => {
  const live = opById.get('stages_live');
  assert.equal(live.path, '/calls/stages/live');
  assert.equal(live.registryAuth, 'required');
  assert.equal(live.access, 'read');
  for (const field of ['allow_hand_raise', 'allow_reactions']) {
    assert.ok(opById.get('stages_update').body.some(entry => entry.name === field && entry.type === 'boolean'));
  }
  for (const id of ['posts_timeline', 'posts_page', 'posts_recommended']) {
    const query = opById.get(id).query;
    assert.ok(query.some(field => field.name === 'include_stages' && field.type === 'boolean'));
    assert.ok(query.some(field => field.name === 'include_notes' && field.type === 'boolean'));
  }
  assert.deepEqual(opById.get('posts_get').query.map(field => field.name), ['include_notes']);
});
