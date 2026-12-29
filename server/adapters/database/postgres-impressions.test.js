'use strict';

// インプレッション集計の回帰テスト。
// 実 DB の代わりにクエリを記録するクライアントで、3経路とも Roaring bitmap で
// 正確に数えること、直近閲覧の維持、監査での bitmap からの数え直しが
// 想定した形で発行されることを固定する。
// 表示記録は投稿ごとではなく一度の呼び出しでまとめ、ロック・スケッチ取得・件数更新・
// スケッチ upsert を各1文にする。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const RoaringBitmap = require('../../utils/roaringBitmap');
const migration = require('node:fs').readFileSync(require('node:path').join(__dirname,'../../migrations/135_post_impression_metrics.sql'),'utf8');

function recordingAdapter(handler) {
	const adapter = new PostgresAdapter({});
	const calls = [];
	const client = {
		async query(sql, params) {
			calls.push({ sql: String(sql), params });
			return handler(String(sql), params, calls) || { rows: [], rowCount: 0 };
		},
		release() {},
	};
	adapter.pool = {
		async connect() { return client; },
		async query(sql, params) {
			calls.push({ sql: String(sql), params });
			return handler(String(sql), params, calls) || { rows: [], rowCount: 0 };
		},
	};
	return { adapter, calls };
}

function sketchStore() {
	const sketches = new Map(), metrics = new Map();
	return {
		get(postId) {
			const s = sketches.get(postId);
			return s ? { view: s.view, reaction: s.reaction, detail: s.detail } : null;
		},
		handler(sql, params) {
			if (sql.includes('SELECT id FROM posts') && sql.includes('FOR KEY SHARE')) {
				return { rows: [...params[0]].sort((a,b) => a-b).map(id => ({id})) };
			}
			if (sql.includes('SELECT post_id FROM post_impression_metrics') && Array.isArray(params[0])) return {rows:params[0].map(post_id=>({post_id}))};
			if (sql.includes('INSERT INTO post_impression_sketches')) {
				(params[0] || []).forEach((id, i) => {
					sketches.set(id, { view: params[1][i], reaction: params[2][i], detail: params[3][i] });
				});
				return { rows: [], rowCount: (params[0] || []).length };
			}
			if (sql.includes('FROM unnest(') && sql.includes('post_impression_sketches')) {
				return {
					rows: (params[0] || []).map((id) => {
						const s = sketches.get(id);
						return {
							id,
							view_bitmap: s ? s.view : null,
							reaction_bitmap: s ? s.reaction : null,
							detail_bitmap: s ? s.detail : null,
						};
					}),
					rowCount: (params[0] || []).length,
				};
			}
			if (sql.includes('UPDATE post_impression_metrics')) {
				const rows=params[0].map((id,i)=>{
					const prev=metrics.get(id)||{post_id:id,impression_view_count:0,impression_reaction_count:0,impression_detail_count:0,impression_raw_count:0};
					const next={...prev};
					if(params.length===2)next.impression_raw_count+=params[1][i];
					else {for(const [j,kind] of ['view','reaction','detail'].entries())next['impression_'+kind+'_count']=params[j+1][i]??prev['impression_'+kind+'_count'];next.impression_raw_count+=params[4][i];}
					metrics.set(id,next);return next;
				});return { rows,rowCount:rows.length };
			}
			return null;
		},
	};
}

// まとめた件数更新のうち、指定した投稿の最後の値を返す。
// 種別は view=1、reaction=2、detail=3。
function lastCountFor(calls, postId, kindIndex) {
	const updates = calls.filter((c) => c.sql.includes('UPDATE post_impression_metrics')
		&& Array.isArray(c.params[0]) && c.params[0].includes(postId));
	const last = updates.pop();
	if (!last) return undefined;
	return last.params[kindIndex][last.params[0].indexOf(postId)];
}

test('view は同じ利用者の重複を数えず、人数ちょうどになる', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	await adapter.recordImpressions(7, [11, 12], 'view');
	await adapter.recordImpressions(7, [11, 12], 'view');
	await adapter.recordImpressions(8, [11], 'view');
	assert.equal(lastCountFor(calls, 11, 1), 2);
	assert.equal(lastCountFor(calls, 12, 1), 1);
	assert.equal(RoaringBitmap.deserialize(store.get(11).view).cardinality(), 2);
	assert.equal(RoaringBitmap.deserialize(store.get(12).view).cardinality(), 1);
	// 3回の呼び出しで件数更新は3文だけ（投稿ごとではない）。
	assert.equal(calls.filter((c) => c.sql.includes('UPDATE post_impression_metrics')).length, 3);
});

test('reaction は同じ利用者の重複を数えず、スケッチに残す', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	await adapter.recordImpressions(7, [21], 'reaction');
	await adapter.recordImpressions(7, [21], 'reaction');
	await adapter.recordImpressions(8, [21], 'reaction');
	const bitmap = RoaringBitmap.deserialize(store.get(21).reaction);
	assert.equal(bitmap.cardinality(), 2);
	assert.equal(bitmap.has(7), true);
	assert.equal(bitmap.has(8), true);
	assert.equal(lastCountFor(calls, 21, 2), 2);
});

test('detail は 100 人をちょうど 100 と数える', async () => {
	const store = sketchStore();
	const { adapter, calls } = recordingAdapter((sql, params) => store.handler(sql, params));
	for (let userId = 1; userId <= 100; userId += 1) {
		await adapter.recordImpressions(userId, [31], 'detail');
	}
	await adapter.recordImpressions(1, [31], 'detail');
	assert.equal(RoaringBitmap.deserialize(store.get(31).detail).cardinality(), 100);
	assert.equal(lastCountFor(calls, 31, 3), 100);
});

test('直近閲覧は upsert し、上限 1000 件で刈る', async () => {
	const { adapter, calls } = recordingAdapter(() => ({ rows: [], rowCount: 0 }));
	await adapter.recordRecentViews(7, [41, 42]);
	const upsert = calls.find((c) => c.sql.includes('user_recent_views'));
	assert.ok(upsert, '直近閲覧へ upsert する');
	assert.deepEqual(upsert.params, [7, [41, 42], 1000]);
	assert.ok(upsert.sql.includes('LIMIT $3'), '刈り込みは上限付き');
});

test('直近閲覧の取得は user_recent_views から引く', async () => {
	const { adapter, calls } = recordingAdapter((sql) => {
		if (sql.includes('FROM user_recent_views')) return { rows: [{ post_id: 51 }], rowCount: 1 };
		return null;
	});
	const viewed = await adapter.getViewedPostIds(7, [51, 52]);
	assert.deepEqual([...viewed], [51]);
	assert.ok(calls[0].sql.includes('FROM user_recent_views'));
	assert.ok(!calls[0].sql.includes('post_impressions'));
});

test('監査は 3 経路とも bitmap から数え直す', async () => {
	const view = new RoaringBitmap();
	view.add(7);
	view.add(8);
	const reaction = new RoaringBitmap();
	reaction.add(7);
	reaction.add(8);
	const detail = new RoaringBitmap();
	for (let userId = 1; userId <= 10; userId += 1) detail.add(userId);
	const { adapter, calls } = recordingAdapter((sql, params) => {
		if (sql.includes('SELECT id FROM posts')) return {rows:[{id:61}]};
		if (sql.includes('FROM post_impression_sketches')) {
			return { rows: [{ view_bitmap: view.serialize(), reaction_bitmap: reaction.serialize(), detail_bitmap: detail.serialize() }], rowCount: 1 };
		}
		if (sql.includes('UPDATE posts')) {
			return { rows: [{ id: 61, impression_view_count: 2 }], rowCount: 1 };
		}
		return null;
	});
	await adapter.auditAndHealPostCounters(61);
	const update = calls.find((c) => c.sql.includes('UPDATE post_impression_metrics'));
	assert.deepEqual(update.params, [61, 2, 2, 10]);
});

test('recordImpressions 完了時はキャッシュを消さずカウンタだけを更新する', async () => {
	const store = sketchStore();
	const { adapter } = recordingAdapter((sql, params) => store.handler(sql, params));
	const postCache = adapter._getPostCache();
	const metricsCache = adapter._getPostMetricsCache();
	postCache.set(11, { id: 11, like_count: 5, likeCount: 5, impression_view_count: 0, impressionViewCount: 0 });
	metricsCache.set(11, { post_id: 11, like_count: 5, countersReady: true, impression_view_count: 0 });
	await adapter.recordImpressions(7, [11], 'view');
	const cachedPost = postCache.get(11);
	assert.equal(cachedPost.impression_view_count, 1);
	assert.equal(cachedPost.impressionViewCount, 1);
	assert.equal(cachedPost.like_count, 5);
	const cachedMetrics = metricsCache.get(11);
	assert.equal(cachedMetrics.impression_view_count, 1);
	assert.equal(cachedMetrics.like_count, 5);
});


test('rawとbitmapは同じロック取得を使い、元のdeltaと返却順を保つ', async () => {
  const store = sketchStore();
  const {adapter, calls} = recordingAdapter((sql, params) => store.handler(sql, params));
  const recorded = await adapter.recordImpressions(7, [19, 11, 19], 'view');
  assert.deepEqual(recorded, [19, 11]);
  await adapter.addRawImpressions([19, 11, 19], [5, 2, 800]);
  const locks = calls.filter(call => call.sql.includes('FOR UPDATE'));
  assert.equal(locks.length, 2);
  assert.equal(locks[0].sql, locks[1].sql);
  assert.match(locks[0].sql, /ORDER BY post_id FOR UPDATE/);
  assert.equal(calls.filter(call=>call.sql.includes('FOR KEY SHARE')).length,2);
  const sketchReadIndex = calls.findIndex(call => call.sql.includes('LEFT JOIN post_impression_sketches'));
  assert.ok(sketchReadIndex > calls.indexOf(locks[0]));
  const raw = calls.find(call => call.sql.includes('SET impression_raw_count'));
  assert.deepEqual(raw.params, [[11, 19], [2, 5]]);
  assert.ok(calls.indexOf(raw) > calls.indexOf(locks[1]));
});

const impressionTestPgUrl = process.env.IMPRESSION_TEST_PG_URL;
test('PostgreSQL実DB: rawとbitmapの並行更新を同順で直列化し、増分を一度ずつ記録する', { skip: !impressionTestPgUrl }, async (t) => {
  const { Pool } = require('pg');
  const { randomBytes } = require('node:crypto');
  const schema = 'impression_test_' + randomBytes(8).toString('hex');
  const control = new Pool({ connectionString: impressionTestPgUrl, max: 1 });
  await control.query(`CREATE SCHEMA "${schema}"`);
  const pool = new Pool({
    connectionString: impressionTestPgUrl, max: 5,
    options: `-c search_path=${schema} -c deadlock_timeout=40ms -c statement_timeout=10000ms -c enable_hashjoin=off -c enable_mergejoin=off -c enable_seqscan=off`,
  });
  t.after(async () => {
    await pool.end();
    await control.query(`DROP SCHEMA "${schema}" CASCADE`);
    await control.end();
  });
  await pool.query(`
    CREATE TABLE posts (
      id int PRIMARY KEY,user_id bigint NOT NULL DEFAULT 1,reply_to bigint,created_at timestamptz, impression_raw_count int NOT NULL DEFAULT 0,
      impression_view_count int NOT NULL DEFAULT 0, impression_reaction_count int NOT NULL DEFAULT 0,
      impression_detail_count int NOT NULL DEFAULT 0
    );
    CREATE TABLE post_impression_sketches (
      post_id int PRIMARY KEY REFERENCES posts(id), view_bitmap bytea, reaction_bitmap bytea, detail_bitmap bytea
    );
    INSERT INTO posts(id) SELECT generate_series(1,24);
    CREATE FUNCTION overlap_impression_updates() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN PERFORM pg_sleep(0.002); RETURN NEW; END;
    $$;

  `);
  await pool.query('BEGIN;'+migration+'COMMIT;');
  await pool.query('CREATE TRIGGER overlap_updates BEFORE UPDATE ON post_impression_metrics FOR EACH ROW EXECUTE FUNCTION overlap_impression_updates()');
  const adapter = new PostgresAdapter({});
  adapter.pool = pool;
  adapter.transactionRetries = 0;
  const ids = Array.from({length:24}, (_, i) => i + 1);
  const reversed = [...ids].reverse();
  // ロック中に同じ投稿群へ別経路から更新する。再試行は無効にして競合の失敗を検出する。
  for (let round = 0; round < 12; round++) {
    const tasks = [
      adapter.addRawImpressions(reversed, reversed.map(id => id)),
      adapter.recordImpressions(1000 + round, ids, 'view'),
      adapter.recordImpressions(2000 + round, reversed, 'view'),
      adapter.recordImpressions(3000 + round, ids, 'reaction'),
      adapter.recordImpressions(4000 + round, reversed, 'detail'),
    ];
    const results = await Promise.allSettled(tasks);
    assert.deepEqual(results.filter(result => result.status === 'rejected').map(result => result.reason?.code), []);
    assert.deepEqual(results[1].value, ids);
    assert.deepEqual(results[2].value, reversed);
  }
  const {rows} = await pool.query(`SELECT p.id,m.impression_raw_count,m.impression_view_count,m.impression_reaction_count,m.impression_detail_count,s.view_bitmap,s.reaction_bitmap,s.detail_bitmap FROM posts p JOIN post_impression_metrics m ON m.post_id=p.id JOIN post_impression_sketches s ON s.post_id=p.id ORDER BY p.id`);
  assert.equal(rows.length, 24);
  for (const row of rows) {
    assert.equal(row.impression_raw_count, row.id * 12);
    assert.equal(row.impression_view_count, 24);
    assert.equal(row.impression_reaction_count, 12);
    assert.equal(row.impression_detail_count, 12);
    const view = RoaringBitmap.deserialize(row.view_bitmap);
    const reaction = RoaringBitmap.deserialize(row.reaction_bitmap);
    const detail = RoaringBitmap.deserialize(row.detail_bitmap);
    assert.equal(view.cardinality(), 24);
    assert.equal(reaction.cardinality(), 12);
    assert.equal(detail.cardinality(), 12);
    for (let round=0; round<12; round++) {
      assert.ok(view.has(1000+round) && view.has(2000+round));
      assert.ok(reaction.has(3000+round));
      assert.ok(detail.has(4000+round));
    }
  }
});

test('複数人の閲覧と生表示を一つのロック・一つの投稿更新にまとめる', async () => {
 const store=sketchStore();
 const {adapter,calls}=recordingAdapter((sql,params)=>store.handler(sql,params));
 const result=await adapter.recordImpressionBatch([
   {userId:7,postIds:[11,12,11],kind:'view'},
   {userId:8,postIds:[11],kind:'view'},
   {userId:7,postIds:[11],kind:'reaction'},
 ],[11,13,11],[3,2,999]);
 assert.deepEqual(result,{recorded:[11,12],rawRecorded:[11,13]});
 const updates=calls.filter(c=>c.sql.includes('UPDATE post_impression_metrics'));
 assert.equal(updates.length,1);
 assert.deepEqual(updates[0].params,[[11,12,13],[2,1,null],[1,0,null],[0,0,null],[3,0,2]]);
 assert.equal(calls.filter(c=>c.sql.includes('FOR UPDATE')).length,1);
 assert.equal(RoaringBitmap.deserialize(store.get(11).view).cardinality(),2);
 assert.equal(store.get(13),null);
 assert.match(updates[0].sql,/IS DISTINCT FROM/);
});

test('PostgreSQL実DB: 統合書込・重複sketch・raw単独・存在しない投稿・並行更新', { skip: !impressionTestPgUrl }, async (t) => {
 const {Pool}=require('pg');
 const schema='impression_merged_'+require('node:crypto').randomBytes(8).toString('hex');
 const control=new Pool({connectionString:impressionTestPgUrl,max:1});
 await control.query(`CREATE SCHEMA "${schema}"`);
 const pool=new Pool({connectionString:impressionTestPgUrl,max:5,options:`-c search_path=${schema} -c deadlock_timeout=40ms -c statement_timeout=10000ms`});
 t.after(async()=>{await pool.end();await control.query(`DROP SCHEMA "${schema}" CASCADE`);await control.end()});
 await pool.query(`
 CREATE TABLE posts(id int PRIMARY KEY,user_id bigint NOT NULL DEFAULT 1,reply_to bigint,created_at timestamptz,impression_raw_count int NOT NULL DEFAULT 0,impression_view_count int NOT NULL DEFAULT 0,impression_reaction_count int NOT NULL DEFAULT 0,impression_detail_count int NOT NULL DEFAULT 0);
 CREATE TABLE post_impression_sketches(post_id int PRIMARY KEY REFERENCES posts(id),view_bitmap bytea,reaction_bitmap bytea,detail_bitmap bytea);
 CREATE TABLE writes(kind text NOT NULL);
 CREATE FUNCTION count_write() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN INSERT INTO writes VALUES(TG_TABLE_NAME);RETURN NEW;END $$;

 CREATE TRIGGER s_write AFTER INSERT OR UPDATE ON post_impression_sketches FOR EACH ROW EXECUTE FUNCTION count_write();
 INSERT INTO posts(id) VALUES (1),(2),(3);
 `);
 await pool.query('BEGIN;'+migration+'COMMIT;');
 await pool.query('CREATE TRIGGER p_write AFTER UPDATE ON post_impression_metrics FOR EACH ROW EXECUTE FUNCTION count_write()');
 const adapter=new PostgresAdapter({});adapter.pool=pool;adapter.transactionRetries=0;
 const events=[{userId:11,postIds:[2,1,999],kind:'view'},{userId:12,postIds:[1,2],kind:'view'}];
 assert.deepEqual(await adapter.recordImpressionBatch(events,[1,3,999],[5,2,1]),{recorded:[2,1],rawRecorded:[1,3]});
 const rows=()=>pool.query('SELECT post_id::int AS id,impression_raw_count AS raw,impression_view_count AS v,impression_reaction_count AS r,impression_detail_count AS d FROM post_impression_metrics ORDER BY post_id').then(r=>r.rows);
 assert.deepEqual(await rows(),[{id:1,raw:5,v:2,r:0,d:0},{id:2,raw:0,v:2,r:0,d:0},{id:3,raw:2,v:0,r:0,d:0}]);
 const count=async()=>Number((await pool.query('SELECT COUNT(*) FROM writes')).rows[0].count);
 const before=await count(); assert.equal(before,5);
 await pool.query('CREATE TRIGGER post_wide_write AFTER UPDATE ON posts FOR EACH ROW EXECUTE FUNCTION count_write()');
 await adapter.recordImpressionBatch(events,[],null);
 assert.equal(await count(),before,'既に数えた閲覧では投稿もスケッチも書き換えない');
 await Promise.all([
   adapter.recordImpressionBatch([{userId:13,postIds:[2,1],kind:'view'}],[1,2],[2,3]),
   adapter.addRawImpressions([2,1],[4,1]),
   adapter.recordImpressions(22,[1,2],'reaction'),
   adapter.recordImpressions(33,[2,1],'detail'),
 ]);
 assert.deepEqual(await rows(),[{id:1,raw:8,v:3,r:1,d:1},{id:2,raw:7,v:3,r:1,d:1},{id:3,raw:2,v:0,r:0,d:0}]);
 const sketches=(await pool.query('SELECT * FROM post_impression_sketches ORDER BY post_id')).rows;
 assert.equal(sketches.length,2);
 assert.equal((await pool.query("SELECT count(*) n FROM writes WHERE kind='posts'")).rows[0].n,'0');
 for(const row of sketches){
   const view=RoaringBitmap.deserialize(row.view_bitmap);
   assert.equal(view.cardinality(),3);assert.ok(view.has(11)&&view.has(12)&&view.has(13));
 }
});

test('PostgreSQL実DB: 既存4カウンタを欠落なく移し、投稿の変更・削除と競合しても一致する', { skip: !impressionTestPgUrl }, async t => {
 const {Pool}=require('pg');
 const schema='impression_lifecycle_'+require('node:crypto').randomBytes(8).toString('hex');
 const control=new Pool({connectionString:impressionTestPgUrl,max:1});
 await control.query(`CREATE SCHEMA "${schema}"`);
 const pool=new Pool({connectionString:impressionTestPgUrl,max:8,options:`-c search_path=${schema} -c deadlock_timeout=40ms -c statement_timeout=10000ms`});
 t.after(async()=>{await pool.end();await control.query(`DROP SCHEMA "${schema}" CASCADE`);await control.end()});
 await pool.query(`
 CREATE TABLE posts(id int PRIMARY KEY,user_id bigint NOT NULL,reply_to bigint,created_at timestamptz,
  impression_view_count int NOT NULL DEFAULT 0,impression_reaction_count int NOT NULL DEFAULT 0,
  impression_detail_count int NOT NULL DEFAULT 0,impression_raw_count int NOT NULL DEFAULT 0);
 CREATE TABLE post_impression_sketches(post_id int PRIMARY KEY REFERENCES posts(id) ON DELETE CASCADE,view_bitmap bytea,reaction_bitmap bytea,detail_bitmap bytea);
 INSERT INTO posts VALUES (1,-1,NULL,'2026-12-01',17,4,8,103),(2,3,1,'2026-12-02',0,0,0,0);
 `);
 await pool.query('BEGIN;'+migration+'COMMIT;');
 const db=new PostgresAdapter({});db.pool=pool;db.transactionRetries=0;
 assert.deepEqual(await db.getImpressionCounts(1),{view:17,reaction:4,detail:8,raw:103});
 assert.deepEqual(await db.getImpressionCounts(2),{view:0,reaction:0,detail:0,raw:0});
 assert.equal((await pool.query("SELECT count(*) n FROM information_schema.columns WHERE table_schema=$1 AND table_name='posts' AND column_name LIKE 'impression_%'",[schema])).rows[0].n,'0');
 await pool.query("INSERT INTO posts(id,user_id,reply_to,created_at) VALUES(3,4,1,'2026-12-03')");
 const metrics=db._getPostMetricsCache();
 metrics.set(3,{post_id:3,countersReady:true,impression_view_count:0,impression_raw_count:0});
 await db.addRawImpressions([3],[9]);assert.equal(metrics.get(3).impression_raw_count,9);
 // Parent metadata and counters are independent; simultaneous writes still serialize correctly.
 for(let round=0;round<6;round++){
  await Promise.all([
    pool.query('UPDATE posts SET user_id=$2,reply_to=$3,created_at=$4 WHERE id=$1',[3,10+round,round%2?2:null,`2026-12-${String(10+round).padStart(2,'0')}`]).catch(e=>{throw e}),
    db.recordImpressionBatch([{userId:100+round,postIds:[3],kind:'view'}],[3],[2]),
    db.addRawImpressions([3],[3]),
  ]);
 }
 assert.deepEqual(await db.getImpressionCounts(3),{view:6,reaction:0,detail:0,raw:39});
 assert.equal((await pool.query('SELECT count(*) n FROM posts p JOIN post_impression_metrics m ON m.post_id=p.id WHERE (p.user_id,p.reply_to,p.created_at) IS DISTINCT FROM (m.user_id,m.reply_to,m.created_at)')).rows[0].n,'0');
 await Promise.all([pool.query('DELETE FROM posts WHERE id=3'),db.recordImpressions(500,[3],'reaction'),db.addRawImpressions([3],[2])]);
 assert.equal((await pool.query('SELECT count(*) n FROM post_impression_metrics WHERE post_id=3')).rows[0].n,'0');
 assert.equal((await pool.query('SELECT count(*) n FROM post_impression_sketches WHERE post_id=3')).rows[0].n,'0');
});
