'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { test } = require('node:test');
const { Pool } = require('pg');
const InMemoryAdapter = require('./InMemoryAdapter');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const D1Adapter = require('./d1/D1Adapter');

const pgMigrations = join(__dirname, '../../migrations');
const d1Root = join(__dirname, '../../../workers/d1-proxy');

async function memoryFixture() {
    const db = new InMemoryAdapter();
    const { id: owner } = await db.createUser({ name: 'owner' });
    const { id: viewer } = await db.createUser({ name: 'viewer' });
    const { id: post } = await db.createPost({ userId: viewer, content: 'post' });
    await db.toggleStar(owner, post);
    return { db, owner, viewer, post, unstar: () => db.toggleStar(owner, post) };
}

async function postgresFixture(t, port) {
    const schema = `collections_${randomUUID().replaceAll('-', '')}`;
    const pool = new Pool({ host: '127.0.0.1', port, user: 'test', database: 'postgres', options: `-c search_path=${schema}` });
    t.after(async () => {
        try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
        finally { await pool.end(); }
    });
    await pool.query(`CREATE SCHEMA ${schema}`);
    await pool.query(readFileSync(join(pgMigrations, '001_initial_schema.sql'), 'utf8'));
    await pool.query(`INSERT INTO users (id, name) VALUES (1, 'owner'), (2, 'viewer');
        INSERT INTO posts (id, user_id, content) VALUES (3, 2, 'post');
        INSERT INTO stars (user_id, post_id) VALUES (1, 3);`);
    await pool.query(readFileSync(join(pgMigrations, '122_lists_bookmark_folders.sql'), 'utf8'));
    const db = new PostgresAdapter();
    db.pool = pool;
    return { db, owner: 1, viewer: 2, post: 3, unstar: () => pool.query('DELETE FROM stars WHERE user_id = 1 AND post_id = 3') };
}

async function d1Fixture(t) {
    const sqlite = new DatabaseSync(':memory:');
    t.after(() => sqlite.close());
    const migrate = (file) => sqlite.exec(readFileSync(join(d1Root, 'migrations', file), 'utf8'));
    migrate('0001_initial_schema.sql');
    sqlite.exec(`INSERT INTO users (id, name, handle) VALUES (1, 'owner', 'owner'), (2, 'viewer', 'viewer');
        INSERT INTO posts (id, user_id, content) VALUES (3, 2, 'post');
        INSERT INTO stars (user_id, post_id) VALUES (1, 3);`);
    migrate('0076_lists_bookmark_folders.sql');
    const { default: worker } = await import(join(d1Root, 'src/index.js'));
    const env = {
        AUTH_TOKEN: 'collections-test-token',
        DB: {
            prepare(sql) {
                return {
                    bind(...values) {
                        return { async all() { return { results: sqlite.prepare(sql).all(...values) }; } };
                    },
                };
            },
        },
    };
    const db = new D1Adapter({
        workerUrl: 'https://d1.test',
        token: env.AUTH_TOKEN,
        fetch: (url, init) => worker.fetch(new Request(url, init), env, {}),
    });
    await db.connect();
    return { db, owner: 1, viewer: 2, post: 3, unstar: () => sqlite.exec('DELETE FROM stars WHERE user_id = 1 AND post_id = 3') };
}

async function verifyCollections({ db, owner, viewer, post, unstar }) {
    const run = db.queryCollection.bind(db);
    const list = randomUUID();
    const folder = randomUUID();
    const foreign = randomUUID();
    assert.deepEqual(await run('unfiledPosts', owner, null, 10), [{ post_id: post }]);
    await run('createFolder', folder, owner, 'folder');
    await run('createFolder', foreign, viewer, 'foreign');
    assert.deepEqual(await run('moveBookmark', owner, post, foreign), []);
    assert.deepEqual(await run('moveBookmark', viewer, post, foreign), []);
    await run('moveBookmark', owner, post, folder);
    assert.deepEqual(await run('folderPosts', owner, folder, null, 10), [{ post_id: post }]);
    assert.deepEqual(await run('folderPosts', owner, folder, post, 10), []);
    assert.deepEqual(await run('unfiledPosts', owner, null, 10), []);
    await run('deleteFolder', folder, owner);
    assert.deepEqual(await run('unfiledPosts', owner, null, 10), [{ post_id: post }]);
    await run('createFolder', folder, owner, 'folder');
    await run('moveBookmark', owner, post, folder);
    await unstar();
    assert.deepEqual(await run('folderPosts', owner, folder, null, 10), []);
    assert.deepEqual(await run('unfiledPosts', owner, null, 10), []);

    await run('createList', list, owner, 'list', 0);
    assert.equal((await run('getList', list, null))[0].name, 'list');
    assert.equal((await run('ownerLists', owner, null, '', 10)).length, 1);
    assert.deepEqual(await run('updateList', list, viewer, 'wrong owner', null), []);
    assert.deepEqual(await run('addMember', list, viewer, viewer), []);
    await run('addMember', list, owner, viewer);
    assert.deepEqual(await run('addMember', list, owner, viewer), []);
    assert.deepEqual(await run('members', list, null, -1, 10), [{ user_id: viewer }]);
    assert.deepEqual(await run('listPosts', list, null, null, 10), [{ post_id: post, user_id: viewer }]);
    assert.deepEqual(await run('listPosts', list, owner, post, 10), []);
    await run('subscribe', list, viewer);
    assert.deepEqual(await run('subscribe', list, viewer), []);
    assert.equal((await run('subscriptions', '', viewer, 10))[0].subscribed, 1);
    await run('updateList', list, owner, null, 1);
    assert.deepEqual(await run('subscriptions', '', viewer, 10), []);
    assert.deepEqual(await run('getList', list, viewer), []);
    assert.deepEqual(await run('listPosts', list, viewer, null, 10), []);
    assert.deepEqual(await run('members', list, viewer, -1, 10), []);
    assert.equal((await run('getList', list, owner))[0].is_private, 1);
    await run('deleteList', list, owner);
    await run('createList', list, owner, 'recreated', 0);
    assert.deepEqual(await run('members', list, owner, -1, 10), []);
    assert.deepEqual(await run('subscriptions', '', viewer, 10), []);
}

test('Memory のリストと分類の永続化契約', async () => {
    await verifyCollections(await memoryFixture());
});

test('D1 Worker とマイグレーションの永続化契約', async (t) => {
    await verifyCollections(await d1Fixture(t));
});

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
test('PostgreSQL のマイグレーションと永続化契約', { skip: !port }, async (t) => {
    await verifyCollections(await postgresFixture(t, port));
});

test('スナップショット往復でリスト・購読・分類を保持し、投稿やアカウントの削除で片付ける', async () => {
    const { db, owner, viewer, post } = await memoryFixture();
    const list = randomUUID();
    const folder = randomUUID();
    await db.queryCollection('createList', list, owner, 'list', 0);
    await db.queryCollection('addMember', list, owner, viewer);
    await db.queryCollection('subscribe', list, viewer);
    await db.queryCollection('createFolder', folder, owner, 'folder');
    await db.queryCollection('moveBookmark', owner, post, folder);

    const restored = new InMemoryAdapter();
    await restored.importDataSnapshot(await db.exportDataSnapshot(), { replace: true });
    assert.deepEqual(await restored.queryCollection('folderPosts', owner, folder, null, 10), [{ post_id: post }]);
    assert.equal((await restored.queryCollection('subscriptions', '', viewer, 10))[0].id, list);
    assert.deepEqual(await restored.queryCollection('members', list, owner, -1, 10), [{ user_id: viewer }]);
    await restored.deletePost(post, viewer);
    assert.deepEqual(await restored.queryCollection('folderPosts', owner, folder, null, 10), []);
    await restored.beginAccountOperation(viewer, 'deleting');
    assert.equal(await restored.deleteAccount(viewer), true);
    assert.deepEqual(await restored.queryCollection('members', list, owner, -1, 10), []);
    assert.deepEqual(await restored.queryCollection('subscriptions', '', viewer, 10), []);
    await restored.beginAccountOperation(owner, 'deleting');
    assert.equal(await restored.deleteAccount(owner), true);
    assert.deepEqual(await restored.queryCollection('getList', list, owner), []);
    assert.deepEqual(await restored.queryCollection('getFolder', folder, owner), []);
});
