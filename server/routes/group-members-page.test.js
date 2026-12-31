'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');
const Memory = require('../adapters/database/InMemoryAdapter');
const D1 = require('../adapters/database/d1/D1Adapter');
const Postgres = require('../adapters/database/postgres/PostgresAdapter');
const SessionManager = require('../services/auth/SessionManager');
const { matchesGroupMember, compareGroupMemberships } = require('../utils/groupMemberPage');
const { randomUUID } = require('node:crypto');

const groupId = '123e4567-e89b-42d3-a456-426614174010';
const otherGroupId = '123e4567-e89b-42d3-a456-426614174011';
const baseId = 50100000;
const ownerId = baseId + 1;
const normalId = baseId + 2;
const outsiderId = baseId + 3;
const at = index => new Date(Date.UTC(2026, 0, 1, 0, 0, 0, index)).toISOString();

function buildFixture() {
  const users = [
    {id:ownerId,name:'owner'}, {id:normalId,name:'active viewer'}, {id:outsiderId,name:'outsider'},
  ];
  const members = [
    {groupId,userId:ownerId,status:'active',joinedAt:at(0)},
    {groupId,userId:normalId,status:'active',joinedAt:at(1)},
  ];
  function add(id,name,status='active',joinedAt=at(id-baseId),gid=groupId,bio='') {
    users.push({id,name,bio});
    members.push({groupId:gid,userId:id,status,joinedAt});
  }
  // 205 non-matches with Unicode names require walking past the old first
  // page even when a database's native LOWER() is ASCII-only.
  for(let i=10;i<215;i++) add(baseId+i,`未該当 ${i}`);
  for(let i=215;i<440;i++) add(baseId+i,`MATCH ${i}`);
  add(baseId+450,'Literal %_\\ token');
  add(baseId+451,'Literal XX token');
  add(baseId+452,'ÉCOLE İ');
  add(baseId+453,'last Match', 'active', null);
  add(baseId+454,'pending MATCH','pending',null);
  add(baseId+455,'invited MATCH','invited',null);
  add(baseId+456,'banned MATCH','banned',null);
  add(baseId+457,'other-group MATCH','active',at(0),otherGroupId);
  add(baseId+458,'no match in name?','active',at(458),groupId,'bio-only-needle');
  // The last user has a literal word used for the cross-name/ID query.
  add(baseId+459,'Bridge');
  return {users,members};
}
const fixture=buildFixture();
const userMap=new Map(fixture.users.map(user=>[user.id,user]));
function expected({status='active',q='',limit=200,offset=0}={}) {
  const matching=fixture.members.filter(row=>row.groupId===groupId&&row.status===status)
    .filter(row=>matchesGroupMember(userMap.get(row.userId)?.name,row.userId,q.trim().toLowerCase()))
    .sort(compareGroupMemberships);
  const ids=matching.slice(offset,offset+limit).map(row=>row.userId);
  const has_more=matching.length>offset+limit;
  return {ids,has_more,next_offset:has_more?offset+ids.length:null};
}
const cases=[
  {q:'',limit:200,offset:0}, {q:'',limit:200,offset:200}, {q:'',limit:200,offset:400},
  {q:'match',limit:200,offset:0}, {q:' MATCH ',limit:200,offset:200}, {q:'match',limit:25,offset:200},
  {q:'match',limit:1,offset:999}, {q:'MATCH 215',limit:2}, {q:'%_\\',limit:10}, {q:'%',limit:10},
  {q:'école',limit:10}, {q:'i\u0307',limit:10}, {q:'未該当',limit:50,offset:200},
  {q:String(baseId+450),limit:10}, {q:`bridge ${baseId+459}`,limit:10},
  {q:'bio-only-needle',limit:10}, {q:'"match"',limit:10},
  {status:'pending',q:'match',limit:200}, {status:'invited',q:'match',limit:200},
  {status:'banned',q:'match',limit:200}, {q:'#'+String(baseId+450),limit:10},
];
function projection(page) {
  return {ids:page.memberships.map(m=>Number(m.userId??m.user_id)),has_more:page.has_more,next_offset:page.next_offset};
}

async function memoryDb() {
  const db=new Memory();
  for(const user of fixture.users){
    const account=db._withUserDefaults({ ...user, handle:'#'+user.id, created_at:at(0), settings:{}, block:[] });
    db.users.set(user.id,account);
  }
  await db.createGroup({id:groupId,ownerId,name:'private test',visibility:'private'});
  await db.createGroup({id:otherGroupId,ownerId,name:'other test',visibility:'open'});
  for(const member of fixture.members) await db.createGroupMembership(member);
  return db;
}

async function mount(t,db) {
  const app=express();
  app.locals.dbAdapter=db;
  app.use('/groups',require('./groups'));
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>{server.closeAllConnections();server.close();});
  const sessions=new SessionManager({dbAdapter:db});
  const tokens=new Map();
  for(const id of [ownerId,normalId,outsiderId]) tokens.set(id,(await sessions.createSession(id,{})).token);
  return async (params={},userId=ownerId,id=groupId)=>{
    const response=await fetch(`http://127.0.0.1:${server.address().port}/groups/${id}/members?`+new URLSearchParams(params),{headers:{authorization:'Bearer '+tokens.get(userId)}});
    return {status:response.status,body:await response.json()};
  };
}
async function assertHttpPage(call,params,userId=ownerId){
  const response=await call(params,userId);
  assert.equal(response.status,200,JSON.stringify(response.body));
  const {members,has_more,next_offset}=response.body;
  const actual={ids:members.map(m=>Number(m.membership.user_id)),has_more,next_offset};
  assert.deepEqual(actual,expected(params),JSON.stringify(params));
  assert.ok(members.every(m=>m.user==null||Number(m.user.id)===Number(m.membership.user_id)));
  return actual;
}
async function assertAcl(call){
  assert.equal((await call({q:'match'},outsiderId)).status,404);
  assert.equal((await call({q:'match'},outsiderId,otherGroupId)).status,403);
  assert.equal((await call({q:'match',status:'banned'},normalId)).status,403);
  assert.equal((await call({q:'match',status:'pending'},normalId)).status,403);
  assert.equal((await call({q:'match',status:'invited'},normalId)).status,403);
  assert.equal((await call({q:'match',status:'unknown'})).status,400);
  assert.equal((await call({q:'x'.repeat(1001)})).status,400);
  assert.equal((await call({q:'x\0y'})).status,400);
  // An active non-admin is still allowed to find active members.
  await assertHttpPage(call,{q:'match',limit:3},normalId);
}
test('非公開グループのメンバー一覧は参加状態を一度だけ照会する', async (t) => {
  const db = await memoryDb();
  const call = await mount(t, db);
  const membership = t.mock.method(db, 'getGroupMembership');
  for (const [viewer, status, expectedStatus] of [
    [normalId, 'active', 200], [ownerId, 'banned', 200],
    [normalId, 'banned', 403], [outsiderId, 'active', 404],
  ]) {
    membership.mock.resetCalls();
    assert.equal((await call({ status, limit: 1 }, viewer)).status, expectedStatus);
    assert.equal(membership.mock.calls.filter(({ arguments: [id, user] }) => id === groupId && Number(user) === viewer).length, 1);
  }
});

test('real HTTP Memory route filters the full membership before offset, including ACL, literals and exact lookahead',async t=>{
  // Fixed expectations as well as adapter-to-adapter parity.
  assert.deepEqual(expected({q:'match',limit:200}).ids,Array.from({length:200},(_,i)=>baseId+215+i));
  assert.deepEqual(expected({q:'match',limit:200,offset:200}).ids,[
    ...Array.from({length:25},(_,i)=>baseId+415+i),baseId+458,baseId+453,
  ]);
  assert.deepEqual(expected({q:'%_\\',limit:10}).ids,[baseId+450]);
  assert.deepEqual(expected({q:'école',limit:10}).ids,[baseId+452]);
  assert.deepEqual(expected({q:'i\u0307',limit:10}).ids,[baseId+452]);
  assert.deepEqual(expected({q:`bridge ${baseId+459}`,limit:10}).ids,[baseId+459]);
  assert.deepEqual(expected({q:'bio-only-needle',limit:10}).ids,[]);
  const db=await memoryDb();
  const call=await mount(t,db);
  const originalHydrate=db.getUsersByIds.bind(db);
  const hydrationSizes=[];
  db.getUsersByIds=async(ids,...rest)=>{hydrationSizes.push(ids.length);return originalHydrate(ids,...rest);};
  const originalPage=db.getGroupMembershipPage.bind(db);
  let pageReads=0;
  db.getGroupMembershipPage=(...args)=>{pageReads++;return originalPage(...args);};
  await assertAcl(call);
  assert.equal(pageReads,1,'all permission/invalid query denials occur before page reads');
  for(const params of cases) await assertHttpPage(call,params);
  assert.ok(expected({q:'match'}).has_more);
  // Exact page boundary does not claim a phantom next page.
  const count=fixture.members.filter(m=>m.status==='active'&&m.groupId===groupId&&matchesGroupMember(userMap.get(m.userId).name,m.userId,'match')).length;
  const exact=await assertHttpPage(call,{q:'match',limit:count-200,offset:200});
  assert.equal(exact.has_more,false);
  assert.ok(hydrationSizes.every(size=>size<=200));
  // Missing limit remains 200, rather than the old SDK's ignored limit bug.
  await assertHttpPage(call,{});
});

test('real D1 Worker/SQLite and adapter match HTTP contract and search across the old 200-member cap',async t=>{
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  sqlite.exec(`
    CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT, bio TEXT);
    CREATE TABLE group_memberships (group_id TEXT NOT NULL, user_id INTEGER NOT NULL, status TEXT NOT NULL,
      joined_at TEXT, updated_at TEXT, role_id TEXT, PRIMARY KEY(group_id,user_id));
    CREATE INDEX idx_group_status ON group_memberships(group_id,status,user_id);
  `);
  const iu=sqlite.prepare('INSERT INTO users(id,name,bio) VALUES(?,?,?)');
  for(const user of fixture.users)iu.run(user.id,user.name,user.bio||'');
  const im=sqlite.prepare('INSERT INTO group_memberships(group_id,user_id,status,joined_at,updated_at) VALUES(?,?,?,?,?)');
  for(const row of fixture.members)im.run(row.groupId,row.userId,row.status,row.joinedAt,at(0));
  const queries=[];
  const binding={prepare(text){let args=[];return{bind(...values){args=values;return this;},async all(){const results=sqlite.prepare(text).all(...args);queries.push({text,rows:results.length});return {results};}};}};
  const worker=(await import('../../workers/d1-proxy/src/index.js')).default;
  const env={DB:binding,AUTH_TOKEN:'local-fixture'};
  const fetchImpl=(url,options)=>worker.fetch(new Request(url,options),env,{});
  const d1=new D1({workerUrl:'https://fixture.invalid',authToken:'local-fixture',fetch:fetchImpl,readCacheSeconds:0});
  for(const params of cases) assert.deepEqual(projection(await d1.getGroupMembershipPage(groupId,{status:'active',...params})),expected(params),JSON.stringify(params));
  // Existing array callers still use their pre-search contract.
  const legacy=await d1.getGroupMemberships(groupId,{status:'active',limit:200});
  assert.equal(legacy.length,200);
  // Exercise the real Node HTTP route with portable ACL and user serialization,
  // while member retrieval executes the actual adapter and SQLite Worker.
  const db=await memoryDb();
  db.getGroupMembershipPage=d1.getGroupMembershipPage.bind(d1);
  const call=await mount(t,db);
  await assertAcl(call);
  await assertHttpPage(call,{q:'match',limit:200});
  await assertHttpPage(call,{q:'match',limit:200,offset:200});
  assert.ok(queries.every(query=>query.rows<=201),'no unbounded row hydration');
  assert.ok(queries.some(query=>query.text.includes('member_search_name')&&query.text.includes('gm.joined_at >')));
  const stale=Object.create(D1.prototype);
  stale._read=async()=>legacy;
  await assert.rejects(()=>stale.getGroupMembershipPage(groupId,{q:'match'}),{statusCode:503});
  stale._read=async()=>({group_member_page_version:1,memberships:[],has_more:true,next_offset:200});
  await assert.rejects(()=>stale.getGroupMembershipPage(groupId,{q:'match'}),{statusCode:503});
});

test('native PostgreSQL adapter and authenticated HTTP route preserve casefolding, strict scopes and page boundaries', {
skip: !process.env.NYAITTER_TEST_GROUP_MEMBER_PG_URL,
}, async t=>{
  // Disposable native test database ONLY. Never point this test at production;
  // temp tables contain synthetic member and account data and vanish on close.
  const pool=new Pool({connectionString:process.env.NYAITTER_TEST_GROUP_MEMBER_PG_URL,max:1});
  t.after(()=>pool.end());
  const client=await pool.connect();
  try{
    await client.query(`
      CREATE TEMP TABLE users(id INTEGER PRIMARY KEY,name TEXT,bio TEXT);
      CREATE TEMP TABLE group_memberships(group_id UUID NOT NULL,user_id INTEGER NOT NULL,status TEXT NOT NULL,
        joined_at TIMESTAMPTZ,updated_at TIMESTAMPTZ,role_id UUID,PRIMARY KEY(group_id,user_id));
      CREATE INDEX gm_fixture_status ON group_memberships(group_id,status,user_id);
    `);
    await client.query('INSERT INTO users(id,name,bio) SELECT id,name,bio FROM jsonb_to_recordset($1::jsonb) AS u(id INTEGER,name TEXT,bio TEXT)',[JSON.stringify(fixture.users)]);
    await client.query(`INSERT INTO group_memberships(group_id,user_id,status,joined_at,updated_at)
      SELECT "groupId"::uuid,"userId",status,"joinedAt"::timestamptz,now()
      FROM jsonb_to_recordset($1::jsonb) AS g("groupId" TEXT,"userId" INTEGER,status TEXT,"joinedAt" TEXT)`,[JSON.stringify(fixture.members)]);
    const pg=new Postgres({});
    const queries=[];
    pg.pool={query:async(text,values)=>{const result=await client.query(text,values);queries.push({text,count:result.rowCount});return result;}};
    for(const params of cases) assert.deepEqual(projection(await pg.getGroupMembershipPage(groupId,{status:'active',...params})),expected(params),JSON.stringify(params));
    const legacy=await pg.getGroupMemberships(groupId,{status:'active',limit:200});
    assert.equal(legacy.length,200);
    const db=await memoryDb();
    db.getGroupMembershipPage=pg.getGroupMembershipPage.bind(pg);
    const call=await mount(t,db);
    await assertAcl(call);
    await assertHttpPage(call,{q:'match',limit:200});
    await assertHttpPage(call,{q:'match',limit:200,offset:200});
    assert.ok(queries.every(query=>query.count<=201));
    // Native timestamp microseconds must survive the internal keyset exactly.
    const microGroup=randomUUID();
    await client.query(`INSERT INTO group_memberships(group_id,user_id,status,joined_at,updated_at)
      SELECT $1::uuid,id,'active','2026-02-01 00:00:00'::timestamptz + (id-$2)*interval '1 microsecond',now()
      FROM users WHERE id >= $3 AND id < $4`,[microGroup,baseId,baseId+10,baseId+215]);
    const found=await pg.getGroupMembershipPage(microGroup,{status:'active',q:'未該当',limit:200});
    assert.equal(found.memberships.length,200);
    const remainder=await pg.getGroupMembershipPage(microGroup,{status:'active',q:'未該当',limit:200,offset:found.next_offset});
    assert.equal(remainder.memberships.length,5);
    assert.equal(remainder.has_more,false);
  }finally{
    await client.query('DROP TABLE IF EXISTS pg_temp.group_memberships, pg_temp.users');
    client.release();
  }
});

test('fully migrated native PostgreSQL: real API authentication, group ACL, membership search and user hydration', {
  skip: !process.env.NYAITTER_TEST_GROUP_MEMBER_MIGRATED_PG_URL,
}, async t=>{
  // Only an isolated fully migrated synthetic database. Every test write is
  // to a transaction-local shadow table; rollback removes the fixture.
  const pool=new Pool({connectionString:process.env.NYAITTER_TEST_GROUP_MEMBER_MIGRATED_PG_URL,max:1});
  t.after(()=>pool.end());
  const client=await pool.connect();
  try{
    await client.query('BEGIN');
    for(const table of ['users','groups','group_memberships','group_roles','group_invites','sessions']){
      await client.query(`CREATE TEMP TABLE ${table} (LIKE public.${table} INCLUDING ALL) ON COMMIT DROP`);
    }
    await client.query(`INSERT INTO users(id,name,handle,bio,created_at)
      SELECT id,name,'#' || id::text,COALESCE(bio,''),now()
      FROM jsonb_to_recordset($1::jsonb) AS u(id INTEGER,name TEXT,bio TEXT)`,[JSON.stringify(fixture.users)]);
    await client.query(`INSERT INTO groups(id,owner_id,name,visibility) VALUES
      ($1::uuid,$3,'private fixture','private'),($2::uuid,$3,'open fixture','open')`,[groupId,otherGroupId,ownerId]);
    await client.query(`INSERT INTO group_memberships(group_id,user_id,status,joined_at,updated_at)
      SELECT "groupId"::uuid,"userId",status,"joinedAt"::timestamptz,now()
      FROM jsonb_to_recordset($1::jsonb) AS g("groupId" TEXT,"userId" INTEGER,status TEXT,"joinedAt" TEXT)`,[JSON.stringify(fixture.members)]);
    const db=new Postgres({});
    db.pool={query:(...args)=>client.query(...args),connect:async()=>({query:(...args)=>client.query(...args),release:()=>{}})};
    const call=await mount(t,db);
    await assertAcl(call);
    for(const params of cases) await assertHttpPage(call,params);
  }finally{
    await client.query('ROLLBACK');
    client.release();
  }
});
