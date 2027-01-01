'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const PostActionQueue = require('../services/PostActionQueue');
const ConnectionManager = require('../services/realtime/ConnectionManager');
const { withPostCreateResult } = require('../services/PostActionProcessor');
const { getRecommendationService } = require('../services/recommendations/AiRecommendationService');
const postsRouter = require('./posts');

test('accepted create reports actual persisted result only to initiating session', { timeout: 20000 }, async t => {
  const db = new InMemoryAdapter();
  const actor = await db.createUser({name:'actor'});
  const other = await db.createUser({name:'other'});
  const sessions = new SessionManager({dbAdapter:db});
  const token = (await sessions.createSession(actor.id)).token;
  const siblingToken = (await sessions.createSession(actor.id)).token;
  const otherToken = (await sessions.createSession(other.id)).token;
  const realtime = new ConnectionManager();
  const listen = (userId, sessionToken, principal={tokenType:'session'}) => {
    const events=[];
    const socket={readyState:1,bufferedAmount:0,send(raw){events.push(JSON.parse(raw));},terminate(){}};
    realtime.register(userId,socket,SessionManager.hashToken(sessionToken),principal);
    return events;
  };
  const actorEvents=listen(actor.id,token);
  const siblingEvents=listen(actor.id,siblingToken);
  const otherEvents=listen(other.id,otherToken);
  const appEvents=listen(actor.id,'unrelated synthetic app',{tokenType:'app',scopes:['posts:read']});
  const app=express();
  const queue=new PostActionQueue({concurrency:1});
  const jobs=new Map();
  app.use(express.json());
  app.locals.dbAdapter=db;
  app.locals.realtime=realtime;
  app.locals.postActionQueue={
    enqueue(type,execute,policy,meta){
      let done,fail;
      const result=new Promise((res,rej)=>{done=res;fail=rej;});
      result.catch(()=>{});
      const id=queue.enqueue(type,async actionId=>{
        try { const value=await execute(actionId);done(value);return value; }
        catch(error){fail(error);throw error;}
      },policy,meta);
      jobs.set(id,result);
      return id;
    },
  };
  app.use('/posts',postsRouter);
  const server=await new Promise(resolve=>{const listener=app.listen(0,'127.0.0.1',()=>resolve(listener));});
  t.after(()=>{queue.stop();server.closeAllConnections();server.close();});
  async function create(body){
    const response=await fetch(`http://127.0.0.1:${server.address().port}/posts`,{
      method:'POST',headers:{authorization:`Bearer ${token}`,'content-type':'application/json'},body:JSON.stringify(body),
    });
    assert.equal(response.status,202,await response.clone().text());
    return response.json();
  }
  const resultFor=id=>actorEvents.filter(e=>e.type==='post_create_result'&&e.action_id===id);
  const assertNoLeak=id=>{
    for (const events of [siblingEvents,otherEvents,appEvents]) assert.equal(events.some(e=>e.type==='post_create_result'&&e.action_id===id),false);
  };

  // The real queue is deliberately busy, so acceptance cannot mean persistence.
  let release;
  const gate=new Promise(resolve=>{release=resolve;});
  queue.enqueue('fixture-delay',()=>gate);
  const accepted=await create({content:'synthetic text for completion',client_nonce:'completion-fixture-1'});
  assert.equal(accepted.result_event,true);
  assert.equal(accepted.queued,true);
  assert.deepEqual(resultFor(accepted.action_id),[]);
  release();
  const post=await jobs.get(accepted.action_id);
  assert.equal((await db.getPostById(post.id)).content,'synthetic text for completion');
  assert.deepEqual(resultFor(accepted.action_id),[{type:'post_create_result',action_id:accepted.action_id,success:true,scheduled:false,post_id:post.id}]);
  assertNoLeak(accepted.action_id);

  // Idempotent retry resolves the existing real post, not an inferred latest ID.
  const retry=await create({content:'synthetic text for completion',client_nonce:'completion-fixture-1'});
  assert.equal((await jobs.get(retry.action_id)).id,post.id);
  assert.deepEqual(resultFor(retry.action_id),[{type:'post_create_result',action_id:retry.action_id,success:true,scheduled:false,post_id:post.id}]);

  const scheduled=await create({content:'synthetic scheduled post',scheduled_at:new Date(Date.now()+3600000).toISOString()});
  const reserved=await jobs.get(scheduled.action_id);
  assert.ok(reserved.scheduledAt??reserved.scheduled_at);
  assert.deepEqual(resultFor(scheduled.action_id),[{type:'post_create_result',action_id:scheduled.action_id,success:true,scheduled:true}]);
  assertNoLeak(scheduled.action_id);

  const rejected=await create({content:'not a valid posting identity',post_as_user_id:other.id});
  await assert.rejects(jobs.get(rejected.action_id));
  assert.deepEqual(resultFor(rejected.action_id),[{type:'post_create_result',action_id:rejected.action_id,success:false}]);
  assertNoLeak(rejected.action_id);

  // A storage invocation which rejects could have crossed its commit boundary.
  const createPost=db.createPost;
  db.createPost=async()=>{throw new Error('synthetic storage unavailable');};
  try {
    const lost=await create({content:'synthetic unknown commit'});
    await assert.rejects(jobs.get(lost.action_id));
    assert.deepEqual(resultFor(lost.action_id),[{type:'post_create_result',action_id:lost.action_id,success:false,unconfirmed:true}]);
  } finally { db.createPost=createPost; }

  // A later error must not falsely claim an already-persisted post was rejected.
  const recommendation=getRecommendationService(db);
  const enqueue=recommendation.enqueue;
  recommendation.enqueue=()=>{throw new Error('synthetic post-commit failure');};
  try {
    const afterCommit=await create({content:'synthetic post saved before downstream error'});
    await assert.rejects(jobs.get(afterCommit.action_id));
    const event=resultFor(afterCommit.action_id)[0];
    assert.equal(event.success,true);
    assert.equal((await db.getPostById(event.post_id)).content,'synthetic post saved before downstream error');
  } finally { recommendation.enqueue=enqueue; }

  // The link is withheld for a persisted post this initiating viewer cannot read.
  const invisible=await db.createPost({userId:other.id,content:'private synthetic text',visibility:'private'});
  const guarded=withPostCreateResult({db,realtime,authRequest:{user:{id:actor.id,tokenType:'session',sessionTokenHash:SessionManager.hashToken(token)}}},async()=>invisible);
  await guarded('visibility-fixture');
  assert.deepEqual(resultFor('visibility-fixture'),[{type:'post_create_result',action_id:'visibility-fixture',success:true,scheduled:false}]);
  assertNoLeak('visibility-fixture');

  // No negotiated event on an older/unavailable realtime implementation.
  app.locals.realtime={};
  const legacy=await create({content:'legacy synthetic post'});
  assert.equal(Object.hasOwn(legacy,'result_event'),false);
  await jobs.get(legacy.action_id);
  assert.deepEqual(resultFor(legacy.action_id),[]);
});
