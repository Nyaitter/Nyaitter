'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { Client } = require('pg');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { buildAffinityProjectionQuery, readAffinityProjection, pruneAffinityProjection } = require('./postgres/sections/affinityProjection');
const port = Number(process.env.NYAITTER_TEST_PG_PORT);
const migration = readFileSync(path.join(__dirname, '../../migrations/141_post_affinity_projection.sql'), 'utf8');
const options = { host:'127.0.0.1',port,user:'test',database:'postgres' };
let schemaSerial = 0;

const fields = `p.id,p.user_id,p.created_at,p.tags,p.genres,p.repost_to,
 COALESCE(p.like_count,0)::int AS like_count,COALESCE(p.star_count,0)::int AS star_count,
 COALESCE(p.repost_count,0)::int AS repost_count,COALESCE(p.reply_count,0)::int AS reply_count,
 COALESCE(p.recommendation_penalty,0)::float AS recommendation_penalty`;
const scope = `p.reply_to IS NULL AND p.user_id!=$1
 AND (p.group_id IS NULL OR EXISTS (SELECT 1 FROM group_memberships gm WHERE gm.group_id=p.group_id AND gm.user_id=$1 AND gm.status='active'))
 AND (EXISTS (SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.following_id=p.user_id)
 OR NOT (COALESCE(u.shadow,false) OR (p.group_id IS NULL AND (COALESCE(p.lock,false) OR COALESCE((u.settings->>'lock')::boolean,false)))))
 AND p.user_id<>ALL($5::int[])`;

async function setup(t) {
	const db = new Client(options);
	await db.connect();
	const schema = `affinity_projection_${process.pid}_${++schemaSerial}`;
	await db.query(`CREATE SCHEMA ${schema}; SET search_path TO ${schema},public;
		CREATE TABLE users(id int PRIMARY KEY,shadow boolean,settings jsonb);
		CREATE TABLE follows(follower_id int,following_id int,created_at timestamptz DEFAULT now(),PRIMARY KEY(follower_id,following_id));
		CREATE TABLE group_memberships(group_id int,user_id int,status text);
		CREATE TABLE posts(id int PRIMARY KEY,user_id int NOT NULL,created_at timestamptz,reply_to int,group_id int,
			lock boolean,tags jsonb,genres jsonb,repost_to int,like_count int,star_count int,repost_count int,reply_count int,recommendation_penalty real, scheduled_at timestamptz);
		CREATE INDEX ON posts(created_at DESC,id DESC) INCLUDE(user_id,group_id,lock,tags,genres,like_count,star_count,repost_count,reply_count,recommendation_penalty) WHERE reply_to IS NULL;
		CREATE INDEX ON posts USING gin(tags); CREATE INDEX ON posts USING gin(genres);
		INSERT INTO users VALUES(1,false,'{}'),(2,false,'{}'),(3,true,'{}'),(4,false,'{"lock":true}'),(5,false,'{}'),(6,true,'{}'),(7,false,'{}'),(8,false,'{}');
		INSERT INTO follows(follower_id,following_id) VALUES (1,6);
		INSERT INTO group_memberships VALUES(1,1,'active'),(2,1,'pending');
		INSERT INTO posts(id,user_id,created_at,reply_to,group_id,lock,tags,genres,repost_to,like_count)
		SELECT i,2,NOW()-i*interval '1 second',NULL,NULL,false,'["猫"]','[{"id":"daily"}]',NULL,i%7
		FROM generate_series(1001,1900)i;
		INSERT INTO posts(id,user_id,created_at,reply_to,group_id,lock,tags,genres)
		SELECT i,3,NOW()-i*interval '1 millisecond',NULL,NULL,false,'["rare"]','[{"id":"rare-genre"}]'
		FROM generate_series(2001,2700)i;
		INSERT INTO posts(id,user_id,created_at,reply_to,group_id,lock,tags,genres)
		VALUES
		(11,2,NOW()-interval '1 hour',NULL,NULL,false,'["rare","猫"]','[{"id":"rare-genre"},{"id":"daily"}]'),
		(12,4,NOW()-interval '1 hour',NULL,NULL,false,'["rare"]','[{"id":"rare-genre"}]'),
		(13,2,NOW()-interval '1 hour',NULL,NULL,true,'["rare"]','[{"id":"rare-genre"}]'),
		(14,2,NOW()-interval '1 hour',NULL,2,false,'["rare"]','[{"id":"rare-genre"}]'),
		(15,5,NOW()-interval '1 hour',NULL,NULL,false,'["rare"]','[{"id":"rare-genre"}]'),
		(16,6,NOW()-interval '1 hour',NULL,NULL,false,'{"rare":42}','[{"id":"rare-genre","nested":{"a":2}}]'),
		(17,4,NOW()-interval '1 hour',NULL,1,true,'"rare"','[{"id":"rare-genre"}]'),
		(18,7,NOW()-interval '1 hour',NULL,NULL,false,'[["rare"],{"rare":true},123]','[[{"id":"rare-genre"}],{"id":["rare-genre"]}]'),
		(19,8,NOW()-interval '1 hour',NULL,NULL,false,'["rare","rare"]','[{"id":"rare-genre"},{"id":"rare-genre"}]'),
		(20,9,NOW()-interval '1 hour',NULL,NULL,false,'["rare"]','[{"id":"rare-genre"}]'),
		(21,2,NOW()-interval '5 days',NULL,NULL,false,'["old"]','[{"id":"old-genre"}]'),
		(22,2,NOW()-interval '91 days',NULL,NULL,false,'["old"]','[{"id":"old-genre"}]'),
		(23,2,NULL,NULL,NULL,false,'["rare"]','[]'),
		(24,2,NOW(),11,NULL,false,'["rare"]','[{"id":"rare-genre"}]'),
		(25,1,NOW(),NULL,NULL,false,'["rare"]','[{"id":"rare-genre"}]'),
		(26,2,NOW()-interval '1 hour',NULL,NULL,false,'["rare"]','[{"id":"rare-genre"}]'),
		(2147483647,2,'infinity',NULL,NULL,false,'["edge"]','[{"id":"edge"}]'),
		(-2147483648,2,NOW()-interval '1 hour',NULL,NULL,false,'["edge"]','[{"id":"edge"}]');
		ANALYZE posts; ANALYZE users;`);
	const others=[];
	t.after(async()=>{for(const conn of others){try{await conn.query('ROLLBACK');}finally{await conn.end()}}
		try{await db.query('ROLLBACK; SET search_path TO public; DROP SCHEMA '+schema+' CASCADE');}finally{await db.end()}});
	const start = () => db.query('BEGIN; '+migration+' COMMIT;');
	const other = async () => {
		const conn = new Client(options); await conn.connect();await conn.query('SET search_path TO '+schema+',public');
		others.push(conn);return conn;
	};
	return { db,start,other };
}

async function backfill(db,batch=1000,enable=true) {
	for(let i=0;i<100;i++) {
		const {rows:[r]}=await db.query('SELECT * FROM backfill_post_affinity_features($1)',[batch]);
		if(r.ready) {
			if(enable) await db.query('UPDATE post_affinity_projection_state SET enabled=true WHERE singleton AND ready');
			return r;
		}
	}
	assert.fail('backfill never became ready');
}

function queryFor(hours, tags, genres) {
	const cutoff=`NOW()-INTERVAL '${hours===48?'48 hours':hours===4320?'180 days':'90 days'}'`;
	const params=[1,tags,genres.map(id=>JSON.stringify([{id}])),200,[5]];
	// Both parameters are included in the original predicate here, empty arrays
	// represent absent terms. The adapter's single-kind forms are exercised below.
	const queryOptions={keywordParam:2,genreParam:3,limitParam:4,scope,cutoff,fields};
	const projected=buildAffinityProjectionQuery(queryOptions);
	const compact=buildAffinityProjectionQuery({...queryOptions,compact:true});
	const legacy=`SELECT ${fields} FROM posts p LEFT JOIN users u ON u.id=p.user_id
	 WHERE ${scope} AND p.created_at>${cutoff} AND (p.tags ?| $2::text[] OR p.genres @> ANY($3::jsonb[]))
	 ORDER BY p.created_at DESC,p.id DESC LIMIT $4`;
	return {projected,compact,legacy,params};
}
async function parity(db,tags,genres,hours=2160,adapter={pool:db}) {
	const {projected,compact,legacy,params}=queryFor(hours,tags,genres);
	const expected=(await db.query(legacy,params)).rows;
	const result=await readAffinityProjection(adapter,projected,params);
	assert.deepEqual(result,expected);
	const compactRows=(await db.query(compact,params)).rows;
	if (!compactRows[0]?.compact_overflow) {
		assert.equal(compactRows[0]?.projection_ready,true);
		assert.deepEqual(compactRows.filter(r=>r.id!=null).map(({projection_ready,compact_overflow,...r})=>r),expected);
	}
	return result;
}

test('native PG: extracted hashes cover the exact malformed and normal JSONB operators', {skip:!port}, async t=>{
	const {db,start}=await setup(t);await start();
	const shapes=[null,'null','"x"','"1"','1','true','[]','{}','["x","x",1,null,{"x":2},["y"]]','{"x":1,"y":null,"1":true}',
		'[{"id":"x","extra":4},{"id":"x"},{"id":"y"}]','{"id":"x"}','[[{"id":"x"}]]','[{"id":["x"]},{"id":1},{"id":null},{"id":{}},null]','[{"id":""}]'];
	for(const raw of shapes) for(const term of ['x','y','1','null','']) {
		const {rows:[r]}=await db.query(`SELECT COALESCE($1::jsonb ? $2,false) AS tag,
			COALESCE($1::jsonb @> jsonb_build_array(jsonb_build_object('id',$2::text)),false) AS genre,
			EXISTS(SELECT 1 FROM post_affinity_keys($1::jsonb,NULL) k WHERE k.feature_key=post_affinity_feature_key('tag',$2)) AS tag_projected,
			EXISTS(SELECT 1 FROM post_affinity_keys(NULL,$1::jsonb) k WHERE k.feature_key=post_affinity_feature_key('genre',$2)) AS genre_projected`,[raw,term]);
		assert.equal(r.tag,r.tag_projected,JSON.stringify({raw,term}));
		assert.equal(r.genre,r.genre_projected,JSON.stringify({raw,term}));
	}
});

test('native PG: old/unready schema fallback, resumable backfill with writes and exact ACL/ordering', {skip:!port}, async t=>{
	const {db,start,other}=await setup(t);
	const {projected,params}=queryFor(2160,['rare'],['rare-genre']);
	assert.equal(await readAffinityProjection({pool:db},projected,params),null,'old schema');
	await start();
	const adapter={pool:db};
	assert.equal(await readAffinityProjection(adapter,projected,params),null,'installed but not complete');
	const first=(await db.query('SELECT * FROM backfill_post_affinity_features(4)')).rows[0];
	assert.equal(first.ready,false);
	assert.equal(first.scanned,4);
	const writer=await other();
	await writer.query(`BEGIN; UPDATE posts SET tags='["rare"]',genres='[]' WHERE id=15`);
	const state=(await db.query('SELECT last_id,ready FROM post_affinity_projection_state')).rows[0];
	await db.query("BEGIN; SET LOCAL lock_timeout='70ms'");
	await assert.rejects(db.query('SELECT * FROM backfill_post_affinity_features(1000)'), e=>e.code==='55P03');
	await db.query('ROLLBACK');
	assert.deepEqual((await db.query('SELECT last_id,ready FROM post_affinity_projection_state')).rows[0],state);
	await writer.query('COMMIT');
	await db.query(`BEGIN;
		UPDATE posts SET tags='["new"]',genres='[{"id":"new"}]' WHERE id=11;
		UPDATE posts SET reply_to=NULL WHERE id=24;
		UPDATE posts SET reply_to=11 WHERE id=19;
		DELETE FROM posts WHERE id=20;
		INSERT INTO posts(id,user_id,created_at,tags,genres) VALUES (27,7,NOW(),'["rare"]','[{"id":"rare-genre"}]');
		INSERT INTO posts(id,user_id,created_at,tags,genres) VALUES (-31,7,NOW(),'["rare"]','[]');
		COMMIT;`);
	await backfill(db,100,false);
	assert.equal(await readAffinityProjection(adapter,projected,params),null,'complete but not operator-enabled');
	await db.query('ANALYZE post_affinity_features; UPDATE post_affinity_projection_state SET enabled=true WHERE singleton AND ready');
	const hits=await parity(db,['rare'],['rare-genre'],2160,adapter);
	assert.deepEqual(new Set(hits.map(r=>r.id)),new Set([-31,27,26,24,17,16]));
	await parity(db,['猫','rare','absent'],['daily','rare-genre']);
	await parity(db,['old','rare'],['old-genre'],48);
	const older=queryFor(4320,['old'],['old-genre']);
	assert.equal(await readAffinityProjection(adapter,older.projected,older.params),null,'older than the original horizon');
	assert.ok((await db.query(older.legacy,older.params)).rows.some(r=>r.id===22),'legacy retrieves the post older than 90 days');
	await parity(db,['edge'],['edge']); // +infinity/max int, min int
	await parity(db,['absent'],['absent']);
	assert.equal((await db.query(`SELECT count(*)::int AS n FROM post_affinity_features f
		LEFT JOIN posts p ON p.id=f.post_id WHERE p.id IS NULL OR p.reply_to IS NOT NULL OR f.created_at<>p.created_at`)).rows[0].n,0);
});

test('native PG: transactional update/delete, rollback, retention floor, and original predicate recheck', {skip:!port}, async t=>{
	const {db,start,other}=await setup(t);await start();await backfill(db);
	const writer=await other();
	const baseline=await parity(db,['rare'],['rare-genre']);
	await writer.query(`BEGIN;
		UPDATE posts SET tags='["other"]',genres='[]',created_at=NOW() WHERE id=11;
		DELETE FROM posts WHERE id=19;
		INSERT INTO posts(id,user_id,created_at,tags) VALUES (9999,8,NOW(),'["rare"]');`);
	assert.deepEqual(await parity(db,['rare'],['rare-genre']),baseline);
	await writer.query('ROLLBACK');
	assert.deepEqual(await parity(db,['rare'],['rare-genre']),baseline);
	await writer.query(`BEGIN;
		UPDATE posts SET tags='["other"]',genres='[]',created_at=NOW() WHERE id=11;
		DELETE FROM posts WHERE id=19;
		UPDATE posts SET id=505 WHERE id=26;
		INSERT INTO posts(id,user_id,created_at,tags) VALUES (9999,8,NOW(),'["rare"]');
		COMMIT;`);
	const changed=await parity(db,['rare'],['rare-genre']);
	assert.ok(changed.some(r=>r.id===505)&&changed.some(r=>r.id===9999)&&!changed.some(r=>[11,19,26].includes(r.id)));
	// Simulate hash collision / stale index entry without altering the source.
	await db.query(`INSERT INTO post_affinity_features
	 SELECT post_affinity_feature_key('tag','rare'),created_at,id FROM posts WHERE id=18 ON CONFLICT DO NOTHING;
	 INSERT INTO post_affinity_features VALUES(post_affinity_feature_key('tag','rare'),NOW(),-999) ON CONFLICT DO NOTHING;
	 INSERT INTO post_affinity_features SELECT post_affinity_feature_key('tag','rare'),NOW(),id FROM posts WHERE id=16 ON CONFLICT DO NOTHING;`);
	assert.deepEqual(await parity(db,['rare'],['rare-genre']),changed);
	// The floor can advance even if an old row inserted concurrently is cleaned
	// next sweep. No retained/current row may be deleted.
	await db.query(`UPDATE post_affinity_projection_state SET retained_after=NOW()-interval '100 days';
		INSERT INTO posts(id,user_id,created_at,tags) VALUES (998,2,NOW()-interval '95 days','["old"]');`);
	const oldCount=(await db.query('SELECT count(*)::int n FROM post_affinity_features WHERE post_id=998')).rows[0].n;
	assert.equal(oldCount,1);
	const count=await pruneAffinityProjection({pool:db},1);
	assert.ok(count>=1);
	assert.equal((await db.query('SELECT count(*)::int n FROM post_affinity_features WHERE post_id=998')).rows[0].n,0);
	await parity(db,['rare','old'],['rare-genre','old-genre']);
	await db.query("UPDATE post_affinity_projection_state SET retained_after=NOW()-interval '80 days'");
	const {projected,params}=queryFor(2160,['old'],['old-genre']);
	assert.equal(await readAffinityProjection({pool:db},projected,params),null,'coverage too narrow / clock rewind');
	await parity(db,['rare'],['rare-genre'],48);
	// Old database can be restored or the migration rolled back while a process
	// survives: cached capability must not prevent fallback.
	const adapter={pool:db};
	await parity(db,['rare'],['rare-genre'],48,adapter);
	await db.query('UPDATE post_affinity_projection_state SET enabled=false');
	assert.equal(await readAffinityProjection(adapter,queryFor(48,['rare'],[]).projected,queryFor(48,['rare'],[]).params),null);
	await db.query('UPDATE post_affinity_projection_state SET enabled=true');
	await db.query('ALTER TABLE post_affinity_features RENAME TO old_features');
	assert.equal(await readAffinityProjection(adapter,projected,params),null);
	await db.query('ALTER TABLE old_features RENAME TO post_affinity_features');
});

test('native PG: a writer with a snapshot older than the projection install cannot lose new features', {skip:!port},async t=>{
	const {db,start,other}=await setup(t);
	const writer=await other();
	// Establish a snapshot without locking posts, then install the migration in
	// another backend. The state row is invisible to this old snapshot.
	await writer.query('BEGIN ISOLATION LEVEL REPEATABLE READ; SELECT count(*) FROM users');
	await start();
	await writer.query(`INSERT INTO posts(id,user_id,created_at,tags,genres) VALUES (9999,2,NOW(),'["legacy-snapshot"]','[{"id":"legacy-snapshot"}]')`);
	await writer.query('COMMIT');
	await backfill(db);
	const rows=await parity(db,['legacy-snapshot'],['legacy-snapshot']);
	assert.deepEqual(rows.map(r=>r.id),[9999]);
});

test('native PG: saturated denied posting list requests a full legacy query, never returns a partial result', {skip:!port},async t=>{
	const {db,start}=await setup(t);await start();await backfill(db);
	await db.query(`INSERT INTO posts(id,user_id,created_at,tags,genres)
	 SELECT i,3,NOW()-i*interval '1 millisecond','["buried"]','[{"id":"buried"}]' FROM generate_series(3000,5500)i;
	 INSERT INTO posts(id,user_id,created_at,tags,genres) VALUES (6000,2,NOW()-interval '5 days','["buried"]','[{"id":"buried"}]');`);
	const {projected,legacy,params}=queryFor(2160,['buried'],['buried']);
	assert.equal(await readAffinityProjection({pool:db},projected,params),null);
	assert.deepEqual((await db.query(legacy,params)).rows.map(r=>r.id),[6000]);
	const adapter=Object.create(PostgresAdapter.prototype);
	adapter._flushPendingAffinityForUser=async()=>{};
	adapter._getTopAffinityRows=async(_,type)=>({rows:type==='keyword'?[{keyword:'buried',score:20,updated_at:new Date()}]:[]});
	adapter.getUserById=async()=>({block:[5]});
	adapter.getMuteIds=async()=>[];
	adapter.getPostFeedbackForUser=async()=>({});
	adapter._likeTotalsReady=async()=>true;
	adapter.getRecommendationValueEvidence=async()=>new Map();
	adapter.getReputationProfiles=async()=>({});
	adapter.getViewedPostIds=async()=>new Set();
	adapter._authorExposureCache=new Map([[2,{measured:true,views:0,expiresAt:Infinity}]]);
	const calls=[];
	adapter.pool={query:async(sql,params)=>{
		if ((sql.includes('to_regclass')||sql.includes('post_affinity_projection_state')||/FROM (posts p|follows\b|unnest\(\$2::int\[\]\) AS cand)/.test(sql))&&!sql.includes("INTERVAL '7 days'")) {
			const result=await db.query(sql,params);calls.push({sql,...result});return result;
		}
		return {rows:[]};
	}};
	await adapter.getRecommendedPostIds({viewerId:1,limit:30});
	assert.equal(calls.filter(c=>c.sql.includes('post_affinity_projection_state')&&c.sql.includes('WITH RECURSIVE')).length,1);
	assert.equal(calls.filter(c=>!c.sql.includes('post_affinity_projection_state')&&c.sql.includes('p.tags ?|')).length,1);
	assert.deepEqual(adapter._channelRowsCache.get(1).rows[1].map(r=>r.id),[6000]);
});

test('native PG: truncate before ready and non-feature updates are safe', {skip:!port},async t=>{
	const {db,start}=await setup(t);await start();
	await db.query('SELECT * FROM backfill_post_affinity_features(10)');
	await db.query('TRUNCATE posts');
	assert.equal((await db.query('SELECT ready FROM post_affinity_projection_state')).rows[0].ready,true);
	assert.equal((await db.query('SELECT count(*) AS n FROM post_affinity_features')).rows[0].n,'0');
	await db.query('UPDATE post_affinity_projection_state SET enabled=true WHERE singleton AND ready');
	await db.query(`INSERT INTO posts(id,user_id,created_at,tags,genres) VALUES (3,2,NOW(),'["rare"]','[{"id":"rare-genre"}]');
		UPDATE posts SET like_count=17 WHERE id=3;`);
	assert.equal((await parity(db,['rare'],['rare-genre']))[0].like_count,17);
	// No-op feature updates must retain the exact same physical row versions.
	const before=(await db.query('SELECT xmin::text,ctid::text FROM post_affinity_features ORDER BY feature_key')).rows;
	await db.query('UPDATE posts SET tags=tags,genres=genres,reply_to=reply_to,created_at=created_at WHERE id=3');
	assert.deepEqual((await db.query('SELECT xmin::text,ctid::text FROM post_affinity_features ORDER BY feature_key')).rows,before);
});

test('native PG: actual adapter recommended head and supplemental coverage identical before/after readiness', {skip:!port}, async t=>{
	const {db,start}=await setup(t);
	// Infinity is valid SQL ordering, but JS decay does not consume Infinity in
	// this product path. The preceding SQL test covers that boundary.
	await db.query('DELETE FROM posts WHERE id=2147483647');
	const run=async(kind)=>{
		const adapter=Object.create(PostgresAdapter.prototype);
		adapter._flushPendingAffinityForUser=async()=>{};
		adapter._getTopAffinityRows=async(_,type)=>({rows:type==='keyword'&&kind!=='genre'?['猫','rare'].map(keyword=>({keyword,score:20,updated_at:new Date()})):type==='genre'&&kind!=='keyword'?['daily','rare-genre'].map(genre=>({genre,score:20,updated_at:new Date()})):[]});
		adapter.getUserById=async()=>({block:[5]});
		adapter.getMuteIds=async()=>[];
		adapter.getPostFeedbackForUser=async()=>({});
		adapter._likeTotalsReady=async()=>true;
		adapter.getRecommendationValueEvidence=async()=>new Map();
		adapter.getReputationProfiles=async()=>({});
		adapter.getViewedPostIds=async()=>new Set();
		adapter._authorExposureCache=new Map([[2,{measured:true,views:0,expiresAt:Infinity}]]);
		const calls=[];
		adapter.pool={query:async(sql,params)=>{
			if ((sql.includes('to_regclass(\'post_affinity_features\')')||sql.includes('post_affinity_projection_state')||/FROM (posts p|follows\b|unnest\(\$2::int\[\]\) AS cand)/.test(sql))&&!sql.includes("INTERVAL '7 days'")) {
				const result=await db.query(sql,params);calls.push({sql,...result});return result;
			}
			return {rows:[]};
		}};
		const result=await adapter.getRecommendedPostIds({viewerId:1,limit:30});
		return { result, rows:adapter._channelRowsCache.get(1).rows[1], calls };
	};
	const kinds=['keyword','genre','both'];
	const expected=[];
	for(const kind of kinds) expected.push(await run(kind));
	await start();
	const unready=await run('both');
	assert.deepEqual(unready.rows,expected[2].rows);
	await backfill(db);
	for(let i=0;i<kinds.length;i++) {
		const actual=await run(kinds[i]);
		assert.ok(actual.calls.some(c=>c.sql.includes('FROM post_affinity_features f')),'actual adapter used projection');
		assert.ok(!actual.calls.some(c=>!c.sql.includes('post_affinity_projection_state')&&(c.sql.includes('p.tags ?|')||c.sql.includes('p.genres @> ANY('))),'legacy not needed');
		assert.deepEqual(actual.rows,expected[i].rows);
		assert.deepEqual(actual.result,expected[i].result);
	}
});

test('native PG: compact hint chooses deduplicated bounded list union, overflow uses exact ordered query, large projection keeps existing path', {skip:!port}, async t=>{
 const {db,start}=await setup(t); await start(); await backfill(db);
 const tags=['rare','猫','old',...Array.from({length:22},(_,i)=>'absent'+i)];
 const genres=['rare-genre','daily','old-genre',...Array.from({length:37},(_,i)=>'absentg'+i)];
 const q=queryFor(2160,tags,genres),calls=[];
 const adapter={pool:{query:async(sql,params)=>{calls.push(sql);return db.query(sql,params);}}};
 assert.deepEqual(await readAffinityProjection(adapter,q.projected,q.params,q.compact),(await db.query(q.legacy,q.params)).rows);
 assert.equal(adapter._affinityProjectionProbe.compact,true);
 assert.equal(calls.filter(sql=>sql.includes('compact_overflow')).length,1);
 assert.equal(calls.filter(sql=>sql.includes('batches(kind,term')).length,0);
 // A physically small projection can grow while the cached size hint remains
 // valid. The old ordered path must receive the full candidate request, without
 // any partial compact result or a skipped valid post.
 await db.query(`INSERT INTO posts(id,user_id,created_at,tags,genres)
 SELECT i,2,NOW()-interval '3 hours'-i*interval '1 second',
 '["t0","t1","t2","t3","t4","t5","t6","t7"]','[]'
 FROM generate_series(13000,16000)i;`);
 const overflow=queryFor(2160,Array.from({length:8},(_,i)=>'t'+i),[]);
 const raw=(await db.query(overflow.compact,overflow.params)).rows;
 assert.equal(raw.length,1);
 assert.equal(raw[0].projection_ready,false);
 assert.equal(raw[0].compact_overflow,true);
 assert.equal(raw[0].id,null);
 const expected=(await db.query(overflow.legacy,overflow.params)).rows;
 assert.equal(expected.length,200);
 calls.length=0;
 assert.deepEqual(await readAffinityProjection(adapter,overflow.projected,overflow.params,overflow.compact),expected);
 assert.equal(calls.length,2);
 assert.ok(calls[0].includes('compact_overflow'));
 assert.ok(calls[1].includes('batches(kind,term'));
 assert.equal(adapter._affinityProjectionProbe.compact,false);
 calls.length=0;
 assert.deepEqual(await readAffinityProjection(adapter,overflow.projected,overflow.params,overflow.compact),expected);
 assert.equal(calls.length,1);
 assert.ok(calls[0].includes('batches(kind,term'));
 const fresh={pool:adapter.pool}; calls.length=0;
 assert.deepEqual(await readAffinityProjection(fresh,overflow.projected,overflow.params,overflow.compact),expected);
 assert.equal(fresh._affinityProjectionProbe.compact,false);
 assert.equal(calls.filter(sql=>sql.includes('compact_overflow')).length,0);
 assert.equal(calls.filter(sql=>sql.includes('batches(kind,term')).length,1);
 // Both compact and ordered queries must respect actual readiness in their
 // own MVCC snapshot, even while the small hint is cached.
 await db.query("UPDATE post_affinity_projection_state SET enabled=false");
 adapter._affinityProjectionProbe.compact=true; // simulate a still-current small hint
 calls.length=0;
 assert.equal(await readAffinityProjection(adapter,overflow.projected,overflow.params,overflow.compact),null);
 assert.equal(calls.length,1);
 assert.ok(calls[0].includes('compact_overflow'));
});
