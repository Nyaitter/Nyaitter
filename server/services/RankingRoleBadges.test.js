'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { replaceRankingPodium, rankingRoleBadges } = require('./RankingRoleBadges');
const { badgeFields, validateBadgeSelection } = require('../utils/accountBadges');
const { serializeUserBrief } = require('../utils/serialize');

const podium = (scope, metric, rank, userId) => ({ scope, metric, rank, userId });
const ids = badges => badges.map(badge => badge.id);
const followers = 'role:ranking:users:followers:1';
const likes = 'role:ranking:posts:likes:2';

test('the latest snapshot grants existing role badges for user and post categories only', () => {
  const db = {};
  const invalidations = [];
  const invalidate = id => invalidations.push(id);
  replaceRankingPodium(db, [
    podium('users', 'followers', 1, 7),
    podium('posts', 'likes', 2, 7),
    podium('posts', 'likes', 2, 8),
    podium('posts', 'replies', 4, 7),
    podium('users', 'replies', 1, 7),
    podium('groups', 'posts', 1, 7),
    podium('posts', 'likes', 1, 0),
  ], invalidate);
  const winner = { id: 7, admin: true, settings: {} };
  assert.deepEqual(ids(rankingRoleBadges(db, winner)), [likes, followers]);
  assert.deepEqual(ids(badgeFields(winner, [], true, db).available_badges), ['role:admin', likes, followers]);
  assert.deepEqual(ids(serializeUserBrief(winner, null, { db }).badges), ['role:admin', likes, followers]);
  assert.deepEqual(ids(rankingRoleBadges(db, { id: 8 })), []);
  assert.deepEqual(ids(rankingRoleBadges({}, winner)), []);
  assert.deepEqual(invalidations, [7]);
});

test('selection is optional; revoke on a changed podium and refresh only changed authors', () => {
  const db = {};
  const invalidations = [];
  const invalidate = id => invalidations.push(id);
  const a = { id: 1, settings: { display_badges: [followers] } };
  const b = { id: 2, settings: { display_badges: [] } };
  assert.notEqual(validateBadgeSelection([followers], a, [], db), null);
  replaceRankingPodium(db, [podium('users', 'followers', 1, 1), podium('posts', 'likes', 2, 2)], invalidate);
  assert.equal(validateBadgeSelection([followers], a, [], db), null);
  assert.deepEqual(ids(badgeFields(a, [], false, db).badges), [followers]);
  assert.deepEqual(ids(badgeFields(b, [], false, db).badges), []);
  assert.deepEqual(ids(badgeFields(b, [], true, db).available_badges), [likes]);
  replaceRankingPodium(db, [podium('posts', 'likes', 2, 2), podium('users', 'followers', 1, 1)], invalidate);
  assert.deepEqual(invalidations, [1, 2]);
  replaceRankingPodium(db, [podium('users', 'followers', 1, 3), podium('posts', 'likes', 2, 2)], invalidate);
  assert.deepEqual(invalidations, [1, 2, 1, 3]);
  assert.deepEqual(ids(badgeFields(a, [], false, db).badges), []);
  assert.deepEqual(a.settings.display_badges, [followers]);
  assert.notEqual(validateBadgeSelection([followers], a, [], db), null);
});

test('live account privacy/status suppresses ranking roles even before the next snapshot', () => {
  const db = {};
  replaceRankingPodium(db, [podium('users', 'followers', 1, 7)], () => {});
  for (const patch of [{ freeze: true }, { shadow: true }, { deleted: true }, { account_operation: {} }, { settings: { lock: true } }]) {
    assert.deepEqual(ids(rankingRoleBadges(db, { id: 7, ...patch })), []);
  }
  assert.deepEqual(ids(rankingRoleBadges(db, { id: 7 })), [followers]);
});

test('authenticated profile inventory and equipment use the same live podium', async t => {
  const express = require('express');
  const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
  const SessionManager = require('./auth/SessionManager');
  const db = new InMemoryAdapter();
  const a = await db.createUser({ name: 'Podium fixture' });
  const b = await db.createUser({ name: 'Non-podium fixture' });
  const sessions = new SessionManager({ dbAdapter: db });
  const headersFor = async uid => ({
    authorization: `Bearer ${(await sessions.createSession(uid, {})).token}`,
    'content-type': 'application/json',
  });
  const ah = await headersFor(a.id), bh = await headersFor(b.id);
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/auth', require('../routes/auth'));
  app.use('/users', require('../routes/users'));
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  t.after(() => server.close());
  const url = `http://127.0.0.1:${server.address().port}`;
  const call = async (route, init, status = 200) => {
    const response = await fetch(url + route, init);
    const payload = await response.json();
    assert.equal(response.status, status, JSON.stringify(payload));
    return payload;
  };
  const equip = headers => ({
    method: 'PUT', headers, body: JSON.stringify({ settings: { display_badges: [followers] } }),
  });
  replaceRankingPodium(db, [podium('users', 'followers', 1, a.id)], () => {});
  assert.ok(ids((await call('/auth/me', { headers: ah })).user.available_badges).includes(followers));
  await call('/users/me', equip(bh), 400);
  await call('/users/me', equip(ah));
  const profile = async () => (await call('/users/' + a.id, { headers: { accept: 'application/json' } })).user;
  assert.deepEqual(ids((await profile()).badges), [followers]);
  replaceRankingPodium(db, [podium('users', 'followers', 1, b.id)], () => {});
  assert.deepEqual(ids((await profile()).badges), []);
  assert.ok(!ids((await call('/auth/me', { headers: ah })).user.available_badges).includes(followers));
  await call('/users/me', equip(bh));
});

test('both ANEUs podiums grant existing-style role badges',()=>{
  const db={},user={id:222};
  replaceRankingPodium(db,[
    {scope:'users',metric:'aneus',rank:2,userId:user.id},
    {scope:'posts',metric:'aneus',rank:1,userId:user.id},
  ],()=>{});
  assert.deepEqual(rankingRoleBadges(db,user).map(b=>[b.id,b.type]),[
    ['role:ranking:posts:aneus:1','role'],['role:ranking:users:aneus:2','role'],
  ]);
});
