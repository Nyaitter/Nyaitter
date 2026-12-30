'use strict';
const assert=require('node:assert/strict');
const {test}=require('node:test');
const {DatabaseSync}=require('node:sqlite');
const {pathToFileURL}=require('node:url');
const path=require('node:path');
const {historyQuery,mapHistoryRows}=require('./noteConsensusHistory');
const {reputationProfileQuery}=require('./reputation');

function binding(sqlite){
  return {prepare(sql){let args=[];return{
    bind(...values){args=values;return this;},
    async all(){return {results:sqlite.prepare(sql).all(...args)};},
    async first(){return sqlite.prepare(sql).get(...args)||null;},
    async run(){const info=sqlite.prepare(sql).run(...args);return {meta:{changes:info.changes,last_row_id:Number(info.lastInsertRowid)}};},
  };},async batch(stmts){return Promise.all(stmts.map(s=>s.all()));}};
}

test('D1 Workerの本物SQLが非公開・未確定・事後評価・同じ投稿・legacy票を除く',async()=>{
  const sqlite=new DatabaseSync(':memory:');
  sqlite.exec(`CREATE TABLE community_notes(id INTEGER PRIMARY KEY,post_id INTEGER,user_id INTEGER,status TEXT,created_at TEXT);
   CREATE TABLE posts(id INTEGER PRIMARY KEY,user_id INTEGER,group_id TEXT,scheduled_at TEXT,lock INTEGER,post_options TEXT);
   CREATE TABLE users(id INTEGER PRIMARY KEY,settings TEXT);
   CREATE TABLE note_ratings(note_id INTEGER,user_id INTEGER,helpful INTEGER,updated_at TEXT,PRIMARY KEY(note_id,user_id));
   CREATE TABLE note_vote_admissions(note_id INTEGER,user_id INTEGER,revision INTEGER,admitted_at TEXT,authorized INTEGER,legacy INTEGER,evidence_ref TEXT,relation_manifest TEXT,PRIMARY KEY(note_id,user_id,revision));
   CREATE INDEX note_ratings_user ON note_ratings(user_id);
   INSERT INTO users VALUES(9,'{}'),(10,'{"lock":true}');
   INSERT INTO posts VALUES(1,9,NULL,NULL,0,'{}'),(2,9,NULL,NULL,0,'{}'),(3,9,NULL,NULL,1,'{}'),(4,9,'grp',NULL,0,'{}'),
     (5,9,NULL,'2026-01-01',0,'{}'),(6,10,NULL,NULL,0,'{}'),(7,9,NULL,NULL,0,'{"visibility":"followers"}'),(8,9,NULL,NULL,0,'{}');
  `);
  const cutoff='2026-12-01T00:00:00.000Z',old='2026-11-01T00:00:00.000Z';
  const priorRows=[
    [1,1,100,'public',old,old,old,1,0],
    [2,2,100,'rejected',old,old,'2026-11-01 00:00:00',1,0], // mixed timestamp format
    [3,3,100,'public',old,old,old,1,0],
    [4,4,100,'public',old,old,old,1,0],
    [5,5,100,'public',old,old,old,1,0],
    [6,6,100,'public',old,old,old,1,0],
    [7,7,100,'public',old,old,old,1,0],
    [8,8,100,'limited',old,old,old,1,0],
    [9,8,100,'public',old,'2026-12-02','2026-12-02',1,0],
    [10,8,100,'public',old,old,old,0,0],
    [11,8,100,'public',old,old,old,1,1],
    [12,8,100,'public',old,old,old,1,0],
  ];
  for(const [n,p,a,status,created,updated,admitted,authorized,legacy] of priorRows){
    sqlite.prepare('INSERT INTO community_notes VALUES(?,?,?,?,?)').run(n,p,a,status,created);
    sqlite.prepare('INSERT INTO note_ratings VALUES(?,?,?,?)').run(n,1,1,updated);
    sqlite.prepare('INSERT INTO note_vote_admissions VALUES(?,?,?,?,?,?,?,?)').run(n,1,1,admitted,authorized,legacy,'evidence','{}');
  }
  // A flood of private notes must not fill the settled public-history cap.
  for(let n=21;n<=320;n++)sqlite.prepare('INSERT INTO community_notes VALUES(?,?,?,?,?)').run(n,3,100,'public',old);
  const input={noteId:400,postId:8,before:cutoff,userIds:[1]};
  const worker=(await import(pathToFileURL(path.join(__dirname,'../../../workers/d1-proxy/src/index.js')).href)).default;
  const response=await worker.fetch(new Request('https://d1-proxy.test/community-notes/consensus-history',{
    method:'POST',headers:{authorization:'Bearer test-token','content-type':'application/json'},body:JSON.stringify(input),
  }),{DB:binding(sqlite),AUTH_TOKEN:'test-token'});
  const rows=await response.json();assert.equal(response.status,200,JSON.stringify(rows));
  assert.deepEqual(rows.map(r=>r.noteId),[2,1]);
  const q=historyQuery({...input,postId:999},'sqlite');
  assert.deepEqual(mapHistoryRows(sqlite.prepare(q.sql).all(...q.values)).map(r=>r.noteId),[12,2,1]);
  sqlite.close();
});

test('除外スコープの信頼集計は trust_ranks と曖昧な user_id を作らない',()=>{
  const query=reputationProfileQuery('sqlite',false,true);
  const db=new DatabaseSync(':memory:');
  db.exec(`CREATE TABLE reputation_events(user_id INTEGER,dimension TEXT,day TEXT,amount REAL,successes INTEGER,cap REAL,scope TEXT,metadata TEXT);
    CREATE TABLE reputation_daily(user_id INTEGER,dimension TEXT,day TEXT,cap REAL,positive REAL,negative REAL,successes INTEGER,uncapped_positive REAL,uncapped_successes INTEGER);
    CREATE TABLE trust_ranks(user_id INTEGER,rank TEXT);
    INSERT INTO reputation_daily VALUES(1,'trust',date('now'),-1,3,0,1,3,1);
    INSERT INTO trust_ranks VALUES(1,'Neutral');`);
  const rows=db.prepare(query).all(1,'note:1');
  assert.equal(rows[0].user_id,1);
  assert.equal(rows[0].score,3);
  db.close();
});
