'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, readFile, rm } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const { postRowColumns, normalizePostRow } = require('../adapters/database/postgres/sections/postRows');
const LocalStorageAdapter = require('../adapters/storage/local/LocalStorageAdapter');
const SessionManager = require('../services/auth/SessionManager');
const uploads = require('./uploads');

test('添付参照の狭い投影は認証済みHTTP利用箇所の表示契約を維持する', {
  skip: !process.env.NYAITTER_TEST_PGLITE_MODULE && !process.env.NYAITTER_TEST_ATTACHMENT_PG_URL,
}, async t => {
  // Native PG must be a disposable, empty test database. PGlite is the default isolated option.
  let pool;
  if (process.env.NYAITTER_TEST_ATTACHMENT_PG_URL) {
    assert.ok(['127.0.0.1','localhost'].includes(new URL(process.env.NYAITTER_TEST_ATTACHMENT_PG_URL).hostname),'test DB must be local');
    const { Pool } = require('pg');
    pool = new Pool({ connectionString: process.env.NYAITTER_TEST_ATTACHMENT_PG_URL });
    t.after(()=>pool.end());
  } else {
    const { PGlite } = require(process.env.NYAITTER_TEST_PGLITE_MODULE);
    pool=new PGlite(); await pool.waitReady; t.after(()=>pool.close());
  }
  const exec=sql=>typeof pool.exec==='function'?pool.exec(sql):pool.query(sql);
  const migration=await readFile(path.join(__dirname,'../migrations/105_attachment_lifecycle.sql'),'utf8');
  const functions=migration.slice(migration.indexOf('CREATE OR REPLACE FUNCTION ny_asset_key'),migration.indexOf('CREATE OR REPLACE FUNCTION ny_report_keys'));
  await exec(`
    CREATE TABLE users (id int PRIMARY KEY, name text, icon_data text, header_image text);
    CREATE TABLE posts (
      id int PRIMARY KEY, user_id int NOT NULL, content text, view_content text, tags jsonb, genres jsonb,
      tags_generated_at timestamptz, extraction_version int, attachments jsonb, mask boolean, mask_reason text,
      language text, lock boolean, age_rating int, announcement boolean, group_id uuid, group_announcement boolean,
      scheduled_at timestamptz, reply_control text, reply_to int, repost_to int, like_count int, star_count int,
      repost_count int, reply_count int, impression_view_count int, impression_reaction_count int,
      impression_detail_count int, impression_raw_count int, recommendation_penalty int,
      created_at timestamptz DEFAULT NOW(), post_options jsonb
    );
    CREATE TABLE group_dms (id text PRIMARY KEY, host_id int NOT NULL, member int[] NOT NULL, unread jsonb NOT NULL, icon_data text);
    CREATE TABLE group_dm_messages (dm_id text NOT NULL, body jsonb NOT NULL);
    CREATE TABLE groups (id uuid PRIMARY KEY, owner_id int NOT NULL, name text NOT NULL, visibility text NOT NULL, deleted_at timestamptz, icon_data text, header_image text);
    CREATE TABLE spaces (id uuid PRIMARY KEY, owner_id int NOT NULL, name text NOT NULL, visibility text NOT NULL, icon_data text, header_image text);
    CREATE TABLE hub_emoji_sets (id text PRIMARY KEY, owner_id int NOT NULL, created_at bigint NOT NULL, data jsonb NOT NULL);
  `);
  await exec(functions);
  await exec('CREATE INDEX posts_attachment_keys ON posts USING gin (ny_attachment_keys(attachments)) WHERE attachments IS NOT NULL;');
  await exec('BEGIN;' + await readFile(path.join(__dirname,'../migrations/135_post_impression_metrics.sql'),'utf8') + 'COMMIT;');

  const db=new InMemoryAdapter();
  const owner=await db.createUser({name:'owner'});
  const author=await db.createUser({name:'other'});
  const blocked=await db.createUser({name:'blocked'});
  await db.toggleFollow(owner.id,author.id);
  await db.updateUserProfile(blocked.id,{block:[owner.id]});
  const folder='attachments/'+owner.id+'/';
  const uploadDir=await mkdtemp(path.join(os.tmpdir(),'nyaitter-usage-projection-'));
  t.after(()=>rm(uploadDir,{recursive:true,force:true}));
  const storage=new LocalStorageAdapter({uploadDir});
  const absentGroup='00000000-0000-0000-0000-000000000011';

  const fixtures=[
    {id:1, label:'public',user:author.id,visible:true},
    {id:2, label:'locked',user:author.id,lock:true,visible:false},
    {id:3, label:'followers',user:author.id,options:{visibility:'followers'},visible:true},
    {id:4, label:'mutual',user:author.id,options:{visibility:'mutual'},visible:false},
    {id:5, label:'private',user:author.id,options:{visibility:'private'},visible:false},
    {id:6, label:'schedule',user:author.id,scheduled:'2099-01-01',visible:false},
    {id:7, label:'group',user:author.id,group:absentGroup,visible:false},
    {id:8, label:'target',user:owner.id,options:{visibilityTargets:[5]},visible:false},
    {id:9, label:'owned',user:owner.id,lock:true,options:{visibility:'private'},visible:true},
    {id:10,label:'reply',user:author.id,lock:true,reply:9,visible:true},
    {id:11,label:'blocked',user:blocked.id,visible:false},
  ];
  for (const row of fixtures) {
    const key=folder+row.label+'.png';
    await storage.uploadToId({key,file:Buffer.from(row.label)});
    await pool.query(`INSERT INTO posts(id,user_id,content,view_content,tags,genres,attachments,lock,age_rating,group_id,
      scheduled_at,reply_to,post_options) VALUES($1,$2,$3,$3,'[]','[]',$4::jsonb,$5,0,$6,$7,$8,$9::jsonb)`,
      [row.id,row.user,'long synthetic body '+row.label,JSON.stringify([{key}]),Boolean(row.lock),row.group||null,row.scheduled||null,row.reply||null,JSON.stringify(row.options||{})]);
  }
  await storage.uploadToId({key:folder+'orphan.png',file:Buffer.from('orphan')});
  // Old DB-only attachment names can be queried by reference cleanup, but are
  // not valid storage paths on the media API. Keep this fixture SQL-only.
  const legacyKey=folder+'_legacy.png';
  await pool.query('INSERT INTO posts(id,user_id,content,attachments,post_options) VALUES($1,$2,$3,$4::jsonb,$5::jsonb)',
    [12,author.id,'legacy fixture',JSON.stringify([{key:legacyKey}]),JSON.stringify({visibility:'followers'})]);

  // The complete old projection is used as a same-database reference; both paths use the same authorization.
  const candidate=Object.create(PostgresAdapter.prototype), old=Object.create(PostgresAdapter.prototype);
  let observedSql='';
  const observedSingles=[];
  const isBatch=q=>typeof q==='string'&&q.includes(' AS _attachment_keys')&&q.includes('FROM posts p');
  const isSingle=q=>typeof q==='string'&&q.includes('FROM posts p')&&q.includes('LIMIT 10')&&!isBatch(q)
    && (q.includes('ny_attachment_keys(p.attachments) @>')||q.includes('p.attachments @>'));
  candidate.pool={query(q,params){if(isBatch(q))observedSql=q;if(isSingle(q))observedSingles.push(q);return pool.query(q,params);}};
  old.pool={query(q,params){
    if(isBatch(q)||isSingle(q)){
      const from=q.indexOf('FROM posts p');
      q=`SELECT ${postRowColumns('p')}${isBatch(q)?', ny_attachment_keys(p.attachments) AS _attachment_keys':''} `+q.slice(from);
    }
    return pool.query(q,params);
  }};
  let adapter=old;
  db.findAttachmentUsageBatch=(...args)=>adapter.findAttachmentUsageBatch(...args);
  db.findAttachmentReferences=(...args)=>adapter.findAttachmentReferences(...args);
  // Single-file authorization can load a referenced post or reply parent.
  // Provide the same real SQL fixture rows to both old and new projections.
  db.getPostsByIds=async ids=>ids.length?(await pool.query(`SELECT ${postRowColumns('p')} FROM posts p WHERE p.id = ANY($1::int[])`,[ids])).rows.map(normalizePostRow):[];
  db.getPostById=async id=>(await db.getPostsByIds([id]))[0]||null;
  const app=express();
  app.use(express.json());app.locals.dbAdapter=db;app.locals.storageAdapter=storage;app.use('/uploads',uploads);
  const server=await new Promise(resolve=>{const s=app.listen(0,'127.0.0.1',()=>resolve(s));});
  t.after(async()=>{server.closeAllConnections();await new Promise(resolve=>server.close(resolve));});
  const session=await new SessionManager({dbAdapter:db}).createSession(owner.id,{});
  const origin='http://127.0.0.1:'+server.address().port;
  const request=async()=>{
    const res=await fetch(origin+'/uploads/storage?limit=100',{headers:{cookie:'nyaitter_session='+session.token}});
    assert.equal(res.status,200);return res.json();
  };
  const baseline=await request();adapter=candidate;const actual=await request();
  assert.deepEqual(actual,baseline);
  assert.match(observedSql,/p\.post_options/);
  assert.doesNotMatch(observedSql,/\bpost_impression_metrics\b|p\.content\b|p\.view_content\b|p\.tags\b/);
  const files=new Map(actual.files.map(file=>[file.id,file]));
  for(const fixture of fixtures){
    const item=files.get(folder+fixture.label+'.png');
    assert.equal(item.usage_count,1,fixture.label);
    assert.deepEqual(item.usages,fixture.visible?[{type:'post',id:String(fixture.id)}]:[],fixture.label);
  }
  assert.equal(files.get(folder+'orphan.png').usage_count,0);
  // The media endpoint uses the same authorization logic on single references,
  // including both the indexed and legacy-key queries. Compare the actual GET
  // body, headers and conditional GET result through the real endpoint.
  async function readMedia(fileId, etag=undefined){
    const headers={cookie:'nyaitter_session='+session.token};
    if(etag!==undefined)headers['if-none-match']=etag;
    const res=await fetch(origin+'/uploads/file?file_id='+encodeURIComponent(fileId),{headers});
    return {status:res.status,etag:res.headers.get('etag'),cache:res.headers.get('cache-control'),
      type:res.headers.get('content-type'),body:await res.text()};
  }
  for(const fixture of [...fixtures,{label:'orphan'}]){
    const key=folder+fixture.label+'.png';
    adapter=old;
    const before=await readMedia(key);
    const beforeRevalidate=await readMedia(key,before.etag||'*');
    adapter=candidate;
    const after=await readMedia(key);
    const afterRevalidate=await readMedia(key,after.etag||'*');
    assert.deepEqual(after,before,fixture.label);
    assert.deepEqual(afterRevalidate,beforeRevalidate,fixture.label+' conditional');
    if(after.status===200)assert.equal(afterRevalidate.status,304,fixture.label);
    if(after.status===403)assert.equal(afterRevalidate.status,403,fixture.label);
  }
  const legacyOld=await old.findAttachmentReferences(legacyKey,{includeDms:false});
  const legacyNext=await candidate.findAttachmentReferences(legacyKey,{includeDms:false});
  const relevant=({id,userId,visibility,visibilityTargets,lock,ageRating,groupId,scheduledAt,replyTo,repostTo})=>({id,userId,visibility,visibilityTargets,lock,ageRating,groupId,scheduledAt,replyTo,repostTo});
  assert.deepEqual(legacyNext.posts.map(relevant),legacyOld.posts.map(relevant));
  assert.equal(legacyNext.posts[0]?.id,12);
  assert.ok(observedSingles.some(q=>q.includes('ny_attachment_keys(p.attachments) @>')));
  assert.ok(observedSingles.some(q=>q.includes('p.attachments @>')));
  for(const sql of observedSingles){
    // The reference-query WHERE clause still necessarily uses attachments;
    // the SELECT projection must not include any body/metric/attachment fields.
    const projection=sql.slice(0,sql.indexOf('FROM posts p'));
    assert.match(projection,/p\.post_options/);
    assert.doesNotMatch(projection,/\bpost_impression_metrics\b|p\.content\b|p\.view_content\b|p\.tags\b|p\.attachments\b/);
  }

  await t.test('プール内プロフィール画像の公開判定は最新の参照を一括で確認する', async () => {
    const parent = await db.createUser({ name: 'parent' });
    const first = await db.createUser({
      auth_provider: 'imposter', settings: { imposter: { parent_id: parent.id, members: [] } },
    });
    const last = await db.createUser({
      auth_provider: 'imposter', settings: { imposter: { parent_id: parent.id, members: [] } },
    });
    const key = `attachments/${parent.id}/profile.png`;
    await storage.uploadToId({ key, file: Buffer.from('profile') });
    await pool.query('INSERT INTO users (id, header_image) VALUES ($1, NULL), ($2, $3), ($4, $3)',
      [first.id, last.id, key, blocked.id]);

    const lookups = [];
    const getUserById = db.getUserById.bind(db);
    db.getUserById = (id, options) => {
      if (options?.fresh) lookups.push(id);
      return getUserById(id, options);
    };
    db.hasProfileImageReference = async (fileId, ids) => {
      lookups.push([fileId, ids]);
      return candidate.hasProfileImageReference(fileId, ids);
    };
    async function readProfile(etag) {
      lookups.length = 0;
      const res = await fetch(origin + '/uploads/file?file_id=' + encodeURIComponent(key),
        { headers: etag ? { 'if-none-match': etag } : {} });
      assert.deepEqual(lookups, [parent.id, [key, [first.id, last.id]]]);
      return res;
    }

    const header = await readProfile();
    assert.equal(header.status, 200);
    assert.equal(await header.text(), 'profile');
    const etag = header.headers.get('etag');
    assert.ok(etag);
    await pool.query('UPDATE users SET header_image = NULL, icon_data = $2 WHERE id = $1', [last.id, key]);
    assert.equal((await readProfile(etag)).status, 304);
    await pool.query('UPDATE users SET icon_data = NULL WHERE id = $1', [last.id]);
    assert.equal((await readProfile(etag)).status, 403);
  });
});
