'use strict';
process.env.NOTE_EVALUATION_HMAC_SECRET ||= 'note-request-fixture-nonproduction-key-1234';

const assert=require('node:assert/strict');
const {test}=require('node:test');
const express=require('express');
const {Pool}=require('pg');
const InMemoryAdapter=require('../adapters/database/InMemoryAdapter');
const PostgresAdapter=require('../adapters/database/postgres/PostgresAdapter');
const SessionManager=require('./auth/SessionManager');
const reputation=require('./ReputationService');
const notesService=require('./CommunityNoteService');
const {requestRatings,requestWeight,requestCapacity,chooseCandidates,currentPendingCounts}=require('./NoteRatingRequestService');
const notesRouter=require('../routes/notes');
const {serializeNotification}=require('../utils/serialize');

const DAY=86400000;
const now=Date.now(), stamp=n=>new Date(n).toISOString();
const message='新しいノートが作成されました。ノートの評価に協力しませんか?';

test('未対応の有効依頼は評価実績に応じて依頼確率を抑制し、過去の件数には依存しない',()=>{
  const score=(appropriate,outcomes,pending)=>requestWeight({lastActiveAt:stamp(now),rank:'Reliable',appropriate,outcomes,pending},now,14);
  assert.ok(score(2,2,0)>score(2,2,1));
  assert.ok(score(2,2,1)>score(2,2,3));
  assert.ok(score(10,10,3)>score(0,0,3));
  assert.ok(score(3,3,1)>score(3,20,1),'同じ適切な数でも不適切な評価が多い場合は低い');
  assert.equal(score(0,0,0),score(0,100,0));
  const candidates=Array.from({length:20},(_,i)=>({userId:i+1,weight:1+i/20}));
  const options={noteId:1,secret:'fixture',rate:0.5,upperRate:0.6,maxRecipients:4};
  const first=chooseCandidates(candidates,options);
  assert.equal(first.length,4);
  assert.equal(new Set(first.map(x=>x.userId)).size,4);
  assert.ok(first.every(x=>x.userId>=9));
  assert.deepEqual(first,chooseCandidates(candidates,options));
  assert.notDeepEqual(first,chooseCandidates(candidates,{...options,noteId:2}));
  const only=pending=>({userId:1,weight:1,capacity:requestCapacity({appropriate:0,outcomes:0,pending})});
  const sampleCount=pending=>Array.from({length:200},(_,i)=>
    chooseCandidates([only(pending)],{...options,noteId:i+1}).length).reduce((a,b)=>a+b,0);
  assert.equal(sampleCount(0),200);
  assert.ok(sampleCount(1)<sampleCount(0));
  assert.ok(sampleCount(4)<sampleCount(1));

});

async function setup(t,db,kind) {
  const app=express();app.use(express.json());app.locals.dbAdapter=db;app.use('',notesRouter);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  let seq=0;
  const mk=async(label,active=true)=>{
    const user=await db.createUser({scid:`requests-${kind}-${label}-${++seq}`,name:label,auth_provider:'scratch'});
    if(active)await db.updateUserLastActiveAt(user.id);
    // The real trial visibility check uses trustRank, with all higher ranks admitted.
    await db.replaceReputationEvents(`requests-seed:${kind}:${user.id}`,Array.from({length:20},(_,i)=>reputation.event('seed-'+i,user.id,'trust',100)));
    return user;
  };
  const headers=async id=>({authorization:`Bearer ${(await new SessionManager({dbAdapter:db}).createSession(id,{})).token}`,'content-type':'application/json'});
  const request=async(path,id,body)=>{const result=await fetch(`http://127.0.0.1:${server.address().port}${path}`,{method:'POST',headers:await headers(id),body:JSON.stringify(body)});return {status:result.status,body:await result.json()};};
  return {mk,request};
}

for(const kind of ['memory','native-pg'])test(`${kind}: 実HTTP作成時に評価可能な一部だけへ通知し、有効な未回答のみ数える`,{skip:kind==='native-pg'&&!process.env.NOTE_REQUEST_TEST_PG},async t=>{
  const db=kind==='memory'?new InMemoryAdapter():new PostgresAdapter();
  if(kind==='native-pg') {db.pool=new Pool({connectionString:process.env.NOTE_REQUEST_TEST_PG});t.after(()=>db.pool.end());assert.equal(new URL(process.env.NOTE_REQUEST_TEST_PG).hostname,'127.0.0.1','native fixture only');await db.pool.query("DELETE FROM users WHERE scid LIKE 'requests-native-pg-%'");}
  if(kind==='memory'){let seq=1;db._allocateUserId=()=>seq++;}
  const {mk,request}=await setup(t,db,kind);
  const postAuthor=await mk('post-author'),writer=await mk('writer');
  const inactive=await mk('inactive',false);
  const users=[];
  for(let i=0;i<20;i++)users.push(await mk('reader-'+i));
  await db.updateUserProfile(users[0].id,{settings:{show_community_notes:false}});
  await db.toggleMute(users[1].id,writer.id);
  await db.toggleBlock(writer.id,users[2].id);
  await db.toggleBlock(postAuthor.id,users[3].id);
  await db.updateUserProfile(users[4].id,{freeze:'fixture'});
  const excluded=users.slice(0,5).map(u=>u.id);
  const post=await db.createPost({userId:postAuthor.id,content:'request fixture'});
  const started=performance.now();
  const result=await request(`/posts/${post.id}/notes`,writer.id,{content:'evaluation fixture'});
  console.log(`# ${kind} creation HTTP fixture: ${Math.round(performance.now()-started)}ms`);
  assert.equal(result.status,201,JSON.stringify(result.body));
  const note=result.body.note;
  const notified=[];
  for(const user of [...users,postAuthor,writer,inactive]) {
    const ns=(await db.getNotifications(user.id,50,0)).filter(n=>n.type==='community_note'&&n.message===message);
    if(ns.length) {
      assert.equal(ns.length,1);assert.ok(users.some(u=>u.id===user.id));assert.ok(!excluded.includes(user.id));
      assert.equal(Number(ns[0].target.id),Number(post.id));
      const serialized=await serializeNotification(db,ns[0]);
      assert.equal(serialized.message,message);
      assert.equal(serialized.target.kind,'post');
      assert.equal(Number(serialized.target.id),Number(post.id));
      assert.ok(serialized.target_post);
      assert.equal(await notesService.canRead(db,await db.getNote(note.id,user.id),user.id),true);
      notified.push(user.id);
    }
  }
  assert.ok(notified.length>0&&notified.length<users.length,`notified: ${notified.length}`);
  assert.equal((await db.listPendingNoteRatingRequests(notified,stamp(now))).length,notified.length);
  // A second simultaneous selection cannot send duplicates nor exceed the cooldown.
  await Promise.all([requestRatings(db,await db.getNote(note.id)),requestRatings(db,await db.getNote(note.id))]);
  for(const user of users)assert.equal((await db.getNotifications(user.id,50,0)).filter(n=>n.type==='community_note'&&n.message===message).length,notified.includes(user.id)?1:0);
  const first=notified[0];
  await db.toggleBlock(writer.id,first);
  const inaccessible=await currentPendingCounts(db,[{userId:first}],stamp(Date.now()),notesService);
  assert.equal(inaccessible.get(first),0,'現在の閲覧条件から外れた依頼は数えない');
  await db.toggleBlock(writer.id,first);
  await db.updateUserProfile(postAuthor.id,{settings:{lock:true}});
  assert.equal((await currentPendingCounts(db,[{userId:first}],stamp(Date.now()),notesService)).get(first),0,'現在非公開になった依頼は数えない');
  const privateNotice=(await db.getNotifications(first,50,0)).find(n=>n.type==='community_note'&&n.message===message);
  assert.equal((await serializeNotification(db,privateNotice)).target_post,null);
  await db.updateUserProfile(postAuthor.id,{settings:{lock:false}});
  const vote=await request(`/notes/${note.id}/ratings`,first,{helpful:false});
  assert.ok([200,202].includes(vote.status),JSON.stringify(vote.body));
  assert.ok(!(await db.listPendingNoteRatingRequests(notified,stamp(Date.now()))).some(r=>r.userId===first));
  const later=stamp(Date.now()+8*DAY);
  assert.deepEqual(await db.listPendingNoteRatingRequests(notified,later),[]);
  const counts=await currentPendingCounts(db,notified.map(userId=>({userId})),stamp(Date.now()),notesService);
  assert.equal(counts.get(first),0);
  await notesService.deleteNote(db,await db.getNote(note.id),{retract:true});
  assert.deepEqual(await db.listPendingNoteRatingRequests(notified,stamp(Date.now())),[]);
  // Locked post: even highest trust does not grant post access. Allow just one follower.
  await db.toggleFollow(writer.id,postAuthor.id);
  const one=users.find(u=>!excluded.includes(u.id)&&!notified.includes(u.id));
  await db.toggleFollow(one.id,postAuthor.id);
  await db.toggleFollow(postAuthor.id,one.id);
  await db.toggleFollow(postAuthor.id,writer.id);
  const locked=await db.createPost({userId:postAuthor.id,content:'locked fixture',lock:true});
  assert.equal(await require('../utils/postVisibility').canViewPost(db,locked,one.id),true);
  assert.equal(await require('../utils/postVisibility').canViewPost(db,locked,users[0].id),false);
  const lockedResult=await request(`/posts/${locked.id}/notes`,writer.id,{content:'private evaluation fixture'});
  assert.equal(lockedResult.status,201,JSON.stringify(lockedResult.body));
  for(const user of users) {
    const ns=(await db.getNotifications(user.id,50,0)).filter(n=>n.type==='community_note'&&Number(n.target?.id)===Number(locked.id));
    assert.equal(ns.length,user.id===one.id?1:0);
  }
});
