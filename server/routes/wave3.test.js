'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const express = require('express');
const { Pool } = require('pg');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const PostgresAdapter = require('../adapters/database/postgres/PostgresAdapter');
const BotTokenManager = require('../services/auth/BotTokenManager');
const SessionManager = require('../services/auth/SessionManager');
const { NyaitterAuthManager } = require('../services/auth/fixtures/nyaitterAuth');
const { createAppScopeGuard } = require('../middleware/appScopeGuard');
const { CallService } = require('../services/CallService');

async function setup(t) {
    const db = new InMemoryAdapter();
    let nextUserId = 1;
    db._allocateUserId = () => nextUserId++;
    const calls = new CallService(null, () => db, { recover: false });
    const app = express();
    Object.assign(app.locals, { dbAdapter: db, calls });
    app.use(express.json());
    app.use('/calls', createAppScopeGuard('calls'), require('./calls'));
    app.use('/posts', createAppScopeGuard('posts'), require('./posts'));
    const server = await new Promise(resolve => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => { server.close(); calls.dispose(); });
    async function user(name) {
        const { id } = await db.createUser({ name });
        const { token } = await new SessionManager({ dbAdapter: db }).createSession(id, {});
        return { id, token };
    }
    async function request(path, actor, status = 200, options = {}) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
            ...options,
            headers: {
                ...(actor && { authorization: `Bearer ${actor.token}` }),
                'content-type': 'application/json',
                ...options.headers,
            },
        });
        const text = await response.text();
        assert.equal(response.status, status, text);
        return { response, text, json: () => JSON.parse(text) };
    }
    return { db, calls, user, request };
}

async function createStage(db, ownerId, status, visibility = 'public', extra = {}) {
    return db.createSpace({
        id: randomUUID(), ownerId, name: 'Stage', visibility,
        stage_settings: JSON.stringify({ version: 1, status, ...extra }),
    });
}

test('live Stage discovery respects follows, blocks and visibility for REST, Bot and timeline readers', async t => {
    const { db, calls, user, request } = await setup(t);
    const [viewer, host, outsider, blocked, participant] = await Promise.all(
        ['viewer', 'host', 'outsider', 'blocked', 'participant'].map(user),
    );
    await db.toggleFollow(viewer.id, host.id);
    await db.toggleBlock(blocked.id, viewer.id);
    await db.toggleBlock(participant.id, viewer.id);
    const live = await createStage(db, host.id, 'live', 'public', { speaker_ids: [outsider.id] });
    await createStage(db, host.id, 'live', 'private');
    await createStage(db, host.id, 'scheduled');
    await createStage(db, host.id, 'ended');
    await createStage(db, host.id, 'live', 'public', { banned_user_ids: [viewer.id] });
    await createStage(db, blocked.id, 'live');
    await createStage(db, outsider.id, 'live');
    calls.rooms.set(`stage:${live.id}`, new Map([[host.id, {}], [participant.id, {}]]));
    const expected = [{ id: live.id, name: live.name, owner_id: host.id, status: 'live', participant_count: 1 }];
    await request('/calls/stages/live', null, 401);
    const bot = await new BotTokenManager({ dbAdapter: db }).createBotToken(viewer.id);
    const discovery = await request('/calls/stages/live', bot);
    assert.equal(discovery.response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(discovery.json().stages, expected);
    for (const path of ['/posts?tab=foryou&', '/posts/recommended?', '/posts/page?tab=foryou&']) {
        assert.deepEqual((await request(path + 'include_stages=true', viewer)).json().live_stages, expected);
    }
    assert.ok(!Object.hasOwn((await request('/posts?tab=foryou', viewer)).json(), 'live_stages'));
    const ndjson = await request('/posts/page?tab=foryou&include_stages=1&stream=1', viewer);
    assert.deepEqual(JSON.parse(ndjson.text.split('\n')[0]).live_stages, expected);
    await db.updateSpace(live.id, { stage_settings: JSON.stringify({ version: 1, status: 'ended' }) });
    assert.deepEqual((await request('/posts/page?tab=foryou&include_stages=1', viewer)).json().live_stages, []);
});

test('only the host can change Stage controls and disabled actions are rejected in the room', async t => {
    const { db, calls, user, request } = await setup(t);
    const host = await user('host');
    const viewer = await user('viewer');
    const { id } = await createStage(db, host.id, 'live');
    const path = `/calls/stages/${id}`;
    const patch = body => ({ method: 'PATCH', body: JSON.stringify(body) });
    await request(path, viewer, 403, patch({ allow_reactions: false }));
    await request(path, host, 400, patch({ allow_hand_raise: 'false' }));
    const events = [];
    const socket = { readyState: 1, bufferedAmount: 0, send: text => events.push(JSON.parse(text)) };
    const room = { kind: 'stage', id };
    const send = (type, data) => calls.handle(socket, viewer.id, { ...room, type, ...data });
    await send('call:join');
    assert.ok(events.some(event => event.type === 'call:joined'));
    const updated = await request(path, host, 200, patch({ allow_hand_raise: false, allow_reactions: false }));
    assert.deepEqual(updated.json().stage.capabilities, { handQueue: false, reactions: false });
    await send('call:hand', { raised: true });
    assert.equal(events.at(-1).type, 'call:error');
    await send('call:reaction', { emoji: '👏' });
    assert.equal(events.at(-1).type, 'call:error');
    await request(path, host, 200, patch({ allow_hand_raise: true }));
    await send('call:hand', { raised: true });
    assert.equal(events.at(-1).type, 'call:hand');
    await request(path, host, 200, patch({ status: 'ended' }));
    await request(path, host, 409, patch({ allow_reactions: true }));
});

test('published Notes attach only to readable posts and respect blocks and app scopes', async t => {
    const { db, user, request } = await setup(t);
    const [author, viewer, writer, reviewer, blocked] = await Promise.all(
        ['author', 'viewer', 'writer', 'reviewer', 'blocked'].map(user),
    );
    const post = await db.createPost({ userId: author.id, content: 'visible' });
    const privatePost = await db.createPost({ userId: author.id, content: 'private', visibility: 'private' });
    const published = await db.createNote({ postId: post.id, userId: writer.id, content: 'published', status: 'public' });
    await db.createNote({ postId: post.id, userId: reviewer.id, content: 'under review', status: 'review' });
    await db.createNote({ postId: post.id, userId: blocked.id, content: 'blocked note', status: 'public' });
    await db.createNote({ postId: privatePost.id, userId: writer.id, content: 'private note', status: 'public' });
    await db.toggleBlock(blocked.id, viewer.id);

    const detail = `/posts/${post.id}`;
    const optIn = '?include_notes=true';
    await request(detail + optIn, null, 401);
    await request(`/posts/${privatePost.id}${optIn}`, viewer, 404);
    assert.ok(!Object.hasOwn((await request(detail, viewer)).json().post, 'published_community_notes'));
    const notes = (await request(detail + optIn, viewer)).json().post.published_community_notes;
    assert.deepEqual(notes.map(note => note.id), [published.id]);
    assert.ok(!Object.hasOwn(notes[0], 'distributionKey'));
    assert.ok(Object.hasOwn(notes[0], 'author_display_ranks'));
    const timeline = await request('/posts/page?tab=foryou&include_notes=true', viewer);
    assert.equal(timeline.response.headers.get('cache-control'), 'private, no-store');
    assert.deepEqual(timeline.json().posts.find(item => item.id === post.id).published_community_notes, notes);

    const manager = new NyaitterAuthManager({ dbAdapter: db });
    async function appActor(requestedScopes) {
        const scopes = [...requestedScopes, 'continuous_access'];
        const appId = randomUUID();
        const credentials = { app_id: appId, api_token: `test-${appId}` };
        const { request_id } = await manager.createAuthorizationRequest({
            ...credentials, name: 'test', redirect_uri: 'https://example.com/callback', scopes,
        }, null);
        const { code } = await manager.approveAuthorization(request_id, viewer.id, scopes);
        const { access_token } = await manager.exchangeCodeForToken({ ...credentials, code }, db);
        return { token: access_token };
    }
    const postsOnly = await appActor(['posts:read']);
    await request(detail, postsOnly);
    await request(detail + optIn, postsOnly, 403);
    await request('/posts?include_stages=1', postsOnly, 403);
    const notesApp = await appActor(['posts:read', 'notes:read']);
    assert.deepEqual((await request(detail + optIn, notesApp)).json().post.published_community_notes, notes);

    await db.toggleBlock(writer.id, viewer.id);
    assert.deepEqual((await request(detail + optIn, viewer)).json().post.published_community_notes, []);
});

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
test('PostgreSQL live Stage migration and query handle historical Stage settings', { skip: !port }, async t => {
    const schema = `wave3_${randomUUID().replaceAll('-', '')}`;
    const pool = new Pool({ host: '127.0.0.1', port, user: 'test', database: 'postgres', options: `-c search_path=${schema}` });
    t.after(async () => {
        try { await pool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
        finally { await pool.end(); }
    });
    await pool.query(`CREATE SCHEMA ${schema}`);
    const migrate = name => pool.query(readFileSync(join(__dirname, '../migrations', name), 'utf8'));
    for (const filename of ['001_initial_schema.sql', '026_add_spaces.sql', '027_add_stage_settings.sql', '028_add_space_group.sql', '118_add_guest_stage_host.sql']) {
        await migrate(filename);
    }
    await pool.query("INSERT INTO users (id, name) VALUES (1, 'viewer'), (2, 'host'), (3, 'outsider')");
    await pool.query('INSERT INTO follows (follower_id, following_id) VALUES (1, 2)');
    const db = new PostgresAdapter();
    db.pool = pool;
    const live = await createStage(db, 2, 'live');
    await createStage(db, 2, 'live', 'private');
    await createStage(db, 2, 'ended');
    await createStage(db, 3, 'live');
    await db.createSpace({ id: randomUUID(), ownerId: 2, name: 'legacy', stage_settings: 'invalid' });
    await migrate('124_live_stage_discovery.sql');
    assert.deepEqual((await db.listSpaces({ liveFollowedBy: 1 })).map(space => space.id), [live.id]);
});

test('D1 Stage discovery filters followed live rooms in the worker', async t => {
    const { DatabaseSync } = require('node:sqlite');
    const D1Adapter = require('../adapters/database/d1/D1Adapter');
    const sqlite = new DatabaseSync(':memory:');
    t.after(() => sqlite.close());
    const root = join(__dirname, '../../workers/d1-proxy');
    const migrate = file => sqlite.exec(readFileSync(join(root, 'migrations', file), 'utf8'));
    for (const file of ['0001_initial_schema.sql', '0016_add_spaces.sql', '0017_add_stage_settings.sql']) migrate(file);
    sqlite.exec(`
        INSERT INTO users (id, name, handle) VALUES (1, 'viewer', 'viewer'), (2, 'host', 'host'), (3, 'other', 'other');
        INSERT INTO follows (follower_id, following_id) VALUES (1, 2);
        INSERT INTO spaces (id, owner_id, name, visibility, stage_settings) VALUES
            ('live', 2, 'live', 'public', '{"version":1,"status":"live"}'),
            ('private', 2, 'private', 'private', '{"version":1,"status":"live"}'),
            ('ended', 2, 'ended', 'public', '{"version":1,"status":"ended"}'),
            ('other', 3, 'other', 'public', '{"version":1,"status":"live"}'),
            ('invalid', 2, 'invalid', 'public', 'invalid');
    `);
    const { default: worker } = await import(join(root, 'src/index.js'));
    const env = {
        AUTH_TOKEN: 'wave3-test-token',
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
    assert.deepEqual((await db.listSpaces({ liveFollowedBy: 1 })).map(space => space.id), ['live']);
});
