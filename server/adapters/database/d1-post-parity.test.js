'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const D1Adapter = require('./d1/D1Adapter');
const { searchProfileReactionPosts } = require('../../services/OrderedPostSearch');

// D1 プロキシの投稿作成・予約投稿・返信制限・ユーザー検索が
// Postgres 実装と同じ形を返すことを、実物の Worker を SQLite スタブで実行して固定する。
function d1Binding(sqlite) {
  return {
    prepare(sql) {
      let args = [];
      return {
        bind(...values) { args = values; return this; },
        async run() {
          const info = sqlite.prepare(sql).run(...args);
          return { meta: { changes: info.changes, last_row_id: Number(info.lastInsertRowid) } };
        },
        async all() { return { results: sqlite.prepare(sql).all(...args) }; },
        async first() { return sqlite.prepare(sql).get(...args) || null; },
      };
    },
    async batch(statements) {
      const results = [];
      for (const statement of statements) results.push(await statement.run());
      return results;
    },
  };
}

async function setup() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec(`
    CREATE TABLE users (
      id INTEGER PRIMARY KEY, scid TEXT, name TEXT, handle TEXT, handle_id TEXT, nyaitter_address TEXT,
      auth_provider TEXT DEFAULT 'local', provider_domain TEXT, external_id TEXT, external_profile TEXT,
      uuid TEXT, settings TEXT DEFAULT '{}', bio TEXT DEFAULT '', header_image TEXT, icon_data TEXT,
      verify INTEGER DEFAULT 0, admin INTEGER DEFAULT 0, admin_request_excluded INTEGER DEFAULT 0,
      freeze TEXT, shadow INTEGER DEFAULT 0, block TEXT DEFAULT '[]', account_operation TEXT,
      age_estimate INTEGER, age_source TEXT, age_estimated_at TEXT, age_samples INTEGER DEFAULT 0,
      created_at TEXT
    );
    CREATE TABLE posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL, content TEXT, attachments TEXT,
      mask INTEGER DEFAULT 0, mask_reason TEXT, lock INTEGER DEFAULT 0, announcement INTEGER DEFAULT 0,
      reply_to INTEGER, repost_to INTEGER, tags TEXT, tags_generated_at TEXT, group_id TEXT,
      group_announcement INTEGER DEFAULT 0, created_at TEXT, scheduled_at TEXT, language TEXT,
      genres TEXT, extraction_version INTEGER DEFAULT 0, age_rating INTEGER DEFAULT 0,
      scheduled_origin TEXT
    );
    CREATE TABLE user_keyword_affinities (user_id INTEGER, keyword TEXT, score REAL, updated_at TEXT, PRIMARY KEY (user_id, keyword));
    CREATE TABLE user_genre_affinities (user_id INTEGER, genre TEXT, score REAL, updated_at TEXT, PRIMARY KEY (user_id, genre));
  `);
  sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0050_add_post_reply_control.sql'), 'utf8'));
  sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0075_post_options.sql'), 'utf8'));

  sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0061_account_badges.sql'), 'utf8'));
  const workerUrl = pathToFileURL(path.join(__dirname, '../../../workers/d1-proxy/src/index.js')).href;
  const worker = (await import(workerUrl)).default;
  const env = { DB: d1Binding(sqlite), AUTH_TOKEN: 'test-token' };
  async function call(method, requestPath, body) {
    const response = await worker.fetch(new Request(`https://d1-proxy.test${requestPath}`, {
      method,
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    }), env, {});
    return { status: response.status, body: await response.json() };
  }
  return { sqlite, call };
}

test('D1 の反応一覧は検索窓で取得済みの投稿を再取得せず順序と可視性を保つ', async (t) => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE likes (post_id INTEGER, user_id INTEGER, created_at TEXT);
    INSERT INTO posts (id, user_id, content, created_at, lock) VALUES
      (1, 2, 'first', '2026-01-01', 0), (2, 2, 'locked', '2026-01-02', 1),
      (3, 2, 'last', '2026-01-03', 0);
    INSERT INTO likes VALUES (1, 7, '2026-02-01'), (2, 7, '2026-02-02'), (3, 7, '2026-02-03');
  `);
  const adapter = new D1Adapter({ workerUrl: 'https://d1-proxy.test' });
  adapter.getPostAuthorsByIds = async () => [{ id: 2, settings: {}, block: [] }];
  const read = t.mock.method(adapter, '_read', async (pathname, { body } = {}) => {
    const response = await call('POST', pathname, body);
    assert.equal(response.status, 200);
    return response.body;
  });
  const params = { viewerId: null, ownerId: 7, section: 'likes', query: '', limit: 1, offset: 0 };
  const first = await searchProfileReactionPosts(adapter, params);
  const second = await searchProfileReactionPosts(adapter, { ...params, cursor: first.next_cursor });
  assert.deepEqual(first.ids, [3]);
  assert.deepEqual(second.ids, [1]);
  assert.equal(second.has_more, false);
  assert.deepEqual(read.mock.calls.map((entry) => entry.arguments[0]), Array(2).fill('/posts/search/profile-reactions/window'));

  // 投稿本体を同梱しない Worker でも同じページを返す。
  const getWindow = adapter.orderedSearchWindow.bind(adapter);
  adapter.orderedSearchWindow = (options) => getWindow({ ...options, includePosts: false });
  read.mock.resetCalls();
  const legacy = await searchProfileReactionPosts(adapter, params);
  assert.deepEqual(legacy.ids, first.ids);
  assert.deepEqual(legacy.posts, first.posts);
  assert.equal(legacy.has_more, first.has_more);
  assert.deepEqual(read.mock.calls.map((entry) => entry.arguments[0]), ['/posts/search/profile-reactions/window', '/posts/batch']);
  adapter.orderedSearchWindow = getWindow;
  assert.deepEqual((await searchProfileReactionPosts(adapter, { ...params, cursor: legacy.next_cursor })).ids, second.ids);
});

test('ID なしの投稿作成が成功し、返信制限の既定値が返る', async () => {
  const { call } = await setup();
  const created = await call('POST', '/posts', { userId: 1, content: 'hello' });
  assert.equal(created.status, 200);
  assert.ok(Number.isSafeInteger(created.body.id) && created.body.id > 0);
  assert.equal(created.body.content, 'hello');
  assert.equal(created.body.replyControl, 'everyone');
  assert.equal(created.body.reply_control, 'everyone');
  assert.equal(created.body.scheduledAt, null);
  assert.equal(created.body.scheduled_at, null);

  const explicit = await call('POST', '/posts', { id: 500, userId: 1, content: 'with id' });
  assert.equal(explicit.status, 200);
  assert.equal(explicit.body.id, 500);
});

test('予約投稿の応答と取得に scheduledAt が入る', async () => {
  const { call } = await setup();
  const scheduledAt = '2030-01-01T00:00:00.000Z';
  const created = await call('POST', '/posts', { userId: 1, content: 'future', scheduledAt });
  assert.equal(created.status, 200);
  assert.equal(created.body.scheduledAt, scheduledAt);
  assert.equal(created.body.scheduled_at, scheduledAt);

  const fetched = await call('GET', `/posts/${created.body.id}`);
  assert.equal(fetched.status, 200);
  assert.equal(fetched.body.scheduledAt, scheduledAt);
  assert.equal(fetched.body.scheduled_at, scheduledAt);
});

test('reply_control が作成・取得・更新を往復し、返信へ伝播する値が取得できる', async () => {
  const { call } = await setup();
  const root = await call('POST', '/posts', { userId: 1, content: 'root', replyControl: 'following' });
  assert.equal(root.status, 200);
  assert.equal(root.body.replyControl, 'following');
  assert.equal(root.body.reply_control, 'following');

  // 伝播はサーバー側がルート投稿の replyControl を読んで返信の作成に渡す形で行われる。
  const fetchedRoot = await call('GET', `/posts/${root.body.id}`);
  assert.equal(fetchedRoot.body.replyControl, 'following');
  const reply = await call('POST', '/posts', {
    userId: 2,
    content: 'reply',
    replyTo: root.body.id,
    replyControl: fetchedRoot.body.replyControl,
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.replyControl, 'following');

  const updated = await call('POST', `/posts/${root.body.id}`, { replyControl: 'mentioned' });
  assert.equal(updated.status, 200);
  assert.equal(updated.body.replyControl, 'mentioned');
  const fetchedUpdated = await call('GET', `/posts/${root.body.id}`);
  assert.equal(fetchedUpdated.body.replyControl, 'mentioned');
  assert.equal(fetchedUpdated.body.reply_control, 'mentioned');
});

test('/users/search で追加列の値が通常・カーソル両経路で流れる', async () => {
  const { sqlite, call } = await setup();
  const insertUser = sqlite.prepare(`INSERT INTO users
    (id, name, handle, handle_id, account_operation, external_profile, uuid, freeze, age_estimate, age_source, age_estimated_at, age_samples, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  insertUser.run(1, 'Alice', 'alice', 'alice_h', 'op-1', '{"site":"one"}', 'uuid-1', '2030-01-01', 25, 'automod', '2026-01-01T00:00:00.000Z', 3, '2026-01-01T00:00:00.000Z');
  insertUser.run(2, 'Alicia', 'alicia', 'alicia_h', 'op-2', '{"site":"two"}', 'uuid-2', null, 31, 'manual', '2026-02-01T00:00:00.000Z', 5, '2026-01-02T00:00:00.000Z');

  const firstPage = await call('GET', '/users/search?q=ali&limit=1&withNextCursor=true');
  assert.equal(firstPage.status, 200);
  assert.equal(firstPage.body.users.length, 1);
  const first = firstPage.body.users[0];
  assert.equal(first.account_operation, 'op-1');
  assert.deepEqual(first.external_profile, { site: 'one' });
  assert.equal(first.uuid, 'uuid-1');
  assert.equal(first.freeze, '2030-01-01');
  assert.equal(first.age_estimate, 25);
  assert.equal(first.age_source, 'automod');
  assert.equal(first.age_estimated_at, '2026-01-01T00:00:00.000Z');
  assert.equal(first.age_samples, 3);
  assert.ok(firstPage.body.next_cursor);

  const secondPage = await call('GET', `/users/search?q=ali&limit=1&withNextCursor=true&cursor=${encodeURIComponent(firstPage.body.next_cursor)}`);
  assert.equal(secondPage.status, 200);
  assert.equal(secondPage.body.users.length, 1);
  const second = secondPage.body.users[0];
  assert.equal(second.id, 2);
  assert.equal(second.account_operation, 'op-2');
  assert.deepEqual(second.external_profile, { site: 'two' });
  assert.equal(second.uuid, 'uuid-2');
  assert.equal(second.age_estimate, 31);
  assert.equal(second.age_source, 'manual');
  assert.equal(second.age_estimated_at, '2026-02-01T00:00:00.000Z');
  assert.equal(second.age_samples, 5);
});

test('D1 の初ポストは予約公開時に一度だけ付与され、削除後も検索結果のユーザー行に残る', async () => {
  const { sqlite, call } = await setup();
  sqlite.exec(`INSERT INTO users(id,name,handle) VALUES (1,'Alice','alice');
    INSERT INTO posts(user_id,lock) VALUES (1,1);
    INSERT INTO posts(user_id,scheduled_at) VALUES (1,'2030-01-01');`);
  const search = async () => (await call('GET', '/users/search?q=ali&limit=1&withNextCursor=true')).body.users[0];
  assert.deepEqual((await search()).reward_badges, []);
  sqlite.exec(`UPDATE posts SET scheduled_at = NULL WHERE scheduled_at IS NOT NULL;
    INSERT INTO posts(user_id) VALUES (1); DELETE FROM posts;`);
  assert.deepEqual((await search()).reward_badges, ['reward:first_post']);
});

test('D1 の投稿者略歴でも登録時刻が欠けず、継続バッジを表示できる', async () => {
  const { sqlite, call } = await setup();
  const createdAt = '2020-01-31 15:30:22';
  sqlite.prepare('INSERT INTO users(id,name,handle,created_at,settings) VALUES (?,?,?,?,?)')
    .run(1, 'Alice', 'alice', createdAt, JSON.stringify({ display_badges: ['reward:months_with_nyaitter'] }));
  const result = await call('POST', '/users/batch', { ids: [1], projection: 'post_author' });
  assert.equal(result.status, 200);
  assert.equal(result.body[0].created_at, createdAt);
  const { serializeUserBrief } = require('../../utils/serialize');
  assert.ok(serializeUserBrief(result.body[0]).badges[0].months >= 1);
});

test('検索窓はSQLite日時とISO日時を同じ時系列にまとめ、本人の反応を先に絞る', async t => {
  const {sqlite, call} = await setup();
  t.after(() => sqlite.close());
  sqlite.exec(`CREATE TABLE likes(user_id INTEGER,post_id INTEGER);
    CREATE TABLE stars(user_id INTEGER,post_id INTEGER);
    INSERT INTO posts(id,user_id,created_at,content,tags) VALUES
      (50,2,'2030-01-01 18:00:00','orange','[]'), (2,2,'2030-01-01T08:00:00Z','orange','[]'),
      (7,2,'2030-01-01T18:00:00Z','orangg','[]'), (9,2,'2030-01-01T18:00:00Z','orange','[]');
    INSERT INTO likes VALUES(1,2),(1,7),(1,9),(1,50);
    INSERT INTO stars VALUES(1,2),(1,7),(1,50),(3,9);`);
  sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0069_post_search_time.sql'), 'utf8'));
  const {orderedSearchSql} = require('../../utils/orderedSearchWindow');
  const plan = orderedSearchSql({limit:2,liked:true,viewerId:1}, 'sqlite');
  const details = sqlite.prepare('EXPLAIN QUERY PLAN ' + plan.sql).all(...plan.values).map(row=>row.detail).join(' ');
  assert.match(details, /idx_posts_search_utc/);
  assert.doesNotMatch(details, /TEMP B-TREE/);
  const w = opts => call('POST','/posts/search/window',{
    limit:2,viewerId:1,liked:true,bookmarked:true,oldest:true,query:'orange',phase:'all',...opts
  });
  const a = await w({});
  assert.equal(a.status,200,JSON.stringify(a.body));
  assert.deepEqual(a.body.points.map(p=>[p.id,p.match]), [[2,true],[7,true]]); assert.ok(a.body.more);
  assert.deepEqual((await w({after:a.body.points[1]})).body.points.map(p=>p.id),[50]);
  assert.deepEqual((await w({phase:'direct',oldest:false})).body.points.map(p=>[p.id,p.match]),[[50,true],[7,false]]);
  assert.deepEqual((await w({phase:'related',oldest:false})).body.points.map(p=>[p.id,p.match]),[[50,false],[7,true]]);
  assert.equal((await w({viewerId:null})).status,400);
});

test('D1 profile reaction search has a distinct worker contract, owner scope, and advancing reaction cursor', async () => {
  const { sqlite, call } = await setup();
  sqlite.exec(`
    CREATE TABLE likes(user_id INTEGER,post_id INTEGER,created_at TEXT,PRIMARY KEY(user_id,post_id));
    CREATE TABLE stars(user_id INTEGER,post_id INTEGER,created_at TEXT,PRIMARY KEY(user_id,post_id));
    INSERT INTO posts(id,user_id,created_at,content,tags,group_id) VALUES
      (1,2,'2026-01-07','猫 MOON','[]',NULL), (2,2,'2026-01-06','猫 moon','[]','group'),
      (3,2,'2026-01-05','猫 moon','[]',NULL), (4,2,'2026-01-04','unmatched','[]',NULL),
      (5,2,'2026-01-03','猫 moon','[]',NULL);
    INSERT INTO likes VALUES(9,1,NULL),(9,2,'2026-02-04T00:00:00Z'),(9,3,'2026-02-04 00:00:00'),
      (9,4,'2026-02-05'),(1,5,'2026-02-06');
    INSERT INTO stars VALUES(9,5,'2026-02-04');
  `);
  const opts = { limit:2, viewerId:1, query:'猫 moon', phase:'direct', profileReaction:{ ownerId:9, section:'likes', order_version:'dated-desc-post-asc-v2' } };
  const search = options => call('POST','/posts/search/profile-reactions/window', options);
  const one = await search(opts);
  assert.equal(one.body.reaction_order,'dated-desc-post-asc-v2');
  assert.equal(one.status,200,JSON.stringify(one.body));
  assert.deepEqual(one.body.points.map(x=>[x.id,x.match]),[[4,false],[2,true]]);
  assert.equal(one.body.more,true);
  const two = await search({ ...opts, after:one.body.points[1], limit:1 });
  assert.deepEqual(two.body.points.map(x=>[x.id,x.match]),[[3,true]]);
  assert.equal(two.body.more,true);
  const three = await search({ ...opts, after:two.body.points[0], limit:1 });
  assert.deepEqual(three.body,{points:[{id:1,at:null,match:true}],more:false,reaction_order:'dated-desc-post-asc-v2'});
  const four = await search({ ...opts, after:three.body.points[0] });
  assert.deepEqual(four.body,{points:[],more:false,reaction_order:'dated-desc-post-asc-v2'});
  const stars = await search({ ...opts, profileReaction:{ownerId:9,section:'stars',order_version:'dated-desc-post-asc-v2'} });
  assert.deepEqual(stars.body.points.map(x=>x.id),[5]);
  const plain = await search({ ...opts, query:'', limit:20 });
  assert.deepEqual(plain.body.points.map(x=>[x.id,x.match]),[[4,true],[2,true],[3,true],[1,true]]);
  assert.deepEqual((await call('GET','/users/9/likes/ids')).body,[4,2,3,1]);
  assert.deepEqual((await call('GET','/users/9/stars/ids')).body,[5]);
  // An already deployed Server sends no order version. Its existing worker cursor
  // protocol remains byte-for-byte shaped the same during a Worker-first upgrade.
  const legacy = { ...opts, profileReaction:{ ownerId:9, section:'likes' } };
  const legacyFirst = await search(legacy);
  assert.deepEqual(legacyFirst.body.points.map(p=>[p.id,p.match]),[[4,false],[3,true]]);
  assert.ok(!Object.hasOwn(legacyFirst.body,'reaction_order'));
  const legacySecond = await search({...legacy, after:legacyFirst.body.points[1],limit:1});
  assert.deepEqual(legacySecond.body.points.map(p=>p.id),[2]);
  const legacyLast = await search({...legacy,after:legacySecond.body.points[0],limit:1});
  assert.deepEqual(legacyLast.body,{points:[{id:1,at:null,match:true}],more:false});
  assert.equal((await search({...opts,profileReaction:{...opts.profileReaction,order_version:'unsupported'}})).status,400);
  assert.equal((await search({ ...opts, profileReaction:undefined })).status,400);
  assert.equal((await call('POST','/posts/search/window', opts)).status,400);
});

test('D1 は公開範囲・記事・代替テキストを保存し、リポストに公開範囲を引き継ぐ', async (t) => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec('CREATE TABLE reposts (user_id INTEGER, post_id INTEGER, created_at TEXT, PRIMARY KEY (user_id, post_id))');
  const content = '猫'.repeat(20_000);
  const attachments = [{ id: 'photo', key: 'attachments/1/photo.png', type: 'image', alt: '猫の写真' }];
  const created = await call('POST', '/posts', { userId: 1, content, attachments, visibility: 'followers', isArticle: true, articleTitle: '猫' });
  assert.equal(created.status, 200);
  const { id } = created.body;
  const read = await call('GET', `/posts/${id}`);
  assert.equal(read.body.content, content);
  assert.equal(read.body.visibility, 'followers');
  assert.equal(read.body.isArticle, true);
  assert.equal(read.body.articleTitle, '猫');
  assert.deepEqual(read.body.attachments, attachments);
  const repost = await call('POST', `/posts/${id}/repost`, { userId: 2 });
  assert.equal(repost.status, 200);
  assert.deepEqual(repost.body.visibilityTargets, [id]);
});

test('D1 検索窓は返信先・言語・画像・除外語を組み合わせられる', async t => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec(`INSERT INTO posts (id, user_id, reply_to, language, content, attachments, created_at) VALUES
    (1, 7, NULL, 'ja', 'parent', '[]', '2026-01-01'),
    (2, 8, 1, 'ja', 'exact phrase', '[{"type":"image"}]', '2026-01-02'),
    (3, 8, 1, 'ja', 'exact phrase exclude', '[{"type":"image"}]', '2026-01-03'),
    (4, 8, 1, 'en', 'exact phrase', '[{"type":"image"}]', '2026-01-04')`);
  const { resolvePostSearchQuery } = require('../../utils/postSearchQuery');
  const query = 'to:7 lang:ja has:image "exact phrase" -exclude';
  const filters = await resolvePostSearchQuery({ getUserById: async id => ({ id }) }, query);
  const result = await call('POST', '/posts/search/window', { limit: 10, query, filters });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.deepEqual(result.body.points.filter(point => point.match).map(point => point.id), [2]);
  const params = new URLSearchParams({ searchFilters: JSON.stringify(filters), limit: 1 });
  assert.deepEqual((await call('GET', `/posts/search/ids?${params}`)).body.ids, [2]);

  sqlite.exec(`CREATE TABLE group_memberships (group_id TEXT, user_id INTEGER, status TEXT);
    CREATE TABLE user_mutes (user_id INTEGER, muted_user_id INTEGER);
    INSERT INTO group_memberships VALUES ('visible', 9, 'active');
    INSERT INTO posts (id, user_id, reply_to, language, content, attachments, created_at, group_id) VALUES
      (5, 8, 1, 'ja', 'exact phrase', '[{"type":"image"}]', '2026-01-05', 'visible'),
      (6, 8, 1, 'ja', 'exact phrase', '[{"type":"image"}]', '2026-01-06', 'visible'),
      (7, 8, 1, 'ja', 'exact phrase', '[{"type":"image"}]', '2026-01-07', 'hidden');`);
  params.set('userId', 9);
  const first = await call('GET', `/group-posts/search?${params}`);
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.ids, [6]);
  assert.equal(first.body.has_more, true);
  params.set('cursor', first.body.next_cursor);
  const second = await call('GET', `/group-posts/search?${params}`);
  assert.deepEqual(second.body.ids, [5]);
  assert.equal(second.body.has_more, false);
});

test('D1 analytics and sitemap use account metrics and public entries', async t => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE follows (follower_id INTEGER, following_id INTEGER, PRIMARY KEY (follower_id, following_id));
    ALTER TABLE posts ADD COLUMN impression_raw_count INTEGER DEFAULT 0;
    ALTER TABLE posts ADD COLUMN like_count INTEGER DEFAULT 0;
    ALTER TABLE posts ADD COLUMN star_count INTEGER DEFAULT 0;
    ALTER TABLE posts ADD COLUMN repost_count INTEGER DEFAULT 0;
    ALTER TABLE posts ADD COLUMN reply_count INTEGER DEFAULT 0;
  `);
  sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0077_follower_history.sql'), 'utf8'));
  sqlite.exec(`
    INSERT INTO users (id, settings) VALUES (1, '{}'), (2, '{"lock":true}');
    INSERT INTO posts (id, user_id, created_at, post_options, impression_raw_count) VALUES
      (1, 1, '2026-01-01', '{}', 3), (2, 1, '2026-01-01', '{"visibility":"followers"}', 5),
      (3, 2, '2026-01-01', '{}', 7);
    INSERT INTO follows VALUES (2, 1);
  `);
  const posts = await call('GET', '/users/1/analytics-posts?since=2026-01-01&until=2026-01-02&afterId=0&limit=10');
  assert.equal(posts.status, 200);
  assert.deepEqual(posts.body.map(row => [row.id, row.impression_raw_count]), [[1, 3], [2, 5]]);
  const followers = await call('GET', '/users/1/analytics-followers?since=2026-01-01');
  assert.equal(followers.status, 200);
  assert.equal(followers.body.total, 1);
  assert.equal(followers.body.changes[0].delta, 1);
  sqlite.exec('DELETE FROM follows');
  assert.equal((await call('GET', '/users/1/analytics-followers?since=2026-01-01')).body.changes[0].delta, 0);
  const sitemap = await call('GET', '/sitemap-entries?limit=10');
  assert.equal(sitemap.status, 200);
  assert.deepEqual(sitemap.body.posts.map(({ id }) => id), [1]);
  assert.deepEqual(sitemap.body.users.map(({ id }) => id), [1]);
});

test('D1 repost counts use published post rows and legacy trigger does not double count', async t => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec(`
    CREATE TABLE likes (post_id INTEGER, user_id INTEGER, PRIMARY KEY(post_id,user_id));
    CREATE TABLE stars (post_id INTEGER, user_id INTEGER, PRIMARY KEY(post_id,user_id));
    CREATE TABLE reposts (user_id INTEGER, post_id INTEGER, created_at TEXT, PRIMARY KEY(user_id,post_id));
    CREATE TABLE pinned_posts (user_id INTEGER, post_id INTEGER);
    CREATE TABLE post_feedback (user_id INTEGER, post_id INTEGER);
    CREATE TABLE post_age_estimates (post_id INTEGER, user_id INTEGER);
    ALTER TABLE posts ADD COLUMN impression_view_count INTEGER DEFAULT 0;
    ALTER TABLE posts ADD COLUMN impression_reaction_count INTEGER DEFAULT 0;
    ALTER TABLE posts ADD COLUMN impression_detail_count INTEGER DEFAULT 0;
    ALTER TABLE posts ADD COLUMN impression_raw_count INTEGER DEFAULT 0;
  `);
  sqlite.exec(fs.readFileSync(path.join(__dirname, '../../../workers/d1-proxy/migrations/0008_add_post_counters.sql'), 'utf8'));
  async function create(body) {
    const result = await call('POST','/posts',body);
    assert.equal(result.status,200,JSON.stringify(result.body));
    return result.body.id;
  }
  const parent = await create({userId:1,content:'root'});
  const scheduledAt = '2099-01-01T00:00:00.000Z';
  async function check(count, active) {
    assert.equal(sqlite.prepare('SELECT repost_count FROM posts WHERE id=?').get(parent).repost_count,count);
    const metrics = await call('POST','/posts/metrics/batch',{ids:[parent],currentUserId:2});
    assert.equal(metrics.status,200,JSON.stringify(metrics.body));
    assert.equal(metrics.body[0].repost_count,count);
    assert.equal(metrics.body[0].reposted_by_me,active);
    assert.equal((await call('GET',`/posts/${parent}/reposts/count`)).body.count,count);
  }
  const plain = await create({userId:2,repostTo:parent});
  await check(1,true);
  const quote = await create({userId:2,repostTo:parent,content:'quote'});
  await check(2,true);
  const future = await create({userId:2,repostTo:parent,content:'future',scheduledAt});
  const cancelled = await create({userId:2,repostTo:parent,content:'cancelled',scheduledAt});
  await check(2,true);
  assert.equal((await call('POST',`/posts/${cancelled}/delete`,{userId:2})).body.success,true);
  await check(2,true);
  const legacy = await call('POST',`/posts/${parent}/repost`,{userId:3});
  assert.equal(legacy.status,200,JSON.stringify(legacy.body));
  await check(3,true);
  const audited = await call('POST',`/posts/${parent}/audit-counters`,{});
  assert.equal(audited.status,200);
  await check(3,true);
  assert.equal((await call('POST',`/posts/${plain}/delete`,{userId:2})).body.success,true);
  await check(2,true);
  assert.equal((await call('POST',`/posts/${quote}/delete`,{userId:2})).body.success,true);
  await check(1,false);
  assert.equal((await call('POST',`/posts/${future}/publish-scheduled`,{now:scheduledAt})).status,200);
  await check(2,true);
  assert.equal((await call('POST',`/posts/${future}/admin-delete`,{})).body.success,true);
  await check(1,false);
  assert.equal((await call('POST',`/posts/${legacy.body.id}/delete`,{userId:3})).body.success,true);
  await check(0,false);
});

test('関連ポストは到達数よりトピックを優先し、Memory と D1 で順位・カーソルが一致する', async () => {
  const { sqlite, call } = await setup();
  const InMemoryAdapter = require('./InMemoryAdapter');
  const memory = new InMemoryAdapter();
  const author = await memory.createUser({ name: 'related' });
  sqlite.exec('ALTER TABLE posts ADD COLUMN like_count INTEGER DEFAULT 0; ALTER TABLE posts ADD COLUMN star_count INTEGER DEFAULT 0; ALTER TABLE posts ADD COLUMN impression_view_count INTEGER DEFAULT 0;');
  const cooking = [{ id: 'gourmet', minis: [{ id: 'cooking' }] }];
  const other = [{ id: 'gourmet', minis: [{ id: 'drinks' }] }];
  const ins = sqlite.prepare('INSERT INTO posts(id,user_id,tags,genres,created_at,reply_to,repost_to,like_count,star_count,impression_view_count) VALUES(?,?,?,?,?,?,?,?,?,?)');
  // Date/ID deliberately favor the broad and stuffed candidates. Popularity
  // must not buy a stronger topical band, nor make an unrelated post eligible.
  for (const [id,tags,genres,likes=0,stars=0,views=0,replyTo=null,repostTo=null] of [
    [1,['bread','oven'],cooking], [2,['bread','oven'],cooking],
    [3,['bread'],[],0,0,1000000], [4,['bread','x','y','z'],[],990,990,1000000],
    [5,['別表記'],cooking], [6,['beer'],other,990,990,1000000], [7,['bread','oven'],cooking,1],
    [8,['bread'],[],0,0,0], [9,['bread','oven'],cooking,0,0,0,1],
    [10,['bread','oven'],cooking,0,0,0,null,9], [11,['bread','oven'],cooking,0,0,0,null,1],
  ]) {
    const createdAt = new Date(Date.UTC(2025,0,1,0,0,id)).toISOString();
    ins.run(id,author.id,JSON.stringify(tags),JSON.stringify(genres),createdAt,replyTo,repostTo,likes,stars,views);
    await memory.createPost({id,userId:author.id,content:'body',tags,genres,createdAt,replyTo,repostTo});
    memory.likeCountByPost.set(id,likes);
    memory.starCountByPost.set(id,stars);
    memory.impressionCountsByPost.set(id,{view:views,reaction:0,detail:0});
  }
  const expected = [7,2,8,3,4,5];
  const all = await memory.getRelatedPostIds({postId:1,keyset:true});
  assert.deepEqual(all.ids,expected);
  const full = await call('GET','/posts/1/related?limit=30');
  assert.equal(full.status,200);
  assert.deepEqual(full.body.ids,expected);
  assert.deepEqual(full.body.tiers,all.tiers);
  assert.equal(all.tiers[3],all.tiers[8], 'passive reach is not a positive reaction');
  const one = await call('GET','/posts/1/related?limit=2');
  assert.deepEqual(one.body.ids,expected.slice(0,2));
  assert.deepEqual((await call('GET','/posts/1/related?limit=2&cursor='+encodeURIComponent(one.body.next_cursor))).body.ids,expected.slice(2,4));
  assert.deepEqual((await call('GET','/posts/1/related?limit=2&offset=4')).body.ids,expected.slice(4));
  // Genre-only seeds still discover posts in the same main category, detailed
  // matches ahead of broad fallback. No metadata is not a recommendation.
  sqlite.prepare('UPDATE posts SET tags=? WHERE id=1').run('[]');
  assert.equal((await call('GET','/posts/1/related?limit=30')).body.ids.at(-1),6);
  sqlite.prepare('UPDATE posts SET genres=? WHERE id=1').run('[]');
  assert.deepEqual((await call('GET','/posts/1/related?limit=30')).body.ids,[]);
});

test('関連ポストの日時・IDによる順位とページ境界はミリ秒単位で一致する', async (t) => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec('ALTER TABLE posts ADD COLUMN like_count INTEGER DEFAULT 0; ALTER TABLE posts ADD COLUMN star_count INTEGER DEFAULT 0;');
  const InMemoryAdapter = require('./InMemoryAdapter');
  const memory = new InMemoryAdapter();
  const author = await memory.createUser({ name: 'author' });
  const d1 = new D1Adapter({ workerUrl: 'https://d1-proxy.test' });
  d1._read = async route => {
    const { status, body } = await call('GET',route);
    assert.equal(status,200);
    return body;
  };
  const adapters = [memory,d1];
  let pg;
  if (process.env.NYAITTER_TEST_PGLITE_MODULE) {
    const { PGlite } = require(process.env.NYAITTER_TEST_PGLITE_MODULE);
    pg = new PGlite();
    t.after(() => pg.close());
    await pg.exec('CREATE TABLE posts (id int PRIMARY KEY, tags jsonb, genres jsonb, created_at timestamptz, like_count int, star_count int, reply_to int, repost_to int)');
    const PostgresAdapter = require('./postgres/PostgresAdapter');
    const adapter = new PostgresAdapter({});
    adapter.pool = { query: (sql, values) => pg.query(sql,values) };
    adapters.push(adapter);
  }
  const stamps = ['12:00:00.100Z','12:00:00.123990Z','21:00:00.123001+09:00','12:00:00.124000Z',
    '12:00:00.123001Z','12:00:00.122999Z','12:00:00.124100Z','12:00:00.999999Z',
    '1970-01-01T00:00:00.000Z','1969-12-31T23:59:59.999123Z'];
  const insert = sqlite.prepare('INSERT INTO posts(id,user_id,tags,genres,created_at,reply_to) VALUES(?,?,?,\'[]\',?,?)');
  for (const [i,stamp] of stamps.entries()) {
    const id = i+1, createdAt = stamp.includes('T') ? stamp : '2026-12-01T'+stamp, replyTo = id===8 ? 1 : null;
    insert.run(id,author.id,'["topic"]',createdAt,replyTo);
    await memory.createPost({ id,userId:author.id,content:'body',tags:['topic'],createdAt,replyTo });
    if (pg) await pg.query('INSERT INTO posts(id,tags,genres,created_at,reply_to) VALUES($1,$2,$3,$4,$5)',[id,'["topic"]','[]',createdAt,replyTo]);
  }
  const expected = [7,4,5,3,2,6,9,10];
  for (const adapter of adapters) await t.test(adapter.constructor.name, async () => {
    const get = (limit,cursor=null) => adapter.getRelatedPostIds({postId:1,keyset:true,limit,cursor});
    assert.deepEqual((await get(30)).ids,expected);
    let cursor = null;
    for (const id of expected) {
      const page = await get(1,cursor);
      assert.deepEqual(page.ids,[id]);
      cursor = page.next_cursor;
      assert.equal(Boolean(cursor), id!==expected.at(-1), adapter.constructor.name+': '+id);
      if (id===5) {
        const oldFormat = Buffer.from(JSON.stringify(['2026-12-01T12:00:00.123Z',5,page.tiers[5]])).toString('base64url');
        assert.deepEqual((await get(2,oldFormat)).ids,[3,2]);
      }
    }
  });
});

test('D1 は通常語に投稿者の公開プロフィールを使い、演算子ごとに検索対象を切り替える', async t => {
  const { sqlite, call } = await setup();
  t.after(() => sqlite.close());
  sqlite.exec(`
    INSERT INTO users (id, name, handle_id, bio, shadow, freeze) VALUES
      (11, 'ねこ', 'CatHandle', '宇宙の話', 0, NULL),
      (12, 'ねこ', 'CatHandle', '宇宙の話', 1, NULL),
      (13, 'ねこ', 'CatHandle', '宇宙の話', 0, '2030-01-01'),
      (14, 'いぬ', 'DogHandle', '', 0, NULL);
    INSERT INTO posts (id, user_id, content, tags, created_at) VALUES
      (1, 11, 'やりますね', '["日記"]', '2026-01-01T00:00:00.000Z'),
      (2, 12, 'やりますね', '[]', '2026-01-02T00:00:00.000Z'),
      (3, 13, 'やりますね', '[]', '2026-01-03T00:00:00.000Z'),
      (4, 14, '宇宙の話', '["ねこ"]', '2026-01-04T00:00:00.000Z'),
      (5, 14, 'orangg', '[]', '2026-01-05T00:00:00.000Z');
  `);
  const adapter = new D1Adapter({ workerUrl: 'https://d1-proxy.test' });
  t.mock.method(adapter, '_read', async (pathname, { body } = {}) => {
    const result = await call(body ? 'POST' : 'GET', pathname, body);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return result.body;
  });
  const { resolvePostSearchQuery } = require('../../utils/postSearchQuery');
  const resolve = query => resolvePostSearchQuery(adapter, query);
  const ids = async query => (await adapter.searchPostIds(query, 20, 0, null, null, {
    searchFilters: await resolve(query),
  })).ids;
  const window = async (query, phase = 'direct') => {
    const result = await adapter.orderedSearchWindow({ query, filters: await resolve(query), limit: 20, phase });
    return result.points.filter(point => point.match).map(point => point.id);
  };

  assert.deepEqual(await ids('ねこ'), [4, 1]);
  assert.deepEqual(await ids('orange'), [5]);
  assert.deepEqual(await ids('ねこ やりますね'), [1]);
  assert.deepEqual(await ids('cathandle 日記'), [1]);
  assert.deepEqual(await ids('me:宇宙'), [1]);
  assert.deepEqual(await ids('content:宇宙'), [4]);
  assert.deepEqual(await ids('content:ねこ'), []);
  assert.deepEqual(await ids('やりますね -ねこ'), [3, 2]);
  assert.deepEqual(await ids('from:CatHand'), [1]);
  assert.deepEqual(await window('ねこ やりますね'), [1]);
  assert.deepEqual(await window('ねこ'), [4, 1]);
  assert.deepEqual(await window('ねこ', 'related'), []);

  sqlite.exec(`
    CREATE TABLE group_memberships (group_id TEXT, user_id INTEGER, status TEXT);
    CREATE TABLE user_mutes (user_id INTEGER, muted_user_id INTEGER);
    INSERT INTO group_memberships VALUES ('member-group', 20, 'active');
    INSERT INTO posts (id, user_id, content, tags, created_at, group_id) VALUES
      (6, 11, 'やりますね', '[]', '2026-01-06T00:00:00.000Z', 'member-group'),
      (7, 11, 'やりますね', '[]', '2026-01-07T00:00:00.000Z', 'unjoined-group');
  `);
  assert.deepEqual((await adapter.searchGroupPostIds(20, 'ねこ')).ids, [6]);
  assert.deepEqual((await adapter.searchGroupPostIds(20, 'ねこ やりますね', {
    searchFilters: await resolve('ねこ やりますね'),
  })).ids, [6]);
});
