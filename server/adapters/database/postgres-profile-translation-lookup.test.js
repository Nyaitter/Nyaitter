'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { indexTerms, normalizeText } = require('../../utils/textLanguage');

let PGlite;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try { ({ PGlite } = require(candidate)); break; } catch (_) { /* try next */ }
}
const migration = fs.readFileSync(path.join(__dirname, '../../migrations/132_profile_stats_and_translation_lookup.sql'), 'utf8');
const counterMigration = fs.readFileSync(path.join(__dirname, '../../migrations/134_profile_post_counts.sql'), 'utf8');
const translationSchema = fs.readFileSync(path.join(__dirname, '../../migrations/049_post_language_translations.sql'), 'utf8');

async function fixture(t) {
  const db = new PGlite();
  t.after(() => db.close());
  await db.waitReady;
  await db.exec(`
    CREATE TABLE posts(id bigint PRIMARY KEY, user_id bigint NOT NULL, content text, attachments jsonb,
      group_id uuid, scheduled_at timestamptz, post_options jsonb NOT NULL DEFAULT '{}');
    CREATE TABLE follows(follower_id bigint, following_id bigint);
    CREATE TABLE user_keyword_affinities(user_id bigint NOT NULL, keyword text NOT NULL, score numeric NOT NULL, updated_at timestamptz NOT NULL);
    CREATE INDEX idx_user_keyword_affinities_user_score ON user_keyword_affinities(user_id,score DESC,keyword);
    CREATE TABLE pinned_posts(user_id bigint,post_id bigint,created_at timestamptz);
    CREATE TABLE groups(id uuid PRIMARY KEY,name text,description text,icon_data text,visibility text,deleted_at timestamptz,created_at timestamptz);
    CREATE TABLE group_memberships(user_id bigint,group_id uuid,status text,joined_at timestamptz);
  `);
  await db.exec(translationSchema);
  await db.exec(migration);
  await db.exec(migration);
  await db.exec(counterMigration);
  const adapter = new PostgresAdapter({});
  adapter.pool = db;
  return { db, adapter };
}

test('public profile counts only published unscoped posts and actual image/video attachments, including system user', { skip: !PGlite }, async t => {
  const { db, adapter } = await fixture(t);
  const group = '00000000-0000-0000-0000-000000000001';
  const attachments = [null, [], [{type:'image'}], [{type:'video'},{type:'file'}], [{type:'file'}], {type:'image'}, [[{type:'image'}]], [{type:['image']}], [{type:null}], [{type:'image'},{type:'video'}]];
  for (const [index, value] of attachments.entries()) await db.query('INSERT INTO posts(id,user_id,attachments) VALUES($1,1,$2)', [index + 1, JSON.stringify(value)]);
  await db.query(`INSERT INTO posts(id,user_id,attachments,group_id,scheduled_at,post_options) VALUES
    (11,1,'[{"type":"image"}]',NULL,NULL,'{"visibility":"private"}'),
    (12,1,'[{"type":"video"}]',NULL,NULL,'{"visibility":"public","visibilityTargets":[2]}'),
    (13,1,'[{"type":"image"}]',$1,NULL,'{}'),
    (14,1,'[{"type":"image"}]',NULL,NOW(),'{}'),
    (15,1,'[{"type":"image"}]',NULL,NULL,'{"visibilityTargets":{}}'),
    (16,1,'[{"type":"image"}]',NULL,NULL,'{"visibilityTargets":null}'),
    (17,1,'[{"type":"image"}]',NULL,NULL,'{"visibility":"public","visibilityTargets":[]}'),
    (18,-1,'[{"type":"video"}]',NULL,NULL,'{}'),
    (19,-1,NULL,NULL,NULL,'{}')`, [group]);
  await db.exec(`INSERT INTO follows VALUES (1,2),(2,1),(3,1);
    INSERT INTO pinned_posts VALUES (1,1,NOW()-interval '1 second'),(1,2,NOW());
    INSERT INTO groups VALUES ('00000000-0000-0000-0000-000000000001','Visible','Info','icon','open',NULL,NOW()),
      ('00000000-0000-0000-0000-000000000002','Hidden','','icon','private',NULL,NOW());
    INSERT INTO group_memberships VALUES (1,'00000000-0000-0000-0000-000000000001','active',NOW()),
      (1,'00000000-0000-0000-0000-000000000002','active',NOW());`);
  const expectedMedia = await db.query(`SELECT COUNT(*)::int AS count FROM posts
    WHERE user_id=1 AND group_id IS NULL AND scheduled_at IS NULL
      AND COALESCE(post_options->>'visibility','public')='public'
      AND COALESCE(post_options->'visibilityTargets','[]')='[]'
      AND CASE WHEN jsonb_typeof(attachments)='array' THEN EXISTS (SELECT 1 FROM jsonb_array_elements(attachments) a WHERE a->>'type' IN ('image','video')) ELSE false END`);
  const stats = await adapter.getPublicProfileStats(1);
  assert.equal(stats.postCount, 11);
  assert.equal(stats.mediaCount, expectedMedia.rows[0].count);
  assert.equal(stats.mediaCount, 4);
  assert.equal(stats.followingCount, 1);
  assert.equal(stats.followerCount, 2);
  assert.equal(stats.pinnedPostId, 2);
  assert.deepEqual(stats.groupBadges, [{id:group,name:'Visible',icon_data:'icon',badge_summary:'Info'}]);
  assert.equal((await adapter.getPublicProfileStats(-1)).postCount, 2);
  assert.equal((await adapter.getPublicProfileStats(-1)).mediaCount, 1);
  assert.equal((await adapter.getPublicProfileStats(-2)).postCount, 0);
  assert.equal((await adapter.getPublicProfileStats(0)).postCount, 0);
  const rows = await db.query('SELECT indexname FROM pg_indexes WHERE tablename IN (\'posts\',\'translations\')');
  const indexes = rows.rows.map(r=>r.indexname);
  assert.ok(!indexes.includes('idx_posts_public_profile_count'));
  assert.ok(!indexes.includes('idx_posts_public_profile_media_count'));
  assert.ok(indexes.includes('translations_candidate_covering_idx'));
  assert.ok(!indexes.includes('translations_fuzzy_idx'));
  const affinityIndex=await db.query("SELECT indexdef FROM pg_indexes WHERE indexname='idx_user_keyword_affinities_user_score'");
  assert.match(affinityIndex.rows[0].indexdef,/INCLUDE \(updated_at\)/);
});

test('profile cache coalesces cold reads and never restores a superseded result', async t => {
  const adapter = new PostgresAdapter({});
  const pending = [];
  adapter.pool = { query() { return new Promise(resolve => pending.push(resolve)); } };
  const a = adapter.getPublicProfileStats(-1);
  const b = adapter.getPublicProfileStats(-1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 1);
  adapter._invalidateProfileStatsCache(-1);
  const c = adapter.getPublicProfileStats(-1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(pending.length, 2);
  pending[1]({rows:[{post_count:8205}]});
  assert.equal((await c).postCount,8205);
  pending[0]({rows:[{post_count:0}]});
  assert.equal((await a).postCount,0);
  assert.equal((await b).postCount,0);
  assert.equal((await adapter.getPublicProfileStats(-1)).postCount,8205);
  assert.equal(pending.length,2);
});

test('profile cache is invalidated only after successful visibility edits commit', async () => {
  const adapter = new PostgresAdapter({});
  let committed = false;
  let invalidations = 0;
  adapter._invalidateProfileStatsCache = id => { assert.equal(id,1); assert.equal(committed,true); ++invalidations; };
  adapter._withTransaction = async fn => {
    committed=false;
    const result = await fn({query:async sql => ({rows:[sql.startsWith('UPDATE') ? {id:1,user_id:1,content:'fixture',attachments:[],post_options:{visibility:'private'}} : {user_id:1,tags:[],genres:[]} ]})});
    committed=true;
    return result;
  };
  assert.equal((await adapter.updatePost(1,{postOptions:{visibility:'private'}})).userId,1);
  assert.equal(invalidations,1);
  await adapter.updatePost(1,{lock:true});
  assert.equal(invalidations,1);
  adapter._withTransaction = async () => { throw new Error('rollback'); };
  await assert.rejects(adapter.updatePost(1,{postOptions:{visibility:'public'}}),/rollback/);
  assert.equal(invalidations,1);
});

test('translation candidates preserve exact hash, language, length, overlap threshold and equal-score limit', { skip: !PGlite }, async t => {
  const { db, adapter } = await fixture(t);
  const samples = [
    ['ja','en','こんにちは今日もいい天気ですね'],['ja','en','こんにちは明日もいい天気ですね'],
    ['ja','fr','こんにちは今日もいい天気ですね'],['en','ja','hello my friend'],['en','ja','hello my friends'],
    ['zh','ja','你好今天的天气不错'],['ru','ja','привет мой друг'],['ja','en','短い'],['ja','en','こんにち'],
  ];
  for (let i=0;i<samples.length;i++) {
    const [sourceLanguage,targetLanguage,sourceText] = samples[i];
    const sourceNormalized=normalizeText(sourceText),terms=indexTerms(sourceNormalized);
    await adapter.saveTranslation({sourceHash:`hash-${i}`,sourceText,sourceNormalized,sourceLanguage,targetLanguage,translatedText:`result-${i}`,terms,bigramCount:terms.length});
  }
  assert.equal((await adapter.findTranslationByHash('hash-0','en')).translatedText,'result-0');
  for (const [sourceLanguage,targetLanguage,text] of [...samples,[null,'en','こんにちは今日もいい天気ですね'],[null,'ja','hello my friend'],[null,'en','短い']]) {
    const source=normalizeText(text), terms=indexTerms(source),termCount=terms.length,minLength=Math.floor(source.length*.75),maxLength=Math.ceil(source.length*1.25);
    const found=await adapter.findTranslationCandidates({sourceLanguage,targetLanguage,terms,termCount,minLength,maxLength});
    const reference=(await db.query(`SELECT t.source_text AS "sourceText", t.source_normalized AS "sourceNormalized", t.source_language AS "sourceLanguage", t.target_language AS "targetLanguage", t.translated_text AS "translatedText",COUNT(*)::int AS shared FROM translation_terms tt JOIN translations t ON t.id=tt.translation_id WHERE tt.term=ANY($1::text[]) AND t.target_language=$2 AND ($3::text IS NULL OR t.source_language=$3) AND t.norm_length BETWEEN $4 AND $5 GROUP BY t.id HAVING COUNT(*)*10>=3*($6+t.bigram_count) ORDER BY shared DESC,t.id LIMIT 50`,[terms,targetLanguage,sourceLanguage,minLength,maxLength,termCount])).rows;
    assert.deepEqual(found,reference);
  }
  for(let i=0;i<55;i++) {
    const id=`tie-${String(i).padStart(2,'0')}`;
    await db.query(`INSERT INTO translations(id,source_hash,source_text,source_normalized,norm_length,bigram_count,source_language,target_language,translated_text,created_at) VALUES($1,$1,'tie','tie',3,2,'en','it',$1,0)`,[id]);
    await db.query('INSERT INTO translation_terms VALUES($1,\'ti\'),($1,\'ie\')',[id]);
  }
  const result=await adapter.findTranslationCandidates({sourceLanguage:'en',targetLanguage:'it',terms:['ti','ie','ti'],termCount:2,minLength:3,maxLength:3});
  assert.equal(result.length,50);
  assert.equal(result[0].translatedText,'tie-00');
  assert.equal(result[49].translatedText,'tie-49');
  assert.ok(result.every(row=>row.shared===2));
  await db.query(`DELETE FROM translation_terms WHERE translation_id='tie-00'`);
  assert.equal((await adapter.findTranslationCandidates({sourceLanguage:'en',targetLanguage:'it',terms:['ti','ie'],termCount:2,minLength:3,maxLength:3}))[0].translatedText,'tie-01');
  // Dense overlapping terms: query-side duplicates do not inflate counts, and
  // language/length/threshold filters must run before the top-50 selection.
  await db.query(`INSERT INTO translations(id,source_hash,source_text,source_normalized,norm_length,bigram_count,source_language,target_language,translated_text,created_at)
    SELECT 'dense-'||i,'dense-'||i,'dense-'||i,'dense-'||i,80+i%5,80+i%7,
      CASE WHEN i%3=0 THEN 'en' ELSE 'ja' END,CASE WHEN i%5=0 THEN 'fr' ELSE 'en' END,'dense-'||i,0
    FROM generate_series(1,100)i`);
  await db.query(`INSERT INTO translation_terms
    SELECT 'dense-'||i,'term-'||j FROM generate_series(1,100)i
    CROSS JOIN LATERAL generate_series(1,50+i%33)j`);
  const denseTerms=Array.from({length:80},(_,i)=>'term-'+(i+1));
  denseTerms.push('term-1','term-80');
  for(const sourceLanguage of [null,'ja','en']) {
    const args=[denseTerms,'en',sourceLanguage,80,83,80];
    const reference=(await db.query(`SELECT t.source_text AS "sourceText", t.source_normalized AS "sourceNormalized", t.source_language AS "sourceLanguage", t.target_language AS "targetLanguage", t.translated_text AS "translatedText",COUNT(*)::int AS shared FROM translation_terms tt JOIN translations t ON t.id=tt.translation_id WHERE tt.term=ANY($1::text[]) AND t.target_language=$2 AND ($3::text IS NULL OR t.source_language=$3) AND t.norm_length BETWEEN $4 AND $5 GROUP BY t.id HAVING COUNT(*)*10>=3*($6+t.bigram_count) ORDER BY shared DESC,t.id LIMIT 50`,args)).rows;
    const actual=await adapter.findTranslationCandidates({sourceLanguage,targetLanguage:'en',terms:denseTerms,termCount:80,minLength:80,maxLength:83});
    assert.ok(reference.length>0);
    assert.deepEqual(actual,reference);
  }
});

test('profile count table reflects bulk, visibility, owner, media, rollback, truncate and system rows', {skip: !PGlite}, async t => {
 const {db,adapter}=await fixture(t);
 const exact=async()=>{
   const actual=(await db.query('SELECT user_id,post_count::int,media_count::int FROM user_profile_post_counts ORDER BY user_id')).rows;
   const expected=(await db.query(`SELECT user_id,count(*)::int AS post_count,count(*) FILTER(WHERE profile_count_media(attachments))::int AS media_count
      FROM posts WHERE profile_count_visible(group_id,scheduled_at,post_options) GROUP BY user_id ORDER BY user_id`)).rows;
   assert.deepEqual(actual,expected);
 };
 await db.exec(`INSERT INTO posts(id,user_id,attachments) VALUES(1,10,NULL),(2,10,'[{"type":"image"}]'),(3,20,'[{"type":"video"}]'),(4,-1,NULL)`);
 await exact();
 await db.exec(`UPDATE posts SET post_options='{"visibility":"private"}' WHERE id=2; UPDATE posts SET attachments='[{"type":"image"}]' WHERE id=1; UPDATE posts SET user_id=20 WHERE user_id=10; UPDATE posts SET scheduled_at=NOW() WHERE id=3`);
 await exact();
 await db.exec(`BEGIN; DELETE FROM posts WHERE user_id=20; UPDATE posts SET user_id=100 WHERE id=4; ROLLBACK`);
 await exact();
 await db.exec(`UPDATE posts SET post_options='{}' WHERE id=2; UPDATE posts SET scheduled_at=NULL WHERE id=3; DELETE FROM posts WHERE id IN (2,3)`);
 await exact();
 adapter._invalidateProfileStatsCache();
 const expected=(await db.query('SELECT post_count::int,media_count::int FROM user_profile_post_counts WHERE user_id=20')).rows[0];
 const p=await adapter.getPublicProfileStats(20);
 assert.equal(p.postCount,expected.post_count);assert.equal(p.mediaCount,expected.media_count);
 await db.exec('TRUNCATE posts');
 await exact();
 assert.equal((await db.query('SELECT COUNT(*)::int AS n FROM user_profile_post_counts')).rows[0].n,0);
});
