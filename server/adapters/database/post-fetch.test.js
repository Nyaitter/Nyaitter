'use strict';

// ポスト取得経路のクエリ形の回帰テスト。
// フォロー中タイムラインは著者が多い場合に走査を試し、制限時間を
// 超えたら著者ごとの取得へ切り替える。通知は取得範囲を先に絞る。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

function timelineAdapter({ authorCount, scanFails = false }) {
  const adapter = new PostgresAdapter({});
  const state = { scanSelects: 0, lateralSelects: 0, boundedSelects: 0, timeouts: [] };
  const postRow = {
    id: 11, user_id: 2, content: '本文', view_content: '本文', attachments: [],
    tags: [], genres: [], created_at: '2026-01-01T00:00:00.000Z',
    author_id: 2, author_name: '著者', author_handle: 'author',
  };
  const client = {
    async query(sql) {
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      if (sql.includes('statement_timeout')) { state.timeouts.push(sql); return { rows: [] }; }
      if (sql.includes('user_id = ANY')) {
        state.scanSelects += 1;
        if (scanFails) {
          const error = new Error('canceling statement due to statement timeout');
          error.code = '57014';
          throw error;
        }
        return { rows: [postRow] };
      }
      return { rows: [] };
    },
    release() {},
  };
  adapter.pool = {
    async connect() { return client; },
    async query(sql) {
      if (sql.includes('FROM follows')) {
        return { rows: Array.from({ length: authorCount }, (_, i) => ({ author_id: i + 2 })) };
      }
      if (sql.includes('count(*)::int AS n')) return { rows: [] };
      if (sql.includes('JOIN LATERAL')) {
        // 著者ごとの上限が取得範囲より小さいものが上限付き取得。
        if (/LIMIT (?:[1-9]|\d{2})\n/.test(sql) && !sql.includes('LIMIT 31\n')) {
          state.boundedSelects += 1;
          return {
            rows: Array.from({ length: 31 }, (_, i) => ({
              ...postRow,
              id: 100 - i,
              user_id: i + 2,
              created_at: new Date(Date.UTC(2026, 0, 1) - i * 60000).toISOString(),
            })),
          };
        }
        state.lateralSelects += 1;
        return { rows: [postRow] };
      }
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  return { adapter, state };
}

test('フォロー中タイムラインは著者が多い場合に走査で取得する', async () => {
  const { adapter, state } = timelineAdapter({ authorCount: 300 });
  const result = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30 });
  assert.deepEqual(result.ids, [11]);
  assert.equal(state.scanSelects, 1);
  assert.equal(state.lateralSelects, 0);
  assert.equal(state.timeouts.length, 1);
});

test('フォロー中タイムラインの走査が制限時間を超えたら著者ごとの上限付き取得へ切り替える', async () => {
  const { adapter, state } = timelineAdapter({ authorCount: 300, scanFails: true });
  const result = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30 });
  assert.equal(result.ids.length, 30);
  assert.equal(state.scanSelects, 1);
  assert.equal(state.boundedSelects, 1);
  assert.equal(state.lateralSelects, 0);
});

test('フォロー中タイムラインは著者が少ない場合に著者ごとに取得する', async () => {
  const { adapter, state } = timelineAdapter({ authorCount: 10 });
  const result = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30 });
  assert.deepEqual(result.ids, [11]);
  assert.equal(state.scanSelects, 0);
  assert.equal(state.lateralSelects, 1);
});

test('通知は取得範囲を絞ってから著者と対象ポストを結合する', async () => {
  const adapter = new PostgresAdapter({});
  let captured = '';
  const client = {
    async query(sql) {
      if (sql.includes('SELECT')) captured = sql;
      return { rows: [] };
    },
    release() {},
  };
  adapter.pool = {
    async connect() { return client; },
  };
  await adapter.getNotifications(1000, 50, 3000);
  const limitAt = captured.indexOf('LIMIT');
  const joinAt = captured.indexOf('LEFT JOIN users');
  assert.ok(limitAt > 0 && joinAt > limitAt);
  assert.ok(captured.includes('WITH top_ids AS'));
});

const pgModule = process.env.NYAITTER_TEST_PGLITE_MODULE;
test('通知の送信者と対象投稿は一括取得と一致し、宛先の閲覧制限を守る', { skip: !pgModule }, async (t) => {
  const { PGlite } = require(pgModule);
  const { serializeNotifications } = require('../../utils/serialize');
  const InMemoryAdapter = require('./InMemoryAdapter');
  const config = require('../../config');
  const autoMod = config.autoMod;
  config.autoMod = { ...autoMod, mode: 'v2' };
  t.after(() => { config.autoMod = autoMod; });
  const pg = new PGlite();
  t.after(() => pg.close());
  await pg.exec(`
    CREATE TABLE users (
      id int PRIMARY KEY, name text, scid text, handle text, handle_id text, icon_data text,
      bio text, header_image text, settings jsonb DEFAULT '{}', reward_badges jsonb DEFAULT '[]',
      block jsonb DEFAULT '[]', verify boolean, admin boolean, shadow boolean,
      created_at timestamptz DEFAULT now(), auth_provider text, external_id text
    );
    CREATE TABLE posts (
      id int PRIMARY KEY, user_id int, content text, view_content text, tags jsonb, genres jsonb,
      tags_generated_at timestamptz, extraction_version int, attachments jsonb, mask boolean,
      mask_reason text, language text, lock boolean, age_rating int, announcement boolean,
      group_id text, group_announcement boolean, scheduled_at timestamptz, reply_control text,
      reply_to int, repost_to int, like_count int, star_count int, repost_count int, reply_count int,
      impression_view_count int, impression_reaction_count int, impression_detail_count int,
      impression_raw_count int, recommendation_penalty real, created_at timestamptz DEFAULT now(),
      post_options jsonb
    );
    CREATE TABLE user_mutes (user_id int, muted_user_id int);
    CREATE TABLE notifications (
      id bigint PRIMARY KEY, user_id int, from_user_id int, type text, post_id int, target jsonb,
      actors jsonb, actor_count int, message text, read boolean, clicked boolean, created_at timestamptz DEFAULT now()
    );
    INSERT INTO users (id, name, handle_id, auth_provider, external_id, settings, block) VALUES
      (1, '宛先', 'viewer', 'local', null, '{}', '[]'),
      (2, '投稿者', 'author', 'local', null, '{}', '[]'),
      (3, '鍵', 'locked', 'local', null, '{"lock":true}', '[]'),
      (4, 'ブロック', 'blocked', 'local', null, '{}', '[1]'),
      (10, '送信者', 'sender', 'nyaitter', '9876', '{"display_ranks":{"trust":"Credible"}}', '[4]');
    INSERT INTO posts (id, user_id, content) VALUES
      (101, 1, '返信先'), (102, 2, '返信'), (103, 2, '鍵投稿'), (104, 3, '鍵アカウント'),
      (105, 4, 'ブロック'), (106, 2, '予約'), (107, 2, 'マスク'), (108, 2, 'グループ'),
      (109, 2, '限定'), (110, 2, '引用'), (111, 2, '年齢制限'), (112, 2, '公開');
    UPDATE posts SET lock = true, reply_to = 101 WHERE id = 102;
    UPDATE posts SET lock = true WHERE id = 103;
    UPDATE posts SET scheduled_at = now() + interval '1 day' WHERE id = 106;
    UPDATE posts SET mask = true WHERE id = 107;
    UPDATE posts SET group_id = 'group' WHERE id = 108;
    UPDATE posts SET post_options = '{"visibility":"followers"}' WHERE id = 109;
    UPDATE posts SET repost_to = 109, post_options = '{"visibilityTargets":[109]}' WHERE id = 110;
    UPDATE posts SET age_rating = 18 WHERE id = 111;
    INSERT INTO notifications (id, user_id, from_user_id, type, post_id)
      SELECT 1000 - id, 1, 10, 'like', id FROM posts;
    INSERT INTO notifications (id, user_id, type) VALUES (1, 1, 'admin_notice');
  `);
  await pg.exec('BEGIN;'+require('node:fs').readFileSync(require('node:path').join(__dirname,'../../migrations/135_post_impression_metrics.sql'),'utf8')+'COMMIT;');
  const adapter = new PostgresAdapter();
  const query = (sql, params) => params ? pg.query(sql, params) : pg.exec(sql);
  adapter.pool = { query, connect: async () => ({ query, release() {} }) };
  const rows = await adapter.getNotifications(1);
  const [sender] = await adapter.getPostAuthorsByIds([10]);
  const posts = await adapter.getPostsByIds(rows.slice(0, -1).map(row => row.postId));
  assert.deepEqual(rows.slice(0, -1).map(row => row.targetPost), posts);
  assert.deepEqual(rows[0].fromUser, sender);
  assert.equal(rows.at(-1).fromUser, null);
  assert.equal(rows.at(-1).targetPost, null);

  const db = new InMemoryAdapter();
  db.users.set(1, { id: 1, age_estimate: 10 });
  db.getPostAuthorsByIds = adapter.getPostAuthorsByIds.bind(adapter);
  db.getPostsByIds = adapter.getPostsByIds.bind(adapter);
  const expected = await serializeNotifications(db, rows.map(({ fromUser, targetPost, ...row }) => row));
  const userReads = t.mock.method(db, 'getPostAuthorsByIds');
  const postReads = t.mock.method(db, 'getPostsByIds');
  const output = await serializeNotifications(db, rows);
  assert.equal(userReads.mock.callCount(), 0);
  assert.equal(postReads.mock.callCount(), 0);
  assert.deepEqual(output, expected);
  assert.equal(output[0].from.handle_id, 'sender');
  assert.equal(output[0].from.nyaitter_id, '#9876');
  assert.deepEqual(output.map(row => row.target_post), [
    { id: 101, content: '返信先' }, { id: 102, content: '返信' }, null, null, null, null,
    { id: 107, content: '' }, null, null, null, null, { id: 112, content: '公開' }, null,
  ]);
});

test('ID指定のポスト取得は著者を結合せず分けて引く', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql, values) {
      queries.push(sql);
      if (sql.includes('FROM posts')) {
        return {
          rows: [
            { id: 11, user_id: 2, content: '本文', view_content: '本文', attachments: [], tags: [], genres: [], created_at: '2026-01-01T00:00:00.000Z' },
            { id: 12, user_id: 3, content: '本文2', view_content: '本文2', attachments: [], tags: [], genres: [], created_at: '2026-01-01T00:00:00.000Z' },
          ],
        };
      }
      if (sql.includes('FROM users')) {
        assert.deepEqual(values[0], [2, 3]);
        return {
          rows: [
            { id: 2, name: '著者', handle: 'author', settings: {}, block: [] },
          ],
        };
      }
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  const posts = await adapter.getPostsByIds([11, 12]);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].author.name, '著者');
  assert.ok(!posts[1].author);
  assert.ok(queries.every((sql) => !sql.includes('LEFT JOIN users')));
  // 検索用の生成列は投稿本体の取得では読まない。
  assert.ok(queries.every((sql) => !sql.includes('view_content_lower') && !sql.includes('tags_search_text')));
});

test('フォロー中タイムラインの深い取得は取得分だけを返す形にする', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('FROM follows')) {
        return { rows: Array.from({ length: 10 }, (_, i) => ({ author_id: i + 2 })) };
      }
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30, offset: 3000 });
  const lateral = queries.find((sql) => sql.includes('JOIN LATERAL'));
  assert.ok(lateral.includes('LIMIT 3031\n\t\t\t\t\t) p ON TRUE'));
  assert.ok(lateral.includes('ORDER BY p.created_at DESC, p.id DESC LIMIT 31 OFFSET $2'));
});

test('全体タイムラインは公開分と所属グループ分を分けて拾う', async () => {
  const adapter = new PostgresAdapter({});
  let captured = '';
  let capturedValues = null;
  adapter.pool = {
    async query(sql, values) {
      captured = sql;
      capturedValues = values;
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  await adapter.getTimelinePostIds({ tab: 'all', viewerId: 1000, limit: 30, offset: 3000 });
  assert.ok(captured.includes('UNION ALL'));
  assert.ok(captured.includes('gm.user_id = $1'));
  assert.ok(captured.includes('LIMIT 3031'));
  assert.ok(captured.includes('LIMIT 31 OFFSET $2'));
  assert.deepEqual(capturedValues, [1000, 3000]);
  assert.ok(!captured.includes('EXISTS (SELECT 1 FROM likes'));
});

test('メトリクス取得は閲覧者の反応を取得分だけ結合する', async () => {
  const adapter = new PostgresAdapter({});
  let captured = '';
  adapter.pool = {
    async query(sql) {
      captured = sql;
      return { rows: [] };
    },
  };
  await adapter.getPostMetricsBatch([11, 12], 1000);
  assert.ok(captured.includes('LEFT JOIN likes l_viewer'));
  assert.ok(!captured.includes('EXISTS (SELECT 1 FROM likes'));
});

test('プロフィール・引用・反応者・フォロー一覧は取得範囲を絞ってから本体を結合する', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql) {
      queries.push(sql);
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  await adapter.getProfilePostIds({ userId: 7, order: 'recommended', limit: 30, offset: 400 });
  await adapter.getQuotesOfPost(42, 30, 3000);
  await adapter.getLikesOfPost(42, 30, 3000);
  await adapter.getRepostsOfPost(42, 30, 3000);
  await adapter.getStarsOfPost(42, 30);
  await adapter.getFollowers(7, 30, 3900, { withNextCursor: true });
  await adapter.getFollowing(7, 30, 3900, { withNextCursor: true });
  await adapter.getFriends(7, 30, 3900, { withNextCursor: true });
  await adapter.getPostsByUserId(7, 30, null, 3900);
  assert.equal(queries.length, 9);
  for (const sql of queries) {
    const limitAt = sql.indexOf('LIMIT');
    const joinAt = Math.max(sql.indexOf('JOIN users'), sql.indexOf('JOIN posts p'));
    assert.ok(sql.includes('WITH top_ids AS'), sql);
    assert.ok(limitAt > 0 && joinAt > limitAt, sql);
  }
});

test('フォロー中タイムラインは走査が制限時間を超えた閲覧者を覚えて次回から著者ごとに取得する', async () => {
  const { adapter, state } = timelineAdapter({ authorCount: 300, scanFails: true });
  await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30 });
  const second = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30, offset: 1000 });
  assert.equal(second.ids.length, 30);
  assert.equal(state.scanSelects, 1);
  assert.equal(state.boundedSelects, 2);
  assert.equal(state.lateralSelects, 0);
  // 別の閲覧者は走査から試す
  await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1001, limit: 30 });
  assert.equal(state.scanSelects, 2);
});

test('フォロー中タイムラインの深い取得は著者ごとの上限で足りれば走査しない', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  const postRow = (id) => ({
    id, user_id: 2, content: '本文', view_content: '本文', attachments: [],
    tags: [], genres: [], created_at: '2026-01-01T00:00:00.000Z',
    author_id: 2, author_name: '著者', author_handle: 'author',
  });
  adapter.pool = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('FROM follows')) {
        return { rows: Array.from({ length: 300 }, (_, i) => ({ author_id: i + 2 })) };
      }
      if (sql.includes('count(*)::int AS n')) return { rows: [] };
      if (sql.includes('JOIN LATERAL')) {
        return { rows: Array.from({ length: 31 }, (_, i) => postRow(100 - i)) };
      }
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  const result = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30, offset: 30000 });
  assert.equal(result.ids.length, 30);
  assert.equal(result.has_more, true);
  assert.ok(!queries.some((sql) => sql.includes('user_id = ANY')));
  const bounded = queries.find((sql) => sql.includes('JOIN LATERAL') && !sql.includes('count(*)::int AS n'));
  // 著者ごとの上限は取得範囲を著者数で割った分に余裕を持たせた値で、
  // 取得範囲そのものよりずっと小さい。
  assert.ok(bounded.includes('LIMIT 139\n'), bounded);
  assert.ok(queries.some((sql) => sql.includes('count(*)::int AS n')));
});

test('フォロー中タイムラインの深い取得は上限を超える著者がいても追加分だけを合わせて返す', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  const postRow = (id) => ({
    id, user_id: 2, content: '本文', view_content: '本文', attachments: [],
    tags: [], genres: [], created_at: '2026-01-01T00:00:00.000Z',
    author_id: 2, author_name: '著者', author_handle: 'author',
  });
  adapter.pool = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('FROM follows')) {
        return { rows: Array.from({ length: 300 }, (_, i) => ({ author_id: i + 2 })) };
      }
      if (sql.includes('count(*)::int AS n')) {
        return { rows: [{ author_id: 2, n: 200 }] };
      }
      if (sql.includes('UNION ALL')) {
        return { rows: Array.from({ length: 31 }, (_, i) => postRow(200 - i)) };
      }
      if (sql.includes('JOIN LATERAL')) {
        return { rows: Array.from({ length: 31 }, (_, i) => postRow(100 - i)) };
      }
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  const result = await adapter.getTimelinePostIds({ tab: 'following', viewerId: 1000, limit: 30, offset: 30000 });
  assert.equal(result.ids[0], 200);
  assert.equal(result.ids.length, 30);
  assert.equal(result.has_more, true);
  // 著者ごとの上限を倍にして集め直したり、走査へ切り替えたりしない。
  assert.ok(!queries.some((sql) => sql.includes('LIMIT 278\n')));
  assert.ok(!queries.some((sql) => sql.includes('user_id = ANY')));
});

test('返信だけの反応順取得は返信だけの部分索引を証明に使わない条件形にする', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql) {
      queries.push(sql);
      return { rows: [] };
    },
  };
  adapter._applyPostBodyArchive = async () => {};
  await adapter.getGroupPostIds('00000000-0000-4000-8000-000000000001', { limit: 30, order: 'recommended', subType: 'replies_only', offset: 10000 });
  await adapter.getProfilePostIds({ userId: 7, order: 'recommended', subType: 'replies_only', limit: 30 });
  await adapter.getGroupPostIds('00000000-0000-4000-8000-000000000001', { limit: 30, order: 'latest', subType: 'replies_only' });
  assert.ok(queries[0].includes('(reply_to + 0) IS NOT NULL'), queries[0]);
  assert.ok(queries[1].includes('(reply_to + 0) IS NOT NULL'), queries[1]);
  assert.ok(queries[2].includes('reply_to IS NOT NULL'), queries[2]);
  assert.ok(!queries[2].includes('(reply_to + 0)'), queries[2]);
});

test('鎖状スレッドは子の連なりをまとめて辿る', async () => {
  const adapter = new PostgresAdapter({});
  const children = new Map();
  for (let i = 1; i < 200; i += 1) children.set(i, [i + 1]);
  children.set(200, [201, 202]);
  let spineQueries = 0;
  let childQueries = 0;
  adapter.pool = {
    async query(sql, values) {
      if (sql.includes('WITH RECURSIVE spine')) {
        spineQueries += 1;
        const [startId, cap] = values;
        const rows = [{ id: startId }];
        let current = startId;
        while (rows.length <= cap && (children.get(current) || []).length === 1) {
          current = children.get(current)[0];
          rows.push({ id: current });
        }
        return { rows };
      }
      if (sql.includes('unnest')) {
        childQueries += 1;
        const [parentIds, perParentLimit] = values;
        const rows = [];
        for (const parentId of parentIds) {
          for (const id of (children.get(parentId) || []).slice(0, perParentLimit)) {
            rows.push({ reply_to: parentId, id });
          }
        }
        return { rows };
      }
      return { rows: [] };
    },
  };
  const result = await adapter.getThreadReplyPostIds(1, 50, 100);
  assert.deepEqual(result.ids, Array.from({ length: 50 }, (_, i) => 102 + i));
  assert.equal(result.has_more, true);
  assert.equal(spineQueries, 1);
  assert.ok(childQueries < 10, `childQueries=${childQueries}`);
  const tail = await adapter.getThreadReplyPostIds(1, 50, 195);
  assert.deepEqual(tail.ids, [197, 198, 199, 200, 201, 202]);
  assert.equal(tail.has_more, false);
});

function relatedRepliesAdapter({ replies, targetTags = ['tag1'] }) {
  const adapter = new PostgresAdapter({});
  const state = { batchQueries: 0, fullQueries: 0, directQueries: 0 };
  const bySum = [...replies].sort((a, b) =>
    b.impression_sum - a.impression_sum
    || new Date(b.created_at) - new Date(a.created_at)
    || b.id - a.id);
  const byScore = [...replies].sort((a, b) =>
    b.related_score - a.related_score
    || new Date(b.created_at) - new Date(a.created_at)
    || b.id - a.id);
  adapter.pool = {
    async query(sql, values) {
      if (sql.includes('SELECT tags, genres')) {
        return { rows: [{ tags: targetTags, genres: [] }] };
      }
      if (sql.includes('impression_sum')) {
        state.batchQueries += 1;
        const batchSize = values[1];
        const start = state.batchQueries === 1 ? 0 : state.nextBatchStart;
        const rows = bySum.slice(start, start + batchSize);
        state.nextBatchStart = start + rows.length;
        return { rows: rows.map((row) => ({ ...row })) };
      }
      if (sql.includes('scored')) {
        state.fullQueries += 1;
        const [, limit, offset] = values;
        return { rows: byScore.slice(offset, offset + limit) };
      }
      state.directQueries += 1;
      const [, limit, offset] = values;
      return { rows: bySum.slice(offset, offset + limit) };
    },
  };
  return { adapter, state, byScore };
}

test('関連順の返信は関与数の降順に辿り、残りが入り得なくなれば止める', async () => {
  const replies = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    impression_sum: 10000 - i * 10,
    related_score: (i % 100 === 0 ? 4 : 0) + (10000 - i * 10) / 3,
  }));
  const { adapter, state, byScore } = relatedRepliesAdapter({ replies });
  const result = await adapter.getReplyPostIds(42, 50, 0, { order: 'related' });
  assert.deepEqual(result.ids, byScore.slice(0, 50).map((row) => row.id));
  assert.equal(result.has_more, true);
  assert.equal(state.batchQueries, 1);
  assert.equal(state.fullQueries, 0);
});

test('関連順の返信は同点が多くても現在位置より新しい分で止める', async () => {
  const replies = Array.from({ length: 9000 }, (_, i) => ({
    id: i + 1,
    created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    impression_sum: 0,
    related_score: i % 2 === 0 ? 4 : 0,
  }));
  const { adapter, state, byScore } = relatedRepliesAdapter({ replies });
  const result = await adapter.getReplyPostIds(42, 50, 0, { order: 'related' });
  assert.deepEqual(result.ids, byScore.slice(0, 50).map((row) => row.id));
  assert.equal(result.has_more, true);
  assert.equal(state.batchQueries, 1);
  assert.equal(state.fullQueries, 0);
});

test('関連順の返信は共通タグとジャンルが無ければ関与数の降順で引く', async () => {
  const replies = Array.from({ length: 100 }, (_, i) => ({
    id: i + 1,
    created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    impression_sum: 1000 - i,
    related_score: (1000 - i) / 3,
  }));
  const { adapter, state } = relatedRepliesAdapter({ replies, targetTags: [] });
  const result = await adapter.getReplyPostIds(42, 50, 0, { order: 'related' });
  assert.deepEqual(result.ids, replies.slice(0, 50).map((row) => row.id));
  assert.equal(state.directQueries, 1);
  assert.equal(state.batchQueries, 0);
});

test('関連ポストはスレッド全体を列挙せずリポスト先から親を辿る', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql) {
      queries.push(sql);
      if (sql.includes('SELECT tags, genres')) {
        return { rows: [{ tags: ['tag1'], genres: [] }] };
      }
      if (sql.includes('pg_indexes')) return { rows: [] };
      return { rows: [{ id: 9 }] };
    },
  };
  const result = await adapter.getRelatedPostIds({ postId: 42, limit: 30, offset: 0 });
  assert.deepEqual(result.ids, [9]);
  const sql = queries.find((query) => query.includes('candidates AS MATERIALIZED'));
  assert.ok(sql, queries.join('\n'));
  assert.ok(!sql.includes('thread_ids'), sql);
  assert.ok(sql.includes('WITH RECURSIVE up(id)'), sql);
});

test('関連順の返信は深い取得でも少ない往復で辿る', async () => {
  const replies = Array.from({ length: 30000 }, (_, i) => ({
    id: i + 1,
    created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    impression_sum: 300000 - i * 10,
    related_score: (i % 100 === 0 ? 4 : 0) + (300000 - i * 10) / 3,
  }));
  const { adapter, state, byScore } = relatedRepliesAdapter({ replies });
  const result = await adapter.getReplyPostIds(42, 30, 10000, { order: 'related' });
  assert.deepEqual(result.ids, byScore.slice(10000, 10030).map((row) => row.id));
  assert.equal(result.has_more, true);
  assert.ok(state.batchQueries <= 3, `batchQueries=${state.batchQueries}`);
  assert.equal(state.fullQueries, 0);
});

test('メディア一覧は順序走査に固定して取得範囲で止める', async () => {
  const adapter = new PostgresAdapter({});
  const settings = [];
  const client = {
    async query(sql) {
      if (sql.startsWith('SET LOCAL')) { settings.push(sql); return { rows: [] }; }
      if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') return { rows: [] };
      return {
        rows: [{
          post_id: 11, created_at: '2026-01-01T00:00:00.000Z', position: 1,
          file_id: 'attachments/k11', file_type: 'image',
        }],
      };
    },
    release() {},
  };
  adapter.pool = { async connect() { return client; } };
  const result = await adapter.getMediaPosts(7, 30, 10000, null, { withNextCursor: true });
  assert.equal(result.media_items.length, 1);
  assert.equal(result.media_items[0].post_id, 11);
  assert.ok(settings.some((sql) => sql.includes('enable_bitmapscan = off')));
  assert.ok(settings.some((sql) => sql.includes('enable_seqscan = off')));
});

test('関連ポストのジャンルは包含判定で数える', async () => {
  const adapter = new PostgresAdapter({});
  const queries = [];
  adapter.pool = {
    async query(sql, values) {
      queries.push({ sql, values });
      if (sql.includes('SELECT tags, genres')) {
        return { rows: [{ tags: ['tag1'], genres: [{ id: 'daily', score: 1, minis: [] }] }] };
      }
      if (sql.includes('pg_indexes')) return { rows: [] };
      return { rows: [{ id: 9 }] };
    },
  };
  const result = await adapter.getRelatedPostIds({ postId: 42, limit: 30, offset: 0 });
  assert.deepEqual(result.ids, [9]);
  const { sql, values } = queries.find((query) => query.sql.includes('candidates AS MATERIALIZED'));
  assert.ok(sql.includes('genres @>'), sql);
  assert.ok(!sql.includes('jsonb_array_elements'), sql);
  assert.ok(values.includes('[{"id":"daily"}]'));
});

function relatedScanAdapter({ roots, ancestorIds = [], threadRepostIds = [], probeCount = 0 }) {
  const adapter = new PostgresAdapter({});
  const state = { batchQueries: 0, fullQueries: 0 };
  const bySum = [...roots].sort((a, b) =>
    b.impression_sum - a.impression_sum
    || new Date(b.created_at) - new Date(a.created_at)
    || b.id - a.id);
  adapter.pool = {
    async query(sql, values) {
      if (sql.includes('SELECT tags, genres')) {
        return { rows: [{ tags: ['tag1'], genres: [], reply_to: ancestorIds.length > 0 ? ancestorIds[0] : null }] };
      }
      if (sql.includes('pg_indexes')) return { rows: [{ '?column?': 1 }] };
      if (sql.includes('SELECT count(*) AS count FROM (')) return {rows:[{count:probeCount}]};
      if (sql.includes('candidates AS MATERIALIZED')) {
        state.fullQueries += 1;
        state.finalSql=sql;
        return { rows: [{ id: 9 }] };
      }
      if (sql.includes('SELECT id FROM ancestor_ids')) {
        return { rows: ancestorIds.map((id) => ({ id })) };
      }
      if (sql.includes('up(root_id, id)')) {
        return { rows: threadRepostIds.map((id) => ({ root_id: id })) };
      }
      if (sql.includes('is_candidate')) {
        state.batchQueries += 1;
        const start = state.nextBatchStart || 0;
        const batchSize = values.find((value) => Number.isInteger(value) && value >= 256);
        const rows = bySum.slice(start, start + batchSize);
        state.nextBatchStart = start + rows.length;
        return { rows: rows.map((row) => ({ ...row })) };
      }
      return { rows: [] };
    },
  };
  return { adapter, state };
}

test('関連ポストは関与数の降順に辿り、残りが入り得なくなれば止める', async () => {
  const roots = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    repost_to: null,
    impression_sum: 30000 - i * 30,
    is_candidate: true,
    related_score: 4 + (30000 - i * 30) / 3,
  }));
  const { adapter, state } = relatedScanAdapter({ roots });
  const result = await adapter.getRelatedPostIds({ postId: 5000, limit: 30, offset: 0 });
  assert.deepEqual(result.ids, roots.slice(0, 30).map((row) => row.id));
  assert.equal(result.has_more, true);
  assert.equal(state.batchQueries, 1);
  assert.equal(state.fullQueries, 0);
});

test('関連ポストの順序走査でも対象・祖先・スレッドへのリポストを除く', async () => {
  const roots = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    repost_to: i === 0 ? 999 : null,
    impression_sum: 30000 - i * 30,
    is_candidate: true,
    related_score: 4 + (30000 - i * 30) / 3,
  }));
  roots[1].id = 42;
  roots[2].id = 700;
  const { adapter, state } = relatedScanAdapter({
    roots,
    ancestorIds: [700],
    threadRepostIds: [999],
  });
  const result = await adapter.getRelatedPostIds({ postId: 42, limit: 30, offset: 0 });
  assert.deepEqual(result.ids, roots.slice(3, 33).map((row) => row.id));
  assert.equal(result.has_more, true);
  assert.equal(state.fullQueries, 0);
});

test('関連ポストは候補が薄ければ候補を絞る取得へ戻る', async () => {
  const roots = Array.from({ length: 1000 }, (_, i) => ({
    id: i + 1,
    created_at: new Date(Date.UTC(2026, 0, 1) + i * 60000).toISOString(),
    repost_to: null,
    impression_sum: 30000 - i * 30,
    is_candidate: false,
    related_score: (30000 - i * 30) / 3,
  }));
  const { adapter, state } = relatedScanAdapter({ roots });
  const result = await adapter.getRelatedPostIds({ postId: 5000, limit: 30, offset: 0 });
  assert.deepEqual(result.ids, [9]);
  assert.equal(state.batchQueries, 1);
  assert.equal(state.fullQueries, 1);
});

test('関連ポストは索引による候補上界が多い場合、メトリクス一括結合へ切り替える', async () => {
  const {adapter,state}=relatedScanAdapter({roots:[],probeCount:8193});
  assert.deepEqual((await adapter.getRelatedPostIds({postId:5000,limit:30})).ids,[9]);
  assert.equal(state.fullQueries,1);
  assert.ok(state.finalSql.includes('FROM post_impression_metrics OFFSET 0'));
  assert.ok(!state.finalSql.includes('JOIN LATERAL'));
});

test('疎な関連ポストはタグ・ジャンルの絞り込みをルート投稿全体の索引走査から分離する', async () => {
  const { adapter, state } = relatedScanAdapter({ roots: [], probeCount: 2025 });
  assert.deepEqual((await adapter.getRelatedPostIds({ postId: 5000, limit: 30 })).ids, [9]);
  assert.equal(state.fullQueries, 1);
  const sql = state.finalSql;
  assert.match(sql, /FROM \(SELECT p\.\* FROM posts p WHERE/);
  assert.match(sql, /OFFSET 0\) p JOIN LATERAL/);
  assert.equal((sql.match(/p\.tags \?\| \$2::text\[\]/g) || []).length, 1);
  assert.equal((sql.match(/p\.genres @> ANY\(\$5::jsonb\[\]\)/g) || []).length, 1);
  assert.ok(sql.includes('WHERE p.reply_to IS NULL'));
  assert.ok(sql.includes('p.id NOT IN (SELECT id FROM ancestor_ids)'));
  assert.ok(sql.includes('WITH RECURSIVE up(id)'));
  assert.ok(sql.includes('ORDER BY c.related_score DESC, c.created_at DESC, c.id DESC'));
});
