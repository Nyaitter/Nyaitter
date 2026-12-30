'use strict';

const assert=require('node:assert/strict');
const {test}=require('node:test');
const {DatabaseSync}=require('node:sqlite');
const fs=require('node:fs');
const path=require('node:path');
const {pathToFileURL}=require('node:url');

function binding(sqlite) {
  return {prepare(sql) {
    let args=[];
    return {
      bind(...values){args=values;return this;},
      async run(){const info=sqlite.prepare(sql).run(...args);return {meta:{changes:Number(info.changes),last_row_id:Number(info.lastInsertRowid)}};},
      async all(){return {results:sqlite.prepare(sql).all(...args)};},
      async first(){return sqlite.prepare(sql).get(...args)||null;},
    };
  },async batch(statements){const result=[];for(const stmt of statements) result.push(await stmt.run());return result;}};
}

test('D1 Worker: unknown reactions preserve membership and counts but not modern affinity or Trust',async t=>{
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const migrations=path.join(__dirname,'../../../workers/d1-proxy/migrations');
  for(const file of fs.readdirSync(migrations).filter(f=>f.endsWith('.sql')).sort()) db.exec(fs.readFileSync(path.join(migrations,file),'utf8'));
  db.exec('PRAGMA foreign_keys=ON;');
  db.exec("INSERT INTO users(id,name,handle,auth_provider) VALUES(1,'author','0001','local'),(2,'viewer','0002','local'),(3,'modern','0003','local')");
  const worker=(await import(pathToFileURL(path.join(__dirname,'../../../workers/d1-proxy/src/index.js')).href)).default;
  const env={DB:binding(db),AUTH_TOKEN:'fixture'};
  async function call(method,endpoint,body) {
    const response=await worker.fetch(new Request('https://d1.example.test'+endpoint,{method,headers:{Authorization:'Bearer fixture','Content-Type':'application/json'},body:body?JSON.stringify(body):undefined}),env,{});
    const data=await response.json();
    assert.equal(response.status,200,JSON.stringify({endpoint,data}));
    return data;
  }
  db.exec("INSERT INTO posts(id,user_id,content,tags,genres) VALUES (10,1,'fresh','[\"common\"]','[]'),(20,1,'unknown','[\"common\"]','[]'),(21,1,'unknown only','[\"historic-only\"]','[]')");
  const now=new Date().toISOString();
  await call('POST','/posts/10/like',{userId:2});
  await call('POST','/posts/10/star',{userId:2});
  db.exec('INSERT INTO likes(user_id,post_id,created_at) VALUES (2,20,NULL),(2,21,NULL); INSERT INTO stars(user_id,post_id,created_at) VALUES (2,20,NULL),(2,21,NULL)');
  await call('POST','/posts/20/like',{userId:3});
  // Normal reads continue to count the imported relations.
  assert.equal((await call('GET','/posts/20/likes/count')).count,2);
  assert.equal((await call('GET','/posts/20/stars/count')).count,1);
  assert.equal((await call('GET','/posts/20/likes/check?userId=2')).liked,true);
  assert.deepEqual(await call('GET','/users/2/likes/ids'),[10,20,21]);
  assert.deepEqual(await call('GET','/users/2/stars/ids'),[10,20,21]);
  const likes=await call('GET','/posts/20/likes');
  assert.deepEqual(likes.map(x=>x.id),[3,2]);
  assert.equal(likes[1].liked_at,null);
  assert.deepEqual(await call('GET','/posts/20/positive-users?authorId=1'),[3]);
  assert.deepEqual(await call('GET','/posts/21/positive-users?authorId=1'),[]);
  async function profile(expected) {
    const p=await call('GET','/users/2/recommendation-profile');
    assert.equal(p.affinities.find(x=>x.keyword==='common')?.score,expected);
    assert.equal(p.affinities.some(x=>x.keyword==='historic-only'),false);
    assert.deepEqual([...p.reacted].sort((a,b)=>a-b),expected>4?[10,20]:[10]);
  }
  await profile(4);
  assert.deepEqual(await call('POST','/reputation/reaction-activity',{ids:[2],now:Date.now()}),{'2':{dayCount:1,weekCount:1}});
  assert.deepEqual(await call('POST','/posts/20/like',{userId:2}),{liked:false,count:1});
  assert.deepEqual(await call('POST','/posts/20/star',{userId:2}),{starred:false,count:0});
  await profile(4);
  assert.deepEqual(await call('POST','/posts/20/like',{userId:2}),{liked:true,count:2});
  assert.deepEqual(await call('POST','/posts/20/star',{userId:2}),{starred:true,count:1});
  await profile(8);
  assert.ok(db.prepare('SELECT created_at FROM likes WHERE user_id=2 AND post_id=20').get().created_at >= now);
});
