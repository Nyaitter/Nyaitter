'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { searchProfileReactionPosts } = require('../../services/OrderedPostSearch');
const { buildTagRelations } = require('../../utils/relatedWords');
let PGlite;
for (const candidate of ['@electric-sql/pglite', process.env.NYAITTER_TEST_PGLITE_MODULE].filter(Boolean)) {
  try { ({ PGlite } = require(candidate)); break; } catch (_) { /* try next */ }
}

test('PostgreSQL の検索窓は一致した投稿本体だけを返し、疎な検索では列を絞る', async (t) => {
  const adapter = new PostgresAdapter({});
  const rows = [
    { id: 1, user_id: 2, content: 'needle', search_at: '2026-02-03', view_content: 'needle' },
    { id: 2, user_id: 2, content: 'other', search_at: '2026-02-02', view_content: 'other' },
    { id: 3, user_id: 2, content: 'needle', search_at: '2026-02-01', view_content: 'needle' },
  ];
  const query = t.mock.fn(async () => ({ rows: rows.map((row) => ({ ...row })) }));
  adapter.pool = { query };
  const archive = t.mock.method(adapter, '_applyPostBodyArchive', async (matchingRows) => {
    for (const row of matchingRows) row.content = 'archived content';
  });
  adapter._getTagRelations = async () => new Map();
  const options = { query: 'needle', phase: 'direct', limit: 2, includePosts: true };
  const window = await adapter.orderedSearchWindow(options);
  assert.equal(query.mock.callCount(), 1);
  assert.deepEqual(window.points.map(({ id, match }) => [id, match]), [[1, true], [2, false]]);
  assert.equal(window.more, true);
  assert.deepEqual(window.posts.map(({ id, content }) => [id, content]), [[1, 'archived content']]);
  assert.match(query.mock.calls[0].arguments[0], /p\.post_options/);
  assert.deepEqual(archive.mock.calls[0].arguments[0].map(({ id }) => id), [1]);

  const sparse = await adapter.orderedSearchWindow({ ...options, phase: 'all' });
  assert.equal(sparse.posts, undefined);
  assert.doesNotMatch(query.mock.calls[1].arguments[0], /p\.post_options/);
  assert.equal(archive.mock.callCount(), 1);
});

test('反応一覧は読み飛ばす窓でも閲覧条件を保ち、返却する本文と引用元を省かない', async () => {
  const posts = Array.from({ length: 220 }, (_, i) => ({ id: i + 1, user_id: 2, search_at: null, content: `本文${i + 1}` }));
  posts[0].user_id = 1;
  posts[1].post_options = { visibilityTargets: [1] };
  posts[2].post_options = { visibility: 'private' };
  posts[3].post_options = { visibilityTargets: [3] };
  posts[4].group_id = 'joined';
  posts[4].lock = true;
  posts[5].group_id = 'left';
  posts[6].user_id = 3;
  posts[7].lock = true;
  posts[8].scheduled_at = '2099-01-01';
  posts[206].lock = true;
  posts[206].reply_to = 1;
  posts[206].post_options = { visibilityTargets: [1] };
  const read = async full => {
    const db = new PostgresAdapter({});
    const projections = [], archived = [];
    db.getPostAuthorsByIds = async ids => ids.map(id => ({ id, settings: {}, block: [], shadow: id === 2 }));
    db.getViewerRelationshipSnapshot = async () => ({ mutedIds: [2] });
    db.getUserGroupIds = async () => ['joined'];
    db.getPostsByIds = async ids => ids.map(id => posts[id - 1]);
    db._applyPostBodyArchive = async rows => archived.push(...rows.map(row => row.id));
    db.pool = { async query(sql, values) {
      const projection = sql.split(' FROM ')[0];
      projections.push(projection);
      const start = sql.includes('r.post_id >') ? values[1] : 0;
      const rows = posts.slice(start, start + values.at(-1)).map(post => Object.fromEntries(
        Object.entries(post).filter(([key]) => key === 'search_at' || projection.includes(`p.${key}`))));
      return { rows };
    } };
    if (full) db.orderedSearchWindow = options => PostgresAdapter.prototype.orderedSearchWindow.call(db, options);
    const result = await searchProfileReactionPosts(db, { ownerId: 9, section: 'stars', viewerId: 1,
      knownViewer: { id: 1, settings: {}, block: [3] }, query: '', limit: 3, offset: 200 });
    return { result, projections, archived };
  };
  const { result, projections, archived } = await read(false);
  const baseline = await read(true);
  assert.deepEqual(result.ids, [207, 208, 209]);
  assert.deepEqual(result.posts, baseline.result.posts);
  assert.ok(result.has_more && result.next_cursor);
  assert.equal(result.visibilityContext.visibilityTargets.get(1).content, '本文1');
  assert.doesNotMatch(projections[0], /p\.content|impression|p\.attachments/);
  assert.match(projections[0], /p\.age_rating/);
  assert.deepEqual(archived, baseline.archived.slice(200));
});

test('短い日本語の検索は直接一致と関連語を区別し、単字では共起表を読まない', async () => {
  const db = new PostgresAdapter({});
  db.pool = { query: async () => ({ rows: ['猫又', '又猫', '猫と又', '妖怪'].map((content, i) => ({ id: i + 1, content })) }) };
  let reads = 0;
  db._getTagRelations = async () => {
    reads++;
    return buildTagRelations([['猫又', '妖怪'], ['妖怪', '猫又']]);
  };
  const matches = async (query, phase) => (await db.orderedSearchWindow({ query, phase, limit: 10 }))
    .points.filter(p => p.match).map(p => p.id);
  assert.deepEqual(await matches('猫', 'all'), [1, 2, 3]);
  assert.deepEqual(await matches('猫', 'related'), []);
  assert.equal(reads, 0);
  assert.deepEqual(await matches('猫又', 'direct'), [1]);
  assert.deepEqual(await matches('猫又', 'related'), [4]);
  assert.deepEqual(await matches('猫又', 'all'), [1, 4]);
  db.pool.query = async () => { throw Object.assign(new Error('timeout'), { code: '57014' }); };
  await assert.rejects(matches('猫', 'all'), { statusCode: 503, code: '57014' });
});

test('public search ACL sets preserve every original visibility boundary', { skip: !PGlite }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.waitReady;
  await db.exec(`
    CREATE TABLE users (id bigint PRIMARY KEY, "block" jsonb NOT NULL DEFAULT '[]', settings jsonb NOT NULL DEFAULT '{}', shadow boolean NOT NULL DEFAULT false);
    CREATE TABLE posts(id bigint PRIMARY KEY,user_id bigint NOT NULL,group_id int,lock boolean,scheduled_at timestamptz,reply_to bigint);
    CREATE TABLE follows(follower_id bigint NOT NULL,following_id bigint NOT NULL);
    CREATE TABLE user_mutes(user_id bigint NOT NULL,muted_user_id bigint NOT NULL);
    INSERT INTO users(id) SELECT generate_series(1,16);
    INSERT INTO users(id) VALUES(-1);
    UPDATE users SET "block"='[2,"3",4.0,"005",null,{},[6]]' WHERE id=1;
    UPDATE users SET "block"='[1]' WHERE id=6;
    UPDATE users SET "block"='["1"]' WHERE id=7;
    UPDATE users SET settings='{"lock":true}' WHERE id IN (9,10,11);
    UPDATE users SET shadow=true WHERE id IN (12,13);
    INSERT INTO follows VALUES (1,10),(10,1),(1,13);
    INSERT INTO user_mutes VALUES (1,14);
    INSERT INTO posts(id,user_id,group_id,lock,scheduled_at,reply_to) VALUES
      (1,1,NULL,false,NOW(),NULL),
      (2,2,NULL,false,NULL,NULL),(3,3,NULL,false,NULL,NULL),(4,4,NULL,false,NULL,NULL),
      (5,5,NULL,false,NULL,NULL),(6,6,NULL,false,NULL,NULL),(7,7,NULL,false,NULL,NULL),
      (8,8,NULL,true,NULL,NULL),(9,9,NULL,false,NULL,NULL),(10,10,NULL,false,NULL,NULL),
      (11,11,NULL,false,NULL,1),(12,12,NULL,false,NULL,NULL),(13,13,NULL,false,NULL,NULL),
      (14,14,NULL,false,NULL,NULL),(15,15,NULL,false,NOW(),NULL),(16,16,NULL,false,NULL,NULL),
      (17,-1,NULL,false,NULL,NULL),(18,1,1,false,NULL,NULL),
      (19,9,NULL,false,NULL,8),(20,9,NULL,false,NULL,9999);
  `);
  const adapter = new PostgresAdapter({});
  const flags = {block:true,locked:true,scheduled:true,shadow:true,muted:true};
  const read = async (viewer, publicSearch, candidateLookup = false, alias = "p") => {
    const values=[];
    const acl=adapter._viewerPostExclusionSql(alias,values,viewer,{...flags,...(publicSearch?{publicSearch, publicSearchCandidateLookup:candidateLookup}: {})});
    return (await db.query(`SELECT id FROM posts ${alias} WHERE group_id IS NULL${acl ? ' AND '+acl : ''} ORDER BY id`,values)).rows.map(row=>Number(row.id));
  };
  const readPhased = async (viewer) => {
    const values = [];
    const acl = adapter._viewerPostExclusionSql('candidate_post', values, viewer,
      { ...flags, publicSearch: true, publicSearchLateAlias: 'visible_post' });
    const statement = acl ? `
      SELECT matched.id FROM (
        SELECT candidate_post.id FROM posts candidate_post WHERE candidate_post.group_id IS NULL AND ${acl.covering}
        ORDER BY candidate_post.id OFFSET 0
      ) AS matched
      CROSS JOIN LATERAL (
        SELECT 1 FROM posts AS visible_post WHERE visible_post.id = matched.id AND ${acl.requiresHeap} OFFSET 0
      ) AS visible
      ORDER BY matched.id`
      : 'SELECT id FROM posts WHERE group_id IS NULL ORDER BY id';
    return (await db.query(statement, values)).rows.map(row=>Number(row.id));
  };
  for (const viewer of [1,2,3,9,16,null]) {
    assert.deepEqual(await read(viewer,true,true),await read(viewer,true));
    assert.deepEqual(await read(viewer,true,true,""),await read(viewer,true));
  }
  assert.deepEqual(await read(1,true),[1,5,10,11,13,16,17]);
  for (const viewer of [1,2,5,6,9,10,12,13,14,16,null]) {
    const expected = await read(viewer,false);
    assert.deepEqual(await read(viewer,true), expected, `viewer ${viewer}`);
    assert.deepEqual(await readPhased(viewer), expected, `phased viewer ${viewer}`);
  }
});

test('simple search retrieves only the requested depth, shares concurrent misses, and reuses complete or deeper results', async () => {
  const adapter = new PostgresAdapter({});
  const calls=[];
  adapter._searchSimplePostIdsUncached = async (_q, options) => {
    calls.push(options.normalizedLimit);
    await new Promise(resolve=>setImmediate(resolve));
    return {rows:Array.from({length:Math.min(44,options.normalizedLimit+1)},(_,i)=>({id:100-i,created_at:'2026-01-01T00:00:00.000Z'}))};
  };
  const opt={normalizedLimit:30,normalizedOffset:0,normalizedBeforeId:null,decodedCursor:null,cursorTier:null,viewerId:1};
  const simultaneous=await Promise.all(Array.from({length:12},()=>adapter._searchSimplePostIds('猫',opt)));
  assert.deepEqual(calls,[30]);
  assert.ok(simultaneous.every(result=>result.ids.length===30&&result.has_more));
  assert.equal((await adapter._searchSimplePostIds('猫',{...opt,normalizedLimit:10})).ids.length,10);
  assert.deepEqual(calls,[30]);
  const more=await Promise.all([50,60].map(normalizedLimit=>adapter._searchSimplePostIds('猫',{...opt,normalizedLimit})));
  assert.deepEqual(calls,[30,50]);
  assert.ok(more.every(result=>result.ids.length===44&&!result.has_more));
  await adapter._searchSimplePostIds('猫',{...opt,viewerId:2});
  assert.deepEqual(calls,[30,50,30]);
});

test('the winning early plan never reserves a connection for a delayed plan', async () => {
  const adapter=new PostgresAdapter({});
  let connects=0,releases=0;
  adapter.pool={connect:async()=>{++connects;return {query:async()=>({rows:[{id:1}]}),release:()=>{++releases;}}}};
  const result=await adapter._raceSearchPlans([{mode:'first',early:true,sql:'first'},{mode:'delayed',sql:'delayed',startDelayMs:50}]);
  assert.equal(result.mode,'first');
  assert.equal(connects,1);
  assert.equal(releases,1);
});

test('queued candidate with a saturated pool is released without executing after ordered wins', async () => {
  const adapter=new PostgresAdapter({});
  let connects=0,releases=0,candidateQueries=0,resolveWaiting;
  const client={query:async()=>({rows:[{id:2}]}),release:()=>{++releases;resolveWaiting?.();}};
  adapter.pool={connect:async()=>{
    if (++connects===1) return client;
    await new Promise(resolve=>{resolveWaiting=resolve;});
    return {query:async()=>{++candidateQueries;return {rows:[]}},release:()=>{++releases;}};
  }};
  const result=await adapter._raceSearchPlans([{mode:'first',early:true,sql:'first'},{mode:'queued',sql:'queued',startDelayMs:0}]);
  assert.equal(result.mode,'first');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(connects,2);
  assert.equal(candidateQueries,0);
  assert.equal(releases,2);
});


test('候補確認中に別のプランが終わったら、取消後に本検索を始めない', async () => {
  const db = new PostgresAdapter({});
  const ordered = Promise.withResolvers(), probe = Promise.withResolvers();
  const statements = [], released = [];
  let pid = 0;
  db.pool = { async connect() {
    const processID = ++pid;
    return { processID, release: discard => released.push([processID, !!discard]), async query(sql) {
      statements.push(sql);
      if (sql === 'ordered') await ordered.promise;
      if (sql === 'EXPLAIN candidate') {
        ordered.resolve();
        await probe.promise;
      }
      if (sql.includes('pg_cancel_backend')) probe.resolve();
      if (sql === 'ROLLBACK') throw new Error('rollback failed');
      return { rows: [] };
    } };
  } };
  const result = await db._raceSearchPlans([
    { mode: 'ordered', sql: 'ordered', early: true },
    { mode: 'candidate', sql: 'candidate', early: true, settings: 'BEGIN', requireBitmap: true },
  ]);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(result.mode, 'ordered');
  assert.ok(statements.includes('ROLLBACK'));
  assert.ok(!statements.includes('candidate'));
  assert.deepEqual(released.sort(), [[1, false], [2, true], [3, false]]);
});

test('bitmap probes only recognize a bitmap scan of search posts, not ACL subplans', async () => {
  const adapter=new PostgresAdapter({});
  const probe=(key,plan)=>adapter._probePlanUsesBitmap(async()=>({rows:plan.split('\n').map(line=>({'QUERY PLAN':line}))}),key,'SELECT id FROM posts',[]);
  assert.equal(await probe('ordered', 'Index Scan using idx_posts_search_ordered on posts  (cost=1..2 rows=10 width=12)\n  -> Bitmap Heap Scan on posts parent_post  (cost=1..2 rows=10 width=12)\n  -> Bitmap Heap Scan on users  (cost=1..2 rows=10 width=12)'),false);
  assert.equal(await probe('bitmap','Bitmap Heap Scan on posts  (cost=1..2 rows=10 width=12)'),true);
  assert.equal(await probe('group','Bitmap Heap Scan on posts p  (cost=1..2 rows=10 width=12)'),true);
});

test('単字検索の派生表は本文・タグ・グループ・削除・rollbackを反映し、印象更新では書き換えない', { skip: !PGlite }, async t => {
  const db = new PGlite();
  t.after(() => db.close());
  await db.waitReady;
  await db.exec(`
    CREATE TABLE posts (
      id integer PRIMARY KEY, content text NOT NULL,
      view_content text, tags jsonb, group_id int, impression_view_count int DEFAULT 0,
      view_content_lower text GENERATED ALWAYS AS (lower(view_content)) STORED,
      tags_search_text_lower text GENERATED ALWAYS AS (lower(tags::text)) STORED
    );
    INSERT INTO posts(id,content,view_content,tags,group_id) VALUES
      (1,'猫甲','猫甲','["星乙"]',NULL),(2,'猫','猫','[]',42),(3,'english','english','[]',NULL);
  `);
  await db.exec(require('node:fs').readFileSync(require('node:path').join(__dirname,'../../migrations/136_post_search_jp_chars.sql'),'utf8'));
  const tokens = word => [...new Set([...word].map(ch => ch.codePointAt(0)-12288))].sort((a,b)=>a-b);
  const all = () => db.query('SELECT post_id,chars,ctid::text AS version FROM post_search_jp_chars ORDER BY post_id').then(r=>r.rows);
  let result=await all();
  assert.deepEqual(result.map(r=>[r.post_id,r.chars]),[[1,tokens('猫甲星乙')]]);
  const before=result[0].version;
  await db.exec('UPDATE posts SET impression_view_count=99 WHERE id=1');
  assert.equal((await all())[0].version,before);
  await db.exec("UPDATE posts SET content='変更するが表示本文は同じ' WHERE id=1");
  assert.equal((await all())[0].version,before);
  await db.exec("UPDATE posts SET view_content='冂',tags='[]' WHERE id=1");
  assert.deepEqual((await all())[0].chars,tokens('冂'));
  await db.exec('UPDATE posts SET group_id=NULL WHERE id=2');
  assert.deepEqual((await all()).map(r=>[r.post_id,r.chars]),[[1,tokens('冂')],[2,tokens('猫')]]);
  await db.exec('BEGIN; UPDATE posts SET group_id=42 WHERE id=1; DELETE FROM posts WHERE id=2; ROLLBACK;');
  assert.equal((await all()).length,2);
  await db.exec("UPDATE posts SET view_content=NULL WHERE id=1; DELETE FROM posts WHERE id=2;");
  assert.deepEqual(await all(),[]);
  await db.exec(`INSERT INTO posts(id,content,view_content,tags) VALUES(4,'空','', '["星"]')`);
  assert.deepEqual((await all()).map(r=>[r.post_id,r.chars]),[[4,tokens('星')]]);
});

test('非表示の候補をまたぐ検索は段とマイクロ秒を保って次の候補から再開する', { skip: !PGlite }, async t => {
  const { getDiscoverablePostPage } = require('../../services/PostDiscoveryQueryService');
  const InMemoryAdapter = require('./InMemoryAdapter');
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`CREATE TABLE posts(id int, created_at timestamptz, group_id int,
    view_content_lower text, tags_search_text_lower text DEFAULT '');`);
  const ids = [];
  for (let i = 0; i < 12; i++) {
    const content = i === 0 ? 'direct' : 'related';
    const { id } = await db.createPost({ userId: author.id, content, lock: i < 5 });
    ids.push(id);
    await pg.query(`INSERT INTO posts(id,created_at,view_content_lower)
      VALUES ($1, '2030-01-01'::timestamptz + $2 * interval '1 microsecond', $3)`, [id, 50-i, content]);
  }
  const adapter = new PostgresAdapter({});
  adapter._searchRelatedWords = async () => ['related'];
  adapter._viewerPostExclusionSql = () => '';
  adapter._runSimpleSearchQuery = async (_, __, sql, values) => (await pg.query(sql, values)).rows;
  const calls = [];
  const page = await getDiscoverablePostPage({
    db, limit: 2, candidateSlack: 0, offset: 1,
    fetchCandidatePage: opts => {
      calls.push(opts);
      return adapter.searchPostIds('direct', opts.limit, opts.offset, opts.beforeId, null, opts);
    },
  });
  assert.deepEqual(page.ids, ids.slice(6, 8));
  assert.equal(page.has_more, true);
  assert.equal(page.next_window_key, undefined);
  assert.deepEqual(calls.map(c => c.offset), [0, 0]);
  assert.equal(calls[1].cursorId, ids[2]);
  assert.match(calls[1].cursorCreatedAt, /\.000048/);
  assert.equal(require('../../utils/postCursor').decodePostCursor(calls[1].cursor).position, 1);
});

test('投稿者と本文をまたぐ条件は候補検索と順序走査で一致する', { skip: !PGlite }, async t => {
  const { resolvePostSearchQuery } = require('../../utils/postSearchQuery');
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE users(id int, name text, handle_id text, bio text, shadow boolean, "freeze" text);
    INSERT INTO users VALUES (1,'ねこ','cat','海 100%',false,NULL),
      (2,'いぬ','dog','山',false,NULL),(3,'ねこ','cat3','海',true,NULL),(4,'ねこ','cat4','海',false,'frozen');
    CREATE TABLE posts(id int, user_id int, created_at timestamptz, group_id int, view_content text,
      tags_search_text text DEFAULT '', view_content_lower text GENERATED ALWAYS AS (lower(view_content)) STORED,
      tags_search_text_lower text GENERATED ALWAYS AS (lower(tags_search_text)) STORED);
    INSERT INTO posts(id,user_id,created_at,view_content,tags_search_text) VALUES
      (1,1,now(),'やりますね',''),(2,2,now(),'ねこ','海'),(3,3,now(),'やりますね',''),
      (4,4,now(),'やりますね',''),(5,2,now(),'やりますね','ねこ'),(6,1,now(),'関連',''),(7,2,now(),'関連','');
  `);
  const migration = name => require('node:fs').readFileSync(require('node:path').join(__dirname, '../../migrations', name), 'utf8');
  await pg.exec(migration('140_profile_search_chars.sql'));
  await pg.exec(migration('087_post_search_spaced_private_use_trgm.sql').split('CREATE INDEX')[0]);
  const db = new PostgresAdapter({});
  db.pool = pg;
  db._viewerPostExclusionSql = () => '';
  db.getUserByScid = async () => null;
  db.getUserByHandleId = async () => null;
  db._searchRelatedWords = async () => ['関連'];
  db._runShortConjunctionSearch = async ordered => {
    const { spaced } = ordered.indexed;
    const rows = (await pg.query(ordered.sql, ordered.values)).rows;
    assert.deepEqual((await pg.query(spaced.sql, spaced.values)).rows, rows);
    return rows;
  };
  db._runAdvancedSearchQuery = db._runSimpleSearchQuery = async (sql, values, ordered, params, candidate) => {
    const a = (await pg.query(sql, values)).rows;
    const b = (await pg.query(ordered, params)).rows;
    assert.deepEqual(a, b);
    if (candidate?.sql) assert.deepEqual((await pg.query(candidate.sql, candidate.values)).rows, a);
    return a;
  };
  for (const [q, expected] of [
    ['ねこ', [6, 5, 2, 1, 7]], ['ねこ やりますね', [5, 1]], ['ねこ やり', [5, 1]], ['content:ねこ', [2]],
    ['me:"海 100%"', [6, 1]], ['me:海 content:やりますね', [1]],
    ['from:ca -content:関連', [1]], ['me:山 OR content:ねこ', [7, 5, 2]],
    ['-me:海 content:やりますね', [5, 4, 3]],
  ]) {
    const searchFilters = await resolvePostSearchQuery(db, q);
    const result = await db.searchPostIds(q, 20, 0, null, null, { searchFilters });
    assert.deepEqual(result.ids, expected, q);
  }
});
