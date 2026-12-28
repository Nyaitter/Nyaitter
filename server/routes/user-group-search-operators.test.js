'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const usersRouter = require('./users');
const groupsRouter = require('./groups');
const config = require('../config');

const GROUP_OPEN = '123e4567-e89b-42d3-a456-426614174000';
const GROUP_OPEN_INVITE = '123e4567-e89b-42d3-a456-426614174001';
const GROUP_PRIVATE = '123e4567-e89b-42d3-a456-426614174002';
const GROUP_INVITE = '123e4567-e89b-42d3-a456-426614174003';

async function setup(t) {
    const db = new InMemoryAdapter();
    const alice = await db.createUser({ name: 'Alice', bio: '猫と写真が好き' });
    const bob = await db.createUser({ name: 'Bob', bio: '犬とゲーム' });
    const carol = await db.createUser({ name: 'Carol', bio: '100% cat' });
    const shadow = await db.createUser({ name: 'Shadow 猫', bio: '猫' });
    const frozen = await db.createUser({ name: 'Frozen 猫', bio: '猫' });
    const admin = await db.createUser({ name: 'Admin', bio: '', admin: true });
    await db.updateUserProfile(alice.id, {
        handle_id: 'alice', verify: true, icon_data: 'icon.png', settings: { lock: true },
    });
    await db.updateUserProfile(bob.id, {
        handle_id: 'bob', admin: true, header_image: 'header.png',
        settings: { imposter: { parent_id: alice.id } },
    });
    await db.updateUserProfile(carol.id, { handle_id: 'carol' });
    await db.updateUserProfile(shadow.id, { handle_id: 'shadow', verify: true, shadow: true });
    await db.updateUserProfile(frozen.id, { handle_id: 'frozen', verify: true, freeze: '2030-01-01' });
    await db.updateUserProfile(admin.id, { handle_id: 'admin' });
    db.users.get(alice.id).created_at = '2026-01-01T00:00:00.000Z';
    db.users.get(bob.id).created_at = '2026-02-01T00:00:00.000Z';
    db.users.get(carol.id).created_at = '2026-03-01T00:00:00.000Z';
    db.users.get(shadow.id).created_at = '2026-02-15T00:00:00.000Z';
    db.users.get(frozen.id).created_at = '2026-02-20T00:00:00.000Z';
    db.users.get(admin.id).created_at = '2025-12-01T00:00:00.000Z';

    await db.createGroup({
        id: GROUP_OPEN, ownerId: alice.id, name: '猫グループ', description: '猫のための場所',
        iconData: 'icon.png', visibility: 'open', createdAt: '2026-01-01T00:00:00.000Z',
    });
    await db.createGroup({
        id: GROUP_OPEN_INVITE, ownerId: bob.id, name: '犬グループ', description: '',
        visibility: 'open_invite', createdAt: '2026-02-01T00:00:00.000Z',
    });
    await db.createGroup({
        id: GROUP_PRIVATE, ownerId: alice.id, name: '猫秘密', description: '猫',
        iconData: 'secret.png', visibility: 'private', createdAt: '2026-03-01T00:00:00.000Z',
    });
    await db.createGroup({
        id: GROUP_INVITE, ownerId: carol.id, name: '猫招待', description: '猫',
        visibility: 'invite', createdAt: '2026-03-02T00:00:00.000Z',
    });
    await db.createGroupMembership({ groupId: GROUP_OPEN, userId: alice.id, status: 'active' });
    await db.createGroupMembership({ groupId: GROUP_OPEN, userId: bob.id, status: 'active' });
    await db.createGroupMembership({ groupId: GROUP_OPEN_INVITE, userId: bob.id, status: 'active' });
    await db.createGroupMembership({ groupId: GROUP_PRIVATE, userId: alice.id, status: 'active' });

    const app = express();
    app.use(express.json());
    app.locals.dbAdapter = db;
    app.use('/users', usersRouter);
    app.use('/groups', groupsRouter);
    const server = await new Promise((resolve) => {
        const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    t.after(() => server.close());
    const base = `http://127.0.0.1:${server.address().port}`;
    const session = await new SessionManager({ dbAdapter: db }).createSession(admin.id, {});
    const previousTrustProxy = config.server.trustProxy;
    config.server.trustProxy = true;
    let clientCounter = 0;
    t.after(() => { config.server.trustProxy = previousTrustProxy; });
    const get = async (path, admin = false) => {
        clientCounter += 1;
        const headers = { 'x-forwarded-for': `10.20.0.${clientCounter}` };
        if (admin) headers.authorization = `Bearer ${session.token}`;
        const res = await fetch(`${base}${path}`, { headers });
        return { status: res.status, body: await res.json() };
    };
    return { db, users: { alice, bob, carol, shadow, frozen, admin }, get };
}

test('ユーザー検索でテキスト演算子と属性フィルターが使える', async (t) => {
    const ctx = await setup(t);
    const ids = async (query, admin = false) => {
        const res = await ctx.get(`/users/search?q=${encodeURIComponent(query)}`, admin);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return res.body.users.map((user) => user.id);
    };

    const sorted = (values) => [...values].sort((a, b) => a - b);
    assert.deepEqual(await ids('猫 写真'), [ctx.users.alice.id]);
    assert.deepEqual(sorted(await ids('Alice OR Carol')), sorted([ctx.users.alice.id, ctx.users.carol.id]));
    assert.deepEqual(await ids('"猫と写真"'), [ctx.users.alice.id]);
    assert.deepEqual(sorted(await ids('-犬')), sorted([ctx.users.alice.id, ctx.users.carol.id, ctx.users.admin.id]));
    assert.deepEqual(await ids('is:verified'), [ctx.users.alice.id]);
    assert.deepEqual(await ids('is:locked'), [ctx.users.alice.id]);
    assert.deepEqual(sorted(await ids('is:admin')), sorted([ctx.users.admin.id, ctx.users.bob.id]));
    assert.deepEqual(await ids('is:imposter'), [ctx.users.bob.id]);
    assert.deepEqual(sorted(await ids('has:bio')), sorted([ctx.users.alice.id, ctx.users.bob.id, ctx.users.carol.id]));
    assert.deepEqual(await ids('has:icon'), [ctx.users.alice.id]);
    assert.deepEqual(await ids('has:header'), [ctx.users.bob.id]);
    assert.deepEqual(await ids(`id:${ctx.users.bob.id}`), [ctx.users.bob.id]);
    assert.deepEqual(await ids('handle:@alice'), [ctx.users.alice.id]);
    assert.deepEqual(await ids('handle:carol'), [ctx.users.carol.id]);
    assert.deepEqual(await ids('name:carol'), [ctx.users.carol.id]);
    assert.deepEqual(await ids('bio:写真'), [ctx.users.alice.id]);
    assert.deepEqual(await ids('since:2026-02-01 until:2026-03-01'), [ctx.users.bob.id]);
    assert.deepEqual(await ids('at:2026-01-01'), [ctx.users.alice.id]);
    assert.deepEqual(await ids('猫 -写真'), []);

    // 演算子なしの通常検索は従来どおり動く。
    assert.deepEqual(await ids('Alice'), [ctx.users.alice.id]);
    assert.deepEqual(await ids('@alice'), [ctx.users.alice.id]);
});

test('ユーザー検索の検索除外は演算子付きの検索でも維持され、管理者だけが見られる', async (t) => {
    const ctx = await setup(t);
    const guest = await ctx.get(`/users/search?q=${encodeURIComponent('is:verified 猫')}`);
    assert.equal(guest.status, 200);
    assert.deepEqual(guest.body.users.map((user) => user.id), [ctx.users.alice.id]);

    const admin = await ctx.get(`/users/search?q=${encodeURIComponent('is:verified 猫')}`, true);
    assert.equal(admin.status, 200);
    const adminIds = admin.body.users.map((user) => user.id).sort((a, b) => a - b);
    assert.deepEqual(adminIds, [ctx.users.alice.id, ctx.users.shadow.id, ctx.users.frozen.id].sort((a, b) => a - b));
    assert.equal(admin.body.users.find((user) => user.id === ctx.users.shadow.id).shadow, true);
});

test('ユーザー検索の並び順とカーソルページングが動く', async (t) => {
    const ctx = await setup(t);
    const first = await ctx.get(`/users/search?q=${encodeURIComponent('sort:newest')}&limit=2`);
    assert.equal(first.status, 200);
    assert.deepEqual(first.body.users.map((user) => user.id), [ctx.users.carol.id, ctx.users.bob.id]);
    assert.equal(first.body.has_more, true);
    assert.ok(first.body.next_cursor);
    const second = await ctx.get(`/users/search?q=${encodeURIComponent('sort:newest')}&limit=2&cursor=${encodeURIComponent(first.body.next_cursor)}`);
    assert.equal(second.status, 200);
    assert.deepEqual(second.body.users.map((user) => user.id), [ctx.users.alice.id, ctx.users.admin.id]);

    const oldest = await ctx.get(`/users/search?q=${encodeURIComponent('sort:oldest')}&limit=2`);
    assert.equal(oldest.status, 200);
    assert.deepEqual(oldest.body.users.map((user) => user.id), [ctx.users.admin.id, ctx.users.alice.id]);
});

test('ユーザー検索の不正な演算子は 400 を返す', async (t) => {
    const ctx = await setup(t);
    const res = await ctx.get(`/users/search?q=${encodeURIComponent('is:bot')}`);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /is:/);
});

test('グループ検索でテキスト演算子と属性フィルターが使える', async (t) => {
    const ctx = await setup(t);
    const names = async (query) => {
        const res = await ctx.get(`/groups?query=${encodeURIComponent(query)}`);
        assert.equal(res.status, 200, JSON.stringify(res.body));
        return res.body.groups.map((group) => group.name);
    };

    assert.deepEqual(await names('猫'), ['猫グループ']);
    assert.deepEqual(await names('猫 場所'), ['猫グループ']);
    assert.deepEqual(await names('"猫の"'), ['猫グループ']);
    assert.deepEqual(await names('猫 OR 犬'), ['犬グループ', '猫グループ']);
    assert.deepEqual(await names('-猫'), ['犬グループ']);
    assert.deepEqual(await names('name:犬'), ['犬グループ']);
    assert.deepEqual(await names('description:場所'), ['猫グループ']);
    assert.deepEqual(await names('has:description'), ['猫グループ']);
    assert.deepEqual(await names('has:icon'), ['猫グループ']);
    assert.deepEqual(await names('is:open'), ['猫グループ']);
    assert.deepEqual(await names('is:open_invite'), ['犬グループ']);
    assert.deepEqual(await names('is:public'), ['犬グループ', '猫グループ']);
    assert.deepEqual(await names('is:private'), []);
    assert.deepEqual(await names('is:invite'), []);
    assert.deepEqual(await names('min_members:2'), ['猫グループ']);
    assert.deepEqual(await names('-min_members:2'), ['犬グループ']);
    assert.deepEqual(await names(`id:${GROUP_OPEN_INVITE}`), ['犬グループ']);
    assert.deepEqual(await names('owner:@alice'), ['猫グループ']);
    assert.deepEqual(await names(`owner:${ctx.users.bob.id}`), ['犬グループ']);
    assert.deepEqual(await names('since:2026-02-01'), ['犬グループ']);
    assert.deepEqual(await names('until:2026-02-15'), ['犬グループ', '猫グループ']);
    assert.deepEqual(await names('sort:name'), ['犬グループ', '猫グループ']);
    assert.deepEqual(await names('sort:members'), ['猫グループ', '犬グループ']);
    assert.deepEqual(await names('sort:oldest'), ['猫グループ', '犬グループ']);

    // 非公開・招待制グループは名前や説明が一致しても検索結果に出ない。
    assert.deepEqual(await names('秘密'), []);
    assert.deepEqual(await names('招待'), []);
});

test('グループ検索の不正な演算子は 400 を返す', async (t) => {
    const ctx = await setup(t);
    const res = await ctx.get(`/groups?query=${encodeURIComponent('min_members:abc')}`);
    assert.equal(res.status, 400);
    assert.match(res.body.error, /min_members:/);
});
