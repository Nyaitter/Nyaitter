'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { Client } = require('pg');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const { readRecommendationHead } = require('../../utils/recommendationHead');
const port = Number(process.env.NYAITTER_TEST_PG_PORT);

// Check the SQL actually sent by the adapter, not a second SQL implementation.
// Include ties, absent/system users, locks on the post or author, shadowed
// followed/unfollowed authors, and active/pending/inaccessible groups.
test('recommendation windows keep eligibility, field values, order and the sentinel across all pagination paths', {skip: !port}, async t => {
  const db = new Client({ host: '127.0.0.1', port, user: 'test', database: 'postgres' });
  await db.connect();
  t.after(() => db.end());
  await db.query(`
    CREATE TEMP TABLE users (id int primary key, settings jsonb, shadow boolean);
    CREATE TEMP TABLE follows (follower_id int, following_id int, primary key(follower_id,following_id));
    CREATE TEMP TABLE group_memberships (user_id int, group_id int, status text);
    CREATE TEMP TABLE posts (id int primary key, user_id int not null, created_at timestamptz, reply_to int,
      group_id int, lock boolean, tags jsonb, genres jsonb, repost_to int, like_count int, star_count int,
      repost_count int, reply_count int, recommendation_penalty real);
    INSERT INTO users SELECT i, jsonb_build_object('lock', i IN (4,5)), CASE WHEN i=12 THEN NULL ELSE i IN (6,7) END
      FROM generate_series(1,16) i;
    INSERT INTO follows VALUES (1,4),(1,6),(1,2);
    INSERT INTO group_memberships VALUES (1,1,'active'),(1,2,'pending'),(3,3,'active');
    INSERT INTO posts SELECT i, i%19-1, '2030-01-01'::timestamptz + (i%811)*interval '1 second',
      CASE WHEN i%17=0 THEN 3 END, CASE WHEN i%7=0 THEN 1+i%3 END, CASE WHEN i%31=0 THEN NULL ELSE i%11=0 END,
      jsonb_build_array(i%9),jsonb_build_array(i%6), CASE WHEN i%23=0 THEN 22 END,
      i%19, NULL, i%3, i%4, NULL FROM generate_series(1,72000) i;
    ANALYZE users; ANALYZE posts;`);
  const all = (await db.query('SELECT * FROM posts ORDER BY created_at DESC,id DESC')).rows;
  const followed = new Set([2,4,6]);
  const blocked = [9], muted = [8], present = new Set([11,20,143,49998]);
  const head = readRecommendationHead({present_ids: [...present]});
  for (const viewerId of [null,1]) {
    const visible = all.filter(p => {
      const id = p.user_id, isFollowed = viewerId && followed.has(id);
      if (p.reply_to || present.has(p.id) || id === viewerId) return false;
      if (viewerId && (blocked.includes(id) || muted.includes(id))) return false;
      if (p.group_id != null && !(viewerId && p.group_id === 1)) return false;
      if (!isFollowed && ([6,7].includes(id) || (p.group_id == null && (p.lock || [4,5].includes(id))))) return false;
      return true;
    });
    assert.ok(visible.length > 17000, 'deep page must be nonempty');
    for (const opts of [{limit:1}, {limit:100,offset:16383}, {limit:73,offset:16384},
      {limit:100,offset:200000}, {limit:7,offset:40000,beforeId:5000}, {limit:30,offset:40000,cursorId:37000,cursorCreatedAt:all[1000].created_at}]) {
      const adapter=Object.create(PostgresAdapter.prototype);
      adapter.getUserById = async () => ({block: blocked});
      adapter.getMuteIds = async () => muted;
      adapter.getPostFeedbackForUser = async () => ({});
      let window;
      adapter.pool = {query: async (sql,params) => {
        if (sql.includes('AS recommendation_penalty') && sql.includes('p.id <> ALL(')) window=(await db.query(sql,params)).rows;
        return {rows: []};
      }};
      await adapter.getRecommendedPostIds({viewerId,recommendationHead:head,...opts});
      const range=visible.filter(p => opts.beforeId ? p.id<opts.beforeId : opts.cursorId
        ? +p.created_at < +opts.cursorCreatedAt || (+p.created_at === +opts.cursorCreatedAt && p.id<opts.cursorId) : true);
      const start=opts.cursorId || opts.beforeId ? 0 : opts.offset||0;
      const expected=range.slice(start,start+Math.min(800,Math.max(240,opts.limit*8))+1).map(p => ({
        id:p.id,user_id:p.user_id,created_at:p.created_at,tags:p.tags,genres:p.genres,repost_to:p.repost_to,
        like_count:p.like_count,star_count:0,repost_count:p.repost_count,reply_count:p.reply_count,recommendation_penalty:0,
      }));
      assert.deepEqual(window.map(row => ({...row, created_at:new Date(row.created_at)})),expected,JSON.stringify({viewerId,...opts}));
    }
  }
  // Hundreds of rows share each millisecond, but most differ in microseconds.
  // The next raw window must be exactly adjacent even if score order differs.
  await db.query("UPDATE posts SET created_at='2030-01-01 00:00:00Z'::timestamptz + (id%2399)*interval '1 microsecond'");
  const adapter=Object.create(PostgresAdapter.prototype);
  adapter._likeTotalsReady=async()=>true;
  adapter.getRecommendationValueEvidence=async()=>new Map();
  const windows=[];
  adapter.pool={query:async(sql,params)=>{
    if (!sql.includes('AS recommendation_penalty') || !sql.includes('p.id <> ALL(')) return {rows:[]};
    const result=await db.query(sql,params);
    windows.push(result.rows.map(row=>row.id));
    return result;
  }};
  const first=await adapter.getRecommendedPostIds({limit:1,recommendationHead:head});
  assert.ok(first.use_offset_pagination);
  assert.match(first.next_window_key.createdAt,/\.\d{6}/);
  await adapter.getRecommendedPostIds({limit:1,recommendationHead:head,cursorCreatedAt:first.next_window_key.createdAt,cursorId:first.next_window_key.id});
  await adapter.getRecommendedPostIds({limit:1,recommendationHead:head,offset:first.next_offset});
  assert.deepEqual(windows[1], windows[2]);
  assert.equal(windows[0].at(-1),windows[1][0], 'old sentinel is the first row in the next window');

});
