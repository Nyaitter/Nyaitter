'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { test } = require('node:test');
const { Pool } = require('pg');
const PostgresAdapter = require('./PostgresAdapter');

// Real SQL fixture, without requiring a full product database. Only fields
// read by the actual getRelatedPostIds implementation are set up here.
async function verifyRelatedPrefix(pool) {
    await pool.query(`CREATE TABLE users (
        id int PRIMARY KEY, block jsonb DEFAULT '[]', settings jsonb DEFAULT '{}', shadow bool DEFAULT false
    );
    CREATE TABLE follows(follower_id int, following_id int, PRIMARY KEY(follower_id,following_id));
    CREATE TABLE user_mutes(user_id int, muted_user_id int, PRIMARY KEY(user_id,muted_user_id));
    CREATE TABLE posts (
        id int PRIMARY KEY, user_id int NOT NULL, created_at timestamptz,
        reply_to int, repost_to int, tags jsonb, genres jsonb DEFAULT '[]',
        like_count int, star_count int, group_id text, lock bool DEFAULT false, scheduled_at timestamptz
    );
    CREATE INDEX post_tags ON posts USING gin(tags);
    CREATE INDEX post_genres ON posts USING gin(genres);
    INSERT INTO users (id) SELECT i FROM generate_series(1,100) i;
    UPDATE users SET block='["99"]' WHERE id=13;
    UPDATE users SET settings='{"lock":true}' WHERE id=14;
    UPDATE users SET shadow=true WHERE id=15;
    INSERT INTO posts (id,user_id,created_at,reply_to,repost_to,tags,like_count,star_count) VALUES
      (1, 2, '2026-12-31', 2, NULL, '["seed"]', 0, 0),
      (2, 2, '2026-12-31', NULL, NULL, '["seed"]', 4, 3),
      (3, 2, '2026-12-31', 1, NULL, '["seed"]', 4, 3),
      (4, 2, '2026-12-31', 3, NULL, '["seed"]', 4, 3),
      (5, 2, '2026-12-31', 6, NULL, '["other"]', 0, 0),
      (6, 2, '2026-12-31', 5, NULL, '["other"]', 0, 0),
      (7, 2, '2026-12-31', NULL, NULL, '["deep"]', 0, 0),
      (510, 2, '2026-12-31T00:00:00.0009Z', NULL, NULL, '["seed"]', 1, 0),
      (511, 2, '2026-12-31T00:00:00.0001Z', NULL, 5, '["seed"]', 1, 0),
      (512, 2, '2026-12-31T00:00:00.0003Z', NULL, 8000, '["seed"]', 1, 0),
      (513, 2, '2026-12-31T00:00:00.0004Z', NULL, NULL, '["seed"]', 1, 0),
      (514, 2, '2026-12-31T00:00:00.0002Z', NULL, NULL, '["seed"]', 1, 0),
      (515, 2, '2026-12-31', NULL, 1, '["seed"]', 4, 3),
      (516, 2, '2026-12-31', NULL, 2, '["seed"]', 4, 3);
    -- More than the bounded prefix of high-scoring descendants: the
    -- lower-scoring valid posts must still be found by the exact fallback.
    INSERT INTO posts (id,user_id,created_at,reply_to,repost_to,tags,like_count,star_count)
      SELECT i, 2, '2026-12-31', NULL, 4, '["seed"]', 4, 3 FROM generate_series(100,499) i;
    INSERT INTO posts (id,user_id,created_at,reply_to,repost_to,tags,like_count,star_count)
      SELECT i, 2, '2026-12-31', NULL, NULL, '["deep"]', 0, 0 FROM generate_series(1000,1699) i;
    INSERT INTO posts (id,user_id,created_at,tags,like_count,star_count)
      SELECT i, i-590, '2026-12-31', '["seed"]', 4, 3 FROM generate_series(601,606) i;
    UPDATE posts SET scheduled_at='2027-01-01' WHERE id=606;
    ANALYZE posts; ANALYZE users;`);

    const db = new PostgresAdapter({});
    const statements = [];
    db.pool = { async query(sql, values) {
        if (sql.includes('candidates AS MATERIALIZED')) statements.push({ sql, values });
        return pool.query(sql, values);
    }};
    db._getViewerBlockIds = async () => [11];
    db._getViewerMuteIds = async () => [12];

    const query = (options = {}) => db.getRelatedPostIds({ postId: 1, viewerId: 99, limit: 2, keyset: true, ...options });
    const expected = [514, 513, 512, 511, 510];
    const pages = [];
    let cursor = null;
    for (let i = 0; i < 3; i++) {
        const page = await query({ cursor });
        pages.push(...page.ids);
        assert.equal(page.has_more, i < 2);
        cursor = page.next_cursor;
    }
    assert.deepEqual(pages, expected);
    assert.equal(cursor, null);
    assert.deepEqual((await query({ keyset: false, offset: 3, limit: 2 })).ids, [511, 510]);
    assert.deepEqual((await query({ keyset: false, offset: 5 })).ids, []);
    // Guest visibility remains the established adapter behavior (final
    // route ACL checks are unchanged). This also tests a newly full head.
    assert.deepEqual((await query({ viewerId: null, limit: 3 })).ids, [606, 605, 604]);
    const headQuery = statements.at(-1);
    const { rows: explanations } = await pool.query(
        'EXPLAIN (ANALYZE, FORMAT JSON) ' + headQuery.sql, headQuery.values,
    );
    const plan = explanations[0]['QUERY PLAN'][0].Plan;
    const nodes = node => [node, ...(node.Plans || []).flatMap(nodes)];
    const recursions = nodes(plan).filter(node => node['Node Type'] === 'Recursive Union');
    // 400 descendants are in the same candidate set, but the valid top
    // three + sentinel have already completed. The tail's ancestry check
    // must never run. One recursive loop also computes the target ancestors.
    assert.ok(recursions.reduce((sum, node) => sum + node['Actual Loops'], 0) <= 65, JSON.stringify(recursions));
    // A deep offset uses the original unbounded order/filter query, not a
    // potentially huge materialized prefix. Millisecond ordering is exact.
    assert.deepEqual((await query({ postId: 7, keyset: false, offset: 550, limit: 3 })).ids, [1149, 1148, 1147]);
    assert.doesNotMatch(statements.at(-1).sql, /candidate_head AS MATERIALIZED/);

    // A cycle cannot create an infinite recursive chain. Existing UNION
    // semantics are maintained for both target ancestor and quote ancestor.
    const cycle = await query({ postId: 5, viewerId: null, limit: 10 });
    assert.deepEqual(cycle.ids, []);
    return statements;
}

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
test('関連ポストの順位接頭辞・引用先の親・可視性・カーソルが完全一致', { skip: !port }, async (t) => {
    const schema = `related_prefix_${randomUUID().replaceAll('-', '')}`;
    const pool = new Pool({ host: '127.0.0.1', port, user: 'test', database: 'postgres', options: `-c search_path=${schema}` });
    t.after(async () => {
        try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
        finally { await pool.end(); }
    });
    await pool.query(`CREATE SCHEMA ${schema}`);
    await verifyRelatedPrefix(pool);
});

module.exports = { verifyRelatedPrefix };
