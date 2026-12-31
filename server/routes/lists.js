'use strict';

const { randomUUID } = require('node:crypto');
const {
    hasBlockRelationship, findBlockedTargetIds, fetchBlockUsers, hasBlockBetween, normalizeUserId,
} = require('../utils/blockRelationship');
const {
    collectionRouter, register, invalid, missing, validCollectionId, parseId, parseName,
    pageQuery, readPage, visiblePostRows, serializePagePosts,
} = require('./collectionRoutes');

const router = collectionRouter('lists', '/lists', 'リスト');
const publicRead = { publicRead: true };
const MAX_MATCH_MEMBER_IDS = 100;

function listResponse(row) {
    return {
        id: row.id,
        owner_id: row.owner_id,
        name: row.name,
        is_private: Boolean(row.is_private),
        subscribed: Boolean(row.subscribed),
    };
}

async function getVisibleList(db, id, viewerId) {
    const [list] = await db.queryCollection('getList', id, viewerId);
    if (!list || await hasBlockRelationship(db, viewerId, list.owner_id)) return null;
    return list;
}

register(router, 'get', '/', 'ユーザーのリストを取得', async (req, res, db, viewerId) => {
    const ownerId = req.query.owner_id === undefined ? viewerId : parseId(req.query.owner_id);
    if (req.query.owner_id === undefined && viewerId === null) return res.status(401).json({ error: 'ログインしてください。' });
    const page = pageQuery(req, `lists:${viewerId}:${ownerId}`, '');
    if (ownerId === null || !page) return invalid(res);
    if (await hasBlockRelationship(db, viewerId, ownerId)) return missing(res);
    const { items, next_cursor } = await readPage(page,
        (after, limit) => db.queryCollection('ownerLists', ownerId, viewerId, after, limit),
        ({ id }) => id);
    res.json({ lists: items.map(listResponse), next_cursor });
}, publicRead);

register(router, 'get', '/subscriptions', '購読中のリストを取得', async (req, res, db, viewerId) => {
    const page = pageQuery(req, `subscriptions:${viewerId}`, '');
    if (!page) return invalid(res);
    const { items, next_cursor } = await readPage(page,
        (after, limit) => db.queryCollection('subscriptions', after, viewerId, limit),
        ({ id }) => id, async (rows) => {
            const blocked = await findBlockedTargetIds(db, viewerId, rows.map(({ owner_id }) => owner_id));
            return rows.filter(({ owner_id }) => !blocked.has(owner_id));
        });
    res.json({ lists: items.map(listResponse), next_cursor });
});

register(router, 'post', '/', 'リストを作成', async (req, res, db, viewerId) => {
    const name = parseName(req.body?.name);
    const privacy = req.body?.is_private;
    if (!name || (privacy !== undefined && typeof privacy !== 'boolean')) return invalid(res);
    const [row] = await db.queryCollection('createList', randomUUID(), viewerId, name, Number(privacy ?? false));
    res.status(201).json(listResponse(row));
});

register(router, 'get', '/:listId', 'リストを取得', async (req, res, db, viewerId) => {
    const id = req.params.listId;
    if (!validCollectionId(id)) return invalid(res);
    const row = await getVisibleList(db, id, viewerId);
    if (!row) return missing(res);
    res.json(listResponse(row));
}, publicRead);

register(router, 'patch', '/:listId', 'リストを編集', async (req, res, db, viewerId) => {
    const id = req.params.listId;
    const { name, is_private: privacy } = req.body || {};
    const parsedName = parseName(name);
    if (!validCollectionId(id) || (name === undefined && privacy === undefined)
        || (name !== undefined && !parsedName) || (privacy !== undefined && typeof privacy !== 'boolean')) {
        return invalid(res);
    }
    const [row] = await db.queryCollection('updateList', id, viewerId, parsedName,
        privacy === undefined ? null : Number(privacy));
    if (!row) return missing(res);
    const [updated] = await db.queryCollection('getList', id, viewerId);
    res.json(listResponse(updated || row));
});

register(router, 'delete', '/:listId', 'リストを削除', async (req, res, db, viewerId) => {
    const id = req.params.listId;
    if (!validCollectionId(id)) return invalid(res);
    const [row] = await db.queryCollection('deleteList', id, viewerId);
    if (!row) return missing(res);
    res.status(204).end();
});

for (const [method, operation, summary] of [
    ['put', 'addMember', 'リストにメンバーを追加'],
    ['delete', 'removeMember', 'リストからメンバーを削除'],
]) {
    register(router, method, '/:listId/members/:userId', summary, async (req, res, db, viewerId) => {
        const id = req.params.listId;
        const member = parseId(req.params.userId);
        if (!validCollectionId(id) || member === null) return invalid(res);
        const [list] = await db.queryCollection('getList', id, viewerId);
        if (list?.owner_id !== viewerId) return missing(res);
        if (method === 'put' && (!await db.getUserById(member) || await hasBlockRelationship(db, viewerId, member))) {
            return missing(res);
        }
        await db.queryCollection(operation, id, viewerId, member);
        res.status(204).end();
    });
}

register(router, 'get', '/:listId/members', 'リストのメンバーを取得', async (req, res, db, viewerId) => {
    const id = req.params.listId;
    const page = pageQuery(req, `members:${viewerId}:${id}`, -1);
    if (!validCollectionId(id) || !page) return invalid(res);
    const list = await getVisibleList(db, id, viewerId);
    if (!list) return missing(res);
    const { items, next_cursor } = await readPage(page,
        (after, limit) => db.queryCollection('members', id, viewerId, after, limit),
        ({ user_id }) => user_id, (rows) => excludeBlockedMembers(db, list.owner_id, viewerId, rows));
    if (!await getVisibleList(db, id, viewerId)) return missing(res);
    res.json({ member_ids: items.map(({ user_id }) => user_id), next_cursor });
}, publicRead);

register(router, 'get', '/:listId/members/match', '指定したユーザーのリスト所属を確認', async (req, res, db, viewerId) => {
    const id = req.params.listId;
    const raw = req.query.ids;
    if (!validCollectionId(id) || typeof raw !== 'string' || raw.length > MAX_MATCH_MEMBER_IDS * 11 - 1
        || req.query.cursor !== undefined || req.query.limit !== undefined) return invalid(res);
    const ids = raw.split(',').map(parseId);
    if (ids.length > MAX_MATCH_MEMBER_IDS || ids.some(userId => !userId)) return invalid(res);
    const list = await getVisibleList(db, id, viewerId);
    if (!list) return missing(res);
    const rows = await db.queryCollection('matchMembers', id, viewerId, JSON.stringify([...new Set(ids)]));
    const items = await excludeBlockedMembers(db, list.owner_id, viewerId, rows);
    if (!await getVisibleList(db, id, viewerId)) return missing(res);
    res.json({ member_ids: items.map(({ user_id }) => user_id) });
}, publicRead);

for (const [method, operation, summary] of [
    ['put', 'subscribe', 'リストを購読'],
    ['delete', 'unsubscribe', 'リストの購読を解除'],
]) {
    register(router, method, '/:listId/subscription', summary, async (req, res, db, viewerId) => {
        const id = req.params.listId;
        if (!validCollectionId(id)) return invalid(res);
        if (method === 'put' && !await getVisibleList(db, id, viewerId)) return missing(res);
        await db.queryCollection(operation, id, viewerId);
        res.status(204).end();
    });
}

async function excludeBlockedMembers(db, ownerId, viewerId, rows) {
    const sources = [...new Set([ownerId, viewerId].map(normalizeUserId))].filter((id) => id !== null);
    const targets = rows.map(({ user_id }) => normalizeUserId(user_id)).filter((id) => id !== null);
    const ids = new Set([...sources, ...targets]);
    if (!sources.length || !targets.length || ids.size < 2) return rows;
    const usersById = await fetchBlockUsers(db, [...ids]);
    return rows.filter(({ user_id }) => {
        const target = normalizeUserId(user_id);
        return target === null || sources.every((source) => !hasBlockBetween(usersById, source, target));
    });
}

register(router, 'get', '/:listId/timeline', 'リストのタイムラインを取得', async (req, res, db, viewerId) => {
    const id = req.params.listId;
    const page = pageQuery(req, `timeline:${viewerId}:${id}`, null);
    if (!validCollectionId(id) || !page) return invalid(res);
    const list = await getVisibleList(db, id, viewerId);
    if (!list) return missing(res);
    const visibility = { context: null };
    const { items, next_cursor } = await readPage(page,
        (after, limit) => db.queryCollection('listPosts', id, viewerId, after, limit),
        ({ post_id }) => post_id, async (rows) => visiblePostRows(req, db, viewerId,
            await excludeBlockedMembers(db, list.owner_id, viewerId, rows), true, visibility));
    const posts = await serializePagePosts(req, db, viewerId, items, visibility.context);
    if (!await getVisibleList(db, id, viewerId)) return missing(res);
    res.json({ posts, next_cursor });
}, publicRead);

module.exports = router;
