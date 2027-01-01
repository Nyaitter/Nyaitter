'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { classifyPostGenres } = require('../../services/PostGenreService');
const { extractViewContent, EXTRACTION_VERSION } = require('../../utils/viewContent');
const keywordService = require('../../services/PostKeywordService');
let tokenizeCalls = 0;
// Measure whether the backfill reaches the tokenizer without loading its
// large dictionary. The real tokenizer has its existing service tests.
keywordService.extractPostKeywords = async () => { tokenizeCalls++; return ['ゲーム']; };
const PostKeywordBackfillService = require('../../services/PostKeywordBackfillService');
const timelineCacheManager = require('../../utils/TimelineCacheManager');

const pgModule = process.env.NYAITTER_TEST_PGLITE_MODULE;
async function fixture(t) {
  const { PGlite } = require(pgModule);
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE posts (
      id int PRIMARY KEY, user_id int NOT NULL DEFAULT 1, content text, view_content text,
      tags jsonb, genres jsonb, tags_generated_at timestamptz, extraction_version int,
      created_at timestamptz DEFAULT NOW()
    );
    CREATE INDEX post_extract_version_idx ON posts(extraction_version,id);
    CREATE INDEX post_missing_view_idx ON posts(id) WHERE view_content IS NULL;
    CREATE TABLE post_impression_metrics (
      post_id int PRIMARY KEY, impression_view_count int, impression_reaction_count int,
      impression_detail_count int, impression_raw_count int
    );
  `);
  const adapter = new PostgresAdapter({});
  const calls = [];
  const query = async (sql, args) => { calls.push(String(sql)); return pg.query(sql, args); };
  adapter.pool = { query, async connect() { return {query, release() {}}; } };
  const affinity = {keywords:0, genres:0, archives:0};
  adapter._adjustUserKeywordAffinitiesForTags = async () => { affinity.keywords++; };
  adapter._adjustUserGenreAffinitiesForGenres = async () => { affinity.genres++; };
  adapter._invalidatePostBodyArchive = async () => { affinity.archives++; };
  adapter._invalidateAffinityCaches = () => {};
  const jobs = [];
  const service = new PostKeywordBackfillService({postActionQueue:{enqueue(_name, job){jobs.push(job);}}});
  const drain = async () => { while(jobs.length) await jobs.shift()(); };
  return {pg,adapter,calls,service,drain,affinity};
}

const body = '[color=red]ゲーム[/color] と [リンク](https://secret.example) `hidden`';
const validGenres = classifyPostGenres(['ゲーム']);
const timestamp = '2026-12-15T00:00:00.123456Z';

test('PG sweep repairs all 27 persisted NULL views, no tokenization or affinity/timestamp churn', {skip: !pgModule}, async t => {
  const {pg,adapter,calls,service,drain,affinity} = await fixture(t);
  const before=tokenizeCalls;
  for(let id=1;id<=27;id++) {
    await pg.query('INSERT INTO posts(id,content,view_content,tags,genres,tags_generated_at,extraction_version) VALUES($1,$2,NULL,$3,$4,$5,$6)',
      [id,body,JSON.stringify(['ゲーム']),JSON.stringify(validGenres),timestamp,EXTRACTION_VERSION]);
  }
  const raw = (await pg.query('SELECT * FROM posts WHERE id=1')).rows[0];
  const publicPost = adapter._normalizePost(raw);
  assert.equal(publicPost.view_content,extractViewContent(body));
  assert.equal(PostKeywordBackfillService.needsExtraction(publicPost),false,
    'reproduces the legacy normalized-row skip bug');
  assert.equal(Object.hasOwn(publicPost,'extraction_revision'),false);
  adapter._getPostCache()?.set(1,publicPost);
  timelineCacheManager.setPayload('backfill:view:fixture',{posts:[{id:1,content:body}]},null,{mode:'timeline',tab:'foryou',viewerId:1});
  t.after(()=>timelineCacheManager.clear());
  assert.equal(await service.sweep(adapter,{limit:100}),27);
  await drain();
  assert.equal(await service.sweep(adapter,{limit:100}),0);
  const {rows}=await pg.query('SELECT view_content,tags,genres,tags_generated_at::text AS generated,extraction_version FROM posts ORDER BY id');
  assert.equal(rows.length,27);
  assert.ok(rows.every(row=>row.view_content===extractViewContent(body)));
  assert.ok(rows.every(row=>row.generated.includes('00:00:00.123456')));
  for(const row of rows){
    assert.deepEqual(row.tags,['ゲーム']);assert.deepEqual(row.genres,validGenres);
    assert.equal(row.extraction_version,EXTRACTION_VERSION);
  }
  assert.equal(tokenizeCalls,before);
  assert.deepEqual(affinity,{keywords:0,genres:0,archives:0});
  assert.equal(timelineCacheManager.getPayload('backfill:view:fixture'),null);
  const updates=calls.filter(sql=>sql.startsWith('UPDATE posts SET'));
  assert.equal(updates.length,27);
  assert.ok(updates.every(sql=>/^UPDATE posts SET view_content = \$1 WHERE/.test(sql)));
  assert.ok(calls.filter(sql=>sql.includes('xmin::text = $2 FOR UPDATE')).length===27);
  assert.equal(Object.hasOwn(adapter._getPostCache()?.get(1)||{},'extraction_revision'),false);
});

test('PG guarded view repair loses safely to a concurrent edit between raw read and write', {skip: !pgModule}, async t=>{
  const {pg,adapter,service,drain}=await fixture(t);
  await pg.query('INSERT INTO posts(id,content,view_content,tags,genres,tags_generated_at,extraction_version) VALUES(1,$1,NULL,$2,$3,$4,$5)',
    [body,JSON.stringify(['ゲーム']),JSON.stringify(validGenres),timestamp,EXTRACTION_VERSION]);
  const before=tokenizeCalls;
  const update=adapter.updatePost.bind(adapter);
  adapter.updatePost=async(...args)=>{
    await pg.query('UPDATE posts SET content=$1,view_content=$1,tags=$2,tags_generated_at=NOW() WHERE id=1',
      ['edited',JSON.stringify(['edited'])]);
    return update(...args);
  };
  assert.equal(await service.sweep(adapter),1);
  await drain();
  const {rows:[row]}=await pg.query('SELECT * FROM posts WHERE id=1');
  assert.equal(row.content,'edited');assert.equal(row.view_content,'edited');
  assert.deepEqual(row.tags,['edited']);assert.equal(tokenizeCalls,before);
  assert.equal(await service.sweep(adapter),0);
});

test('PG NULL view with missing tags timestamp still generates keywords; missing genre alone uses existing tags', {skip: !pgModule}, async t=>{
  const {pg,adapter,service,drain,affinity}=await fixture(t);
  await pg.query('INSERT INTO posts(id,content,view_content,tags,genres,tags_generated_at,extraction_version) VALUES(1,$1,NULL,$2,$3,NULL,$4)',
    [body,'[]','[]',EXTRACTION_VERSION]);
  await pg.query('INSERT INTO posts(id,content,view_content,tags,genres,tags_generated_at,extraction_version) VALUES(2,$1,NULL,$2,$3,$4,$5)',
    [body,JSON.stringify(['ゲーム']),'[]',timestamp,EXTRACTION_VERSION]);
  const before=tokenizeCalls;
  assert.equal(await service.sweep(adapter),2);await drain();
  const {rows}=await pg.query('SELECT *,tags_generated_at::text AS generated FROM posts ORDER BY id');
  assert.equal(rows[0].view_content,extractViewContent(body));
  assert.deepEqual(rows[0].tags,['ゲーム']);
  assert.ok(rows[0].tags_generated_at);
  assert.deepEqual(rows[1].tags,['ゲーム']);
  assert.ok(rows[1].generated.includes('00:00:00.123456'));
  assert.deepEqual(rows[1].genres,validGenres);
  assert.equal(tokenizeCalls,before+1);
  assert.equal(affinity.keywords,2,'only missing keywords update affinities');
  assert.equal(await service.sweep(adapter),0);
});

test('PG full extraction also skips cache and affinity updates when edit wins after the final read', {skip: !pgModule}, async t=>{
  const {pg,adapter,service,drain,affinity}=await fixture(t);
  await pg.query('INSERT INTO posts(id,content,view_content,tags,genres,tags_generated_at,extraction_version) VALUES(1,$1,NULL,$2,$3,NULL,$4)',
    [body,'[]','[]',EXTRACTION_VERSION]);
  const update=adapter.updatePost.bind(adapter);
  adapter.updatePost=async(...args)=>{
    await pg.query('UPDATE posts SET content=$1,view_content=$1,tags=$2,tags_generated_at=NOW() WHERE id=1',
      ['new content',JSON.stringify(['new content'])]);
    return update(...args);
  };
  const before=tokenizeCalls;
  await service.sweep(adapter);await drain();
  const {rows:[row]}=await pg.query('SELECT * FROM posts WHERE id=1');
  assert.equal(tokenizeCalls,before+1);
  assert.equal(row.view_content,'new content');
  assert.deepEqual(row.tags,['new content']);
  assert.deepEqual(affinity,{keywords:0,genres:0,archives:0});
  assert.equal(await service.sweep(adapter),0);
});

test('PG full and genre-only guarded writes consistently invalidate cached joined projections', {skip: !pgModule}, async t=>{
  const {pg,adapter,service,drain}=await fixture(t);
  await pg.query('INSERT INTO posts(id,content,view_content,tags,genres,tags_generated_at,extraction_version) VALUES(1,$1,NULL,$2,$3,NULL,$4)',
    [body,'[]','[]',EXTRACTION_VERSION]);
  await pg.query('INSERT INTO posts(id,content,view_content,tags,genres,tags_generated_at,extraction_version) VALUES(2,$1,$2,$3,$4,$5,$6)',
    [body,extractViewContent(body),JSON.stringify(['ゲーム']),'[]',timestamp,EXTRACTION_VERSION]);
  timelineCacheManager.clear();
  t.after(()=>timelineCacheManager.clear());
  for(const id of [1,2]){
    const name='backfill:author:'+id;
    timelineCacheManager.setIds(name,
      {ids:[id],posts:[{id,userId:1,author:{id:1,name:'fixture author'},genres:[]}],has_more:false,next_cursor:null},
      null,{mode:'timeline',tab:'foryou',viewerId:1});
    assert.equal(timelineCacheManager.getIds(name).posts[0].author.name,'fixture author');
    assert.equal(service.enqueueById(adapter,id),true);
  }
  await drain();
  assert.equal(timelineCacheManager.getIds('backfill:author:1'),null);
  assert.equal(timelineCacheManager.getIds('backfill:author:2'),null);
  assert.equal(adapter._getPostCache()?.get(1),null);
  assert.equal(adapter._getPostCache()?.get(2),null);
});
