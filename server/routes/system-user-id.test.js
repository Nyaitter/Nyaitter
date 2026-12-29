'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { isUserId, isSystemUserId, isOrdinaryUserId } = require('../utils/userIds');
const { formatNyaitterId, resolveUserIdValue } = require('../utils/nyaitterAddress');
const users = require('./users');

test('reserved account identity and ordinary account allocation', async () => {
  const db = new InMemoryAdapter();
  const user = await db.getUserById(-1);
  assert.equal(user.name, 'Unknown_User');
  assert.equal(formatNyaitterId(user.id), '#-1');
  assert.equal(isSystemUserId(-1), true);
  assert.equal(isOrdinaryUserId(-1), false);
  for (const id of [0, -2, -12345]) assert.equal(isUserId(id), false);
  assert.equal(await resolveUserIdValue(db, 'Unknown_User'), -1);
  assert.equal(await resolveUserIdValue(db, '-1'), -1);
  assert.equal(await db.getUserById(-2), null);
  const ordinary = await db.createUser({name:'Viewer'});
  assert.ok(ordinary.id > 0);
  await assert.rejects(db.createUser({name:'Invalid',auth_provider:'system'}));
  await assert.rejects(db.deleteAccount(-1));
  await assert.rejects(new SessionManager({dbAdapter:db}).createSession(-1));
  await assert.rejects(db.createSession(-1, {}));
  assert.ok(!(await db.getRanking('posts')).some(row => row.user_id === -1));
  assert.equal((await db.getUserRanking('posts', -1)).rank, null);
  await db.createPost({userId:-1,content:'old',createdAt:'2000-01-01T00:00:00Z'});
  const idle = await db.findIdleAccountCandidates({inactiveBefore:'2020-01-01T00:00:00Z', noEngagementBefore:'2020-01-01T00:00:00Z'});
  assert.ok(!idle.some(row=>row.id===-1));
});

test('system profile and attributed historical post work in real API requests', async t => {
  const db = new InMemoryAdapter();
  const post = await db.createPost({userId:-1,content:'System history'});
  const viewer = await db.createUser({name:'Viewer'});
  const session = await new SessionManager({dbAdapter:db}).createSession(viewer.id);
  const app = express();
  app.locals.dbAdapter = db;
  app.use('/users', users);
  const server = await new Promise(resolve => {const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>server.close());
  const base = 'http://127.0.0.1:'+server.address().port+'/users/';
  for (const token of [null,session.token]) {
    const headers = {accept:'application/json',...(token?{authorization:'Bearer '+token}:{})};
    for (const path of ['-1','Unknown_User']) {
      const r = await fetch(base+path,{headers});
      assert.equal(r.status,200);
      const data = await r.json();
      assert.equal(data.user.id,-1);
      assert.equal(data.user.nyaitter_id,'#-1');
      assert.equal(data.user.display_ranks,null);
    }
    const r = await fetch(base+'-1/posts',{headers});
    assert.equal(r.status,200);
    const data = await r.json();
    assert.deepEqual(data.posts.map(p=>p.id),[post.id]);
    assert.equal(data.posts[0].author.id,-1);
    assert.equal(data.posts[0].author.nyaitter_id,'#-1');
    assert.equal((await fetch(base+'-2/posts',{headers})).status,400);
  }
});

test('unresolved author filters never accidentally select the system account', async () => {
  const db = new InMemoryAdapter();
  const { resolvePostSearchQuery, matchesPostSearch } = require('../utils/postSearchQuery');
  const { parseUserSearchQuery, matchesUserSearch } = require('../utils/userGroupSearchQuery');
  const post = {userId:-1,content:'history'};
  for (const filter of ['from:#-1','from:Unknown_User','-from:DoesNotExist'])
    assert.equal(matchesPostSearch(post,await resolvePostSearchQuery(db,filter)),true,filter);
  for (const filter of ['from:DoesNotExist','from:#-2','from:#0','-from:#-1'])
    assert.equal(matchesPostSearch(post,await resolvePostSearchQuery(db,filter)),false,filter);
  assert.ok(matchesUserSearch(await db.getUserById(-1),parseUserSearchQuery('id:#-1')));
  assert.throws(()=>parseUserSearchQuery('id:#-2'));
  assert.deepEqual((await db.searchUsers('#-1')).map(u=>u.id),[-1]);
  assert.deepEqual(await db.searchUsers('#-2'),[]);
});
