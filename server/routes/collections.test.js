'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');

async function setup(t) {
    const db = new InMemoryAdapter();
    const app = express();
    app.locals.dbAdapter = db;
    app.use(express.json());
    app.use('/lists', require('./lists'));
    app.use('/bookmark-folders', require('./bookmarkFolders'));
    app.use('/posts', require('./posts'));
    app.use('/users', require('./users'));
    const server = await new Promise((resolve) => {
        const listener = app.listen(0, '127.0.0.1', () => resolve(listener));
    });
    t.after(() => server.close());
    const sessions = new SessionManager({ dbAdapter: db });
    async function user(name, settings = {}) {
        const account = await db.createUser({ name, settings });
        const { token } = await sessions.createSession(account.id, {});
        return { id: account.id, token };
    }
    async function call(actor, method, path, status, body) {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
            method,
            headers: {
                ...(actor ? { Authorization: `Bearer ${actor.token}` } : {}),
                'Content-Type': 'application/json',
            },
            body: body === undefined ? undefined : JSON.stringify(body),
        });
        const text = await response.text();
        assert.equal(response.status, status, `${method} ${path}: ${text}`);
        return text ? JSON.parse(text) : null;
    }
    return { db, user, call };
}

test('リストの公開範囲、所有者権限、購読、ブロック、削除', async (t) => {
    const { db, user, call } = await setup(t);
    const owner = await user('owner');
    const viewer = await user('viewer');
    const member = await user('member');
    const { id } = await call(owner, 'POST', '/lists', 201, { name: ' list ', is_private: true });
    const list = `/lists/${id}`;
    const memberPath = `${list}/members/${member.id}`;
    await call(null, 'POST', '/lists', 401, { name: 'login' });
    await call(owner, 'POST', '/lists', 400, { name: ' ', is_private: 'true' });
    await call(viewer, 'GET', list, 404);
    await call(viewer, 'GET', `${list}/members`, 404);
    await call(viewer, 'GET', `${list}/timeline`, 404);
    await call(viewer, 'PUT', `${list}/subscription`, 404);
    await call(viewer, 'PATCH', list, 404, { name: 'changed' });
    await call(viewer, 'DELETE', list, 404);
    assert.deepEqual(await call(owner, 'GET', list, 200), {
        id, owner_id: owner.id, name: 'list', is_private: true, subscribed: false,
    });

    await call(owner, 'PATCH', list, 200, { is_private: false });
    await call(null, 'GET', list, 200);
    const publicLists = await call(null, 'GET', `/lists?owner_id=${owner.id}`, 200);
    assert.deepEqual(publicLists.lists.map((item) => item.id), [id]);
    await call(viewer, 'PUT', memberPath, 404);
    await call(owner, 'PUT', memberPath, 204);
    await call(owner, 'PUT', memberPath, 204);
    assert.deepEqual((await call(viewer, 'GET', `${list}/members`, 200)).member_ids, [member.id]);

    await call(viewer, 'PUT', `${list}/subscription`, 204);
    await call(viewer, 'PUT', `${list}/subscription`, 204);
    const subscriptions = () => call(viewer, 'GET', '/lists/subscriptions', 200);
    assert.deepEqual((await subscriptions()).lists.map((item) => item.id), [id]);
    assert.equal((await call(viewer, 'GET', list, 200)).subscribed, true);
    await db.toggleBlock(member.id, owner.id);
    assert.deepEqual((await call(viewer, 'GET', `${list}/members`, 200)).member_ids, []);
    await call(owner, 'PUT', memberPath, 404);
    await call(owner, 'DELETE', memberPath, 204);

    await db.toggleBlock(viewer.id, owner.id);
    await call(viewer, 'GET', list, 404);
    assert.deepEqual((await subscriptions()).lists, []);
    await db.toggleBlock(viewer.id, owner.id);
    await call(owner, 'PATCH', list, 200, { is_private: true, name: 'private' });
    assert.deepEqual((await subscriptions()).lists, []);
    await call(viewer, 'DELETE', `${list}/subscription`, 204);
    await call(owner, 'PATCH', list, 200, { is_private: false });
    assert.equal((await call(viewer, 'GET', list, 200)).subscribed, false);
    await call(viewer, 'PUT', `${list}/subscription`, 204);
    await call(owner, 'DELETE', list, 204);
    await call(owner, 'GET', list, 404);
    assert.deepEqual((await subscriptions()).lists, []);
});

test('指定ユーザーの所属だけを照会し、公開範囲・ブロック・更新を反映する', async (t) => {
    const { db, user, call } = await setup(t);
    const owner = await user('owner');
    const viewer = await user('viewer');
    const member = await user('member');
    const blockedByOwner = await user('blocked by owner');
    const blockedByViewer = await user('blocked by viewer');
    const absent = await user('not a member');
    const { id } = await call(owner, 'POST', '/lists', 201, { name: 'match', is_private: true });
    const base = `/lists/${id}`;
    for (const target of [member, blockedByOwner, blockedByViewer]) {
        await call(owner, 'PUT', `${base}/members/${target.id}`, 204);
    }
    const requestedIds = [blockedByOwner.id, absent.id, member.id, member.id, blockedByViewer.id, 2147483647];
    const match = `${base}/members/match?ids=${requestedIds.join(',')}`;
    const enumerate = await call(owner, 'GET', `${base}/members`, 200);
    assert.deepEqual(enumerate, { member_ids: [member.id, blockedByOwner.id, blockedByViewer.id].sort((a, b) => a-b), next_cursor: null });
    // Fail the test if the exact lookup attempts a full membership traversal.
    const members = db.collections.tables.user_list_members;
    const values = members.values;
    members.values = () => { throw new Error('Unbounded membership scan'); };
    t.after(() => { members.values = values; });
    const result = ids => ({ member_ids: ids.sort((a,b) => a-b) });
    assert.deepEqual(await call(owner, 'GET', match, 200), result([member.id, blockedByOwner.id, blockedByViewer.id]));
    await call(viewer, 'GET', match, 404);
    await call(null, 'GET', match, 404);
    await call(owner, 'PATCH', base, 200, { is_private: false });
    assert.deepEqual(await call(null, 'GET', match, 200), result([member.id, blockedByOwner.id, blockedByViewer.id]));
    await db.toggleBlock(blockedByOwner.id, owner.id);
    await db.toggleBlock(viewer.id, blockedByViewer.id);
    assert.deepEqual(await call(viewer, 'GET', match, 200), result([member.id]));
    assert.deepEqual(await call(owner, 'GET', match, 200), result([member.id, blockedByViewer.id]));
    await db.toggleBlock(viewer.id, owner.id);
    await call(viewer, 'GET', match, 404);
    await call(owner, 'DELETE', `${base}/members/${member.id}`, 204);
    assert.deepEqual(await call(owner, 'GET', match, 200), result([blockedByViewer.id]));
    for (const query of ['', '?ids=', '?ids=0', '?ids=-1', '?ids=1.5', '?ids=1,', '?ids=1,foo', '?ids=2147483648',
        '?ids=1&ids=2', '?ids[]=1', '?ids=1&limit=1', '?ids=1&cursor=invalid',
        '?ids=' + Array(101).fill('1').join(',')]) {
        await call(owner, 'GET', `${base}/members/match${query}`, 400);
    }
    const boundary = Array(99).fill('2147483647').concat(blockedByViewer.id).join(',');
    assert.deepEqual(await call(owner, 'GET', `${base}/members/match?ids=${boundary}`, 200), result([blockedByViewer.id]));
});

test('リストのタイムラインはメンバーの閲覧可能な投稿だけをページングする', async (t) => {
    const { db, user, call } = await setup(t);
    const owner = await user('owner');
    const viewer = await user('viewer');
    const member = await user('member');
    const locked = await user('locked', { lock: true });
    const blocked = await user('blocked');
    const { id } = await call(owner, 'POST', '/lists', 201, { name: 'timeline' });
    const list = `/lists/${id}`;
    for (const actor of [member, locked, blocked]) await call(owner, 'PUT', `${list}/members/${actor.id}`, 204);
    const create = (actor, attrs = {}) => db.createPost({ userId: actor.id, content: 'post', ...attrs });
    const older = await create(member);
    const newer = await create(member);
    await create(locked);
    await create(blocked);
    await create(owner);
    await create(member, { scheduledAt: '2090-01-01T00:00:00Z' });
    await db.toggleBlock(blocked.id, viewer.id);
    const timeline = `${list}/timeline?limit=1`;
    const first = await call(viewer, 'GET', timeline, 200);
    assert.deepEqual(first.posts.map(({ id: postId }) => postId), [newer.id]);
    assert.ok(first.next_cursor);
    await call(owner, 'GET', `${timeline}&cursor=${first.next_cursor}`, 400);
    const second = await call(viewer, 'GET', `${timeline}&cursor=${first.next_cursor}`, 200);
    assert.deepEqual(second.posts.map(({ id: postId }) => postId), [older.id]);
    assert.equal(second.next_cursor, null);
    const members = await call(viewer, 'GET', `${list}/members?limit=1`, 200);
    const otherMembers = await call(viewer, 'GET', `${list}/members?limit=1&cursor=${members.next_cursor}`, 200);
    assert.deepEqual([...members.member_ids, ...otherMembers.member_ids], [member.id, locked.id].sort((a, b) => a - b));
});

test('リストのメンバー取得は所有者と閲覧者のブロックをまとめて照会する', async (t) => {
    const { db, user, call } = await setup(t);
    const owner = await user('owner');
    const viewer = await user('viewer');
    const first = await user('first');
    const blockedByOwner = await user('blocked by owner');
    const last = await user('last');
    const parent = await user('parent');
    const imposter = await user('imposter', { imposter: { parent_id: parent.id } });
    const { id } = await call(owner, 'POST', '/lists', 201, { name: 'members' });
    const path = `/lists/${id}/members`;
    const members = [first.id, blockedByOwner.id, last.id, imposter.id].sort((a, b) => a - b);
    const visibleMembers = [first.id, last.id].sort((a, b) => a - b);
    for (const memberId of members) await call(owner, 'PUT', `${path}/${memberId}`, 204);
    await db.toggleBlock(owner.id, blockedByOwner.id);
    await db.toggleBlock(parent.id, viewer.id);
    const lookups = t.mock.method(db, 'getUsersBlockListsByIds');
    const expectedLookups = [[viewer.id, owner.id], [owner.id, viewer.id, ...members], [parent.id], [viewer.id, owner.id]];

    assert.deepEqual(await call(viewer, 'GET', path, 200), {
        member_ids: visibleMembers, next_cursor: null,
    });
    assert.deepEqual(lookups.mock.calls.map(({ arguments: [ids] }) => ids), expectedLookups);
    lookups.mock.resetCalls();

    const match = `${path}/match?ids=${[...members].reverse().join(',')}`;
    assert.deepEqual(await call(viewer, 'GET', match, 200), { member_ids: visibleMembers });
    assert.deepEqual(lookups.mock.calls.map(({ arguments: [ids] }) => ids), expectedLookups);
});

test('空のリストを返し、メンバー削除前のカーソルでも閲覧制限を守る', async (t) => {
    const { db, user, call } = await setup(t);
    const owner = await user('owner');
    const member = await user('member');
    const viewer = await user('viewer');
    const { id } = await call(owner, 'POST', '/lists', 201, { name: 'empty' });
    const list = `/lists/${id}`;
    const timeline = `${list}/timeline?limit=1`;
    const empty = { posts: [], next_cursor: null };
    const memberPath = `${list}/members/${member.id}`;
    assert.deepEqual(await call(null, 'GET', timeline, 200), empty);
    assert.deepEqual(await call(viewer, 'GET', timeline, 200), empty);

    await db.createPost({ userId: member.id, content: 'old' });
    const recent = await db.createPost({ userId: member.id, content: 'recent' });
    await call(owner, 'PUT', memberPath, 204);
    const first = await call(viewer, 'GET', timeline, 200);
    assert.deepEqual(first.posts.map(post => post.id), [recent.id]);
    assert.ok(first.next_cursor);
    const cursorPage = `${timeline}&cursor=${encodeURIComponent(first.next_cursor)}`;
    await call(owner, 'DELETE', memberPath, 204);
    assert.deepEqual(await call(viewer, 'GET', cursorPage, 200), empty);
    await call(owner, 'PATCH', list, 200, { is_private: true });
    assert.deepEqual(await call(owner, 'GET', timeline, 200), empty);
    await call(viewer, 'GET', cursorPage, 404);
    await call(null, 'GET', timeline, 404);
});

test('フォルダ間の移動と削除は従来のスター一覧・解除と両立する', async (t) => {
    const { db, user, call } = await setup(t);
    const owner = await user('owner');
    const other = await user('other');
    const old = await db.createPost({ userId: other.id, content: 'old' });
    const recent = await db.createPost({ userId: other.id, content: 'recent' });
    const base = '/bookmark-folders';
    const star = (post) => call(owner, 'POST', `/posts/${post.id}/star`, 200);
    const move = (actor, post, folder_id, status = 204) => call(actor, 'PUT', `${base}/posts/${post.id}`, status, { folder_id });
    const posts = (folder, suffix = '') => call(owner, 'GET', `${base}/${folder}/posts${suffix}`, 200);
    const ids = (body) => body.posts.map(({ id }) => id);
    assert.equal((await star(old)).starred, true);
    assert.equal((await star(recent)).starred, true);

    await call(null, 'GET', base, 401);
    const first = await call(owner, 'POST', base, 201, { name: 'first' });
    const second = await call(owner, 'POST', base, 201, { name: 'second' });
    const directory = await call(owner, 'GET', `${base}?limit=1`, 200);
    const next = await call(owner, 'GET', `${base}?limit=1&cursor=${directory.next_cursor}`, 200);
    assert.deepEqual([...directory.folders, ...next.folders].map(({ id }) => id).sort(), [first.id, second.id].sort());
    assert.equal(directory.unfiled.id, 'unfiled');
    assert.equal((await call(owner, 'PATCH', `${base}/${first.id}`, 200, { name: 'renamed' })).name, 'renamed');
    await call(other, 'GET', `${base}/${first.id}/posts`, 404);
    await call(other, 'PATCH', `${base}/${first.id}`, 404, { name: 'no' });
    await call(other, 'DELETE', `${base}/${first.id}`, 404);
    await move(other, old, first.id, 404);

    const unfiled = await posts('unfiled', '?limit=1');
    assert.deepEqual(ids(unfiled), [recent.id]);
    assert.deepEqual(ids(await posts('unfiled', `?limit=1&cursor=${unfiled.next_cursor}`)), [old.id]);
    await move(owner, old, first.id);
    await move(owner, old, first.id);
    assert.deepEqual(ids(await posts(first.id)), [old.id]);
    assert.deepEqual(ids(await posts('unfiled')), [recent.id]);
    await move(owner, old, second.id);
    assert.deepEqual(ids(await posts(first.id)), []);
    assert.deepEqual(ids(await posts(second.id)), [old.id]);
    assert.equal(await db.getStarCount(old.id), 1);
    const legacy = await call(owner, 'GET', `/users/${owner.id}/stars`, 200);
    assert.deepEqual(ids(legacy).sort((a, b) => a - b), [old.id, recent.id]);

    await call(owner, 'DELETE', `${base}/${second.id}`, 204);
    assert.deepEqual(ids(await posts('unfiled')), [recent.id, old.id]);
    await move(owner, old, first.id);
    assert.equal((await star(old)).starred, false);
    await move(owner, old, first.id, 404);
    assert.equal((await star(old)).starred, true);
    assert.deepEqual(ids(await posts(first.id)), []);
    await move(owner, old, first.id);
    await move(owner, old, 'unfiled');
    assert.deepEqual(ids(await posts('unfiled')), [recent.id, old.id]);
});

test('PostgreSQL bigint の投稿IDで未分類とフォルダを取得する', async (t) => {
    const { db, user, call } = await setup(t);
    const owner = await user('owner');
    const author = await user('author');
    const [old, assigned, recent] = await Promise.all(['old', 'assigned', 'recent']
        .map(content => db.createPost({ userId: author.id, content })));
    const base = '/bookmark-folders';
    for (const post of [old, assigned, recent]) await call(owner, 'POST', `/posts/${post.id}/star`, 200);
    const folder = await call(owner, 'POST', base, 201, { name: 'reading' });
    await call(owner, 'PUT', `${base}/posts/${assigned.id}`, 204, { folder_id: folder.id });

    const queryCollection = db.queryCollection.bind(db);
    db.queryCollection = async (operation, ...args) => {
        const rows = await queryCollection(operation, ...args);
        if (operation !== 'unfiledPosts' && operation !== 'folderPosts') return rows;
        return rows.map(row => ({ ...row, post_id: String(row.post_id) }));
    };

    const unfiled = `${base}/unfiled/posts?limit=1`;
    const first = await call(owner, 'GET', unfiled, 200);
    assert.deepEqual(first.posts.map(post => post.id), [recent.id]);
    assert.ok(first.next_cursor);
    const second = await call(owner, 'GET', `${unfiled}&cursor=${encodeURIComponent(first.next_cursor)}`, 200);
    assert.deepEqual(second.posts.map(post => post.id), [old.id]);
    assert.equal(second.next_cursor, null);

    const filed = await call(owner, 'GET', `${base}/${folder.id}/posts`, 200);
    assert.deepEqual(filed.posts.map(post => post.id), [assigned.id]);
});

test('ブックマークは複数の取得窓で閲覧条件を照会し直さず、次のリクエストで権限変更を反映する', async (t) => {
    const { db, user, call } = await setup(t);
    const viewer = await user('bookmark owner');
    const author = await user('group author');
    const locked = await user('locked', { lock: true });
    const blocked = await user('blocked');
    const referenceAuthor = await user('reference author', { lock: true });
    const group = await db.createGroup({
        id: '123e4567-e89b-42d3-a456-426614174001',
        ownerId: author.id,
        name: 'reading',
        visibility: 'open',
    });
    await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
    await db.toggleBlock(blocked.id, viewer.id);
    const create = (userId, fields = {}) => db.createPost({ userId, content: 'post', ...fields });
    const reference = await create(referenceAuthor.id, { content: 'private reference' });
    const older = await create(author.id, { groupId: group.id });
    const newer = await create(author.id, { groupId: group.id, replyTo: reference.id });
    const hidden = [];
    for (let index = 0; index < 51; index += 1) hidden.push(await create(locked.id));
    hidden.push(await create(blocked.id, { groupId: group.id }));
    hidden.push(await create(author.id, { groupId: group.id, visibility: 'followers' }));

    const base = '/bookmark-folders';
    const folder = await call(viewer, 'POST', base, 201, { name: 'folder' });
    const bookmarks = [older, newer, ...hidden];
    for (const { id } of bookmarks) await db.toggleStar(viewer.id, id);

    const lookups = {};
    for (const method of ['getViewerRelationshipSnapshot', 'getUserGroupIds', 'getPostAuthorsByIds']) {
        const original = db[method].bind(db);
        lookups[method] = [];
        db[method] = (...args) => {
            lookups[method].push(args);
            return original(...args);
        };
    }

    for (const destination of ['unfiled', folder.id]) {
        if (destination === folder.id) {
            for (const { id } of bookmarks) {
                await call(viewer, 'PUT', `${base}/posts/${id}`, 204, { folder_id: folder.id });
            }
        }
        for (const calls of Object.values(lookups)) calls.length = 0;
        const path = `${base}/${destination}/posts?limit=1`;
        const first = await call(viewer, 'GET', path, 200);
        assert.deepEqual(first.posts.map(post => post.id), [newer.id]);
        assert.equal(first.posts[0].reply_to_post, null);
        assert.ok(first.next_cursor);
        assert.deepEqual(lookups.getViewerRelationshipSnapshot.map(([, ids]) => [...ids].sort((a, b) => a - b)), [
            [author.id, locked.id, blocked.id].sort((a, b) => a - b),
            [referenceAuthor.id],
        ]);
        assert.equal(lookups.getUserGroupIds.length, 1);
        assert.equal(lookups.getPostAuthorsByIds.length, 2);

        const next = `${path}&cursor=${encodeURIComponent(first.next_cursor)}`;
        assert.deepEqual((await call(viewer, 'GET', next, 200)).posts.map(post => post.id), [older.id]);
        await db.updateGroupMembership(group.id, viewer.id, { status: 'left' });
        assert.deepEqual(await call(viewer, 'GET', next, 200), { posts: [], next_cursor: null });
        await db.updateGroupMembership(group.id, viewer.id, { status: 'active' });
    }
});

test('リストのタイムラインは複数の取得窓で閲覧条件を再利用し、次のページでミュートを再判定する', async (t) => {
    const { db, user, call } = await setup(t);
    const owner = await user('list owner');
    const viewer = await user('viewer', { ng_words: ['hiddenword'] });
    const author = await user('group author');
    const muted = await user('muted member');
    const ownerBlocked = await user('blocked member');
    const group = await db.createGroup({
        id: '123e4567-e89b-42d3-a456-426614174002',
        ownerId: author.id,
        name: 'group',
        visibility: 'open',
    });
    await db.createGroupMembership({ groupId: group.id, userId: viewer.id, status: 'active' });
    const { id } = await call(owner, 'POST', '/lists', 201, { name: 'list' });
    for (const member of [author, muted, ownerBlocked]) {
        await call(owner, 'PUT', `/lists/${id}/members/${member.id}`, 204);
    }
    await db.toggleBlock(ownerBlocked.id, owner.id);
    await db.toggleMute(viewer.id, muted.id);

    const create = (userId, fields = {}) => db.createPost({ userId, content: 'post', ...fields });
    const older = await create(author.id, { groupId: group.id });
    const newer = await create(author.id, { groupId: group.id });
    for (let index = 0; index < 51; index += 1) await create(muted.id);
    await create(author.id, { groupId: group.id, content: 'hiddenword' });
    await create(author.id, { scheduledAt: '2090-01-01T00:00:00Z' });
    await create(ownerBlocked.id);

    const counts = {};
    for (const method of ['getViewerRelationshipSnapshot', 'getUserGroupIds', 'getPostAuthorsByIds']) {
        const original = db[method].bind(db);
        counts[method] = 0;
        db[method] = (...args) => {
            counts[method] += 1;
            return original(...args);
        };
    }
    const path = `/lists/${id}/timeline?limit=1`;
    const first = await call(viewer, 'GET', path, 200);
    assert.deepEqual(first.posts.map(post => post.id), [newer.id]);
    assert.ok(first.next_cursor);
    assert.deepEqual(counts, {
        getViewerRelationshipSnapshot: 1,
        getUserGroupIds: 1,
        getPostAuthorsByIds: 1,
    });

    const next = `${path}&cursor=${encodeURIComponent(first.next_cursor)}`;
    const second = await call(viewer, 'GET', next, 200);
    assert.deepEqual(second.posts.map(post => post.id), [older.id]);
    assert.equal(second.next_cursor, null);
    await db.toggleMute(viewer.id, author.id);
    assert.deepEqual(await call(viewer, 'GET', next, 200), { posts: [], next_cursor: null });
});
