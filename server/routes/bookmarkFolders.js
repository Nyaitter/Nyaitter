'use strict';

const { randomUUID } = require('node:crypto');
const {
    collectionRouter, register, invalid, missing, validCollectionId, parseId, parseName,
    pageQuery, readPage, visiblePostRows, serializePagePosts,
} = require('./collectionRoutes');

const router = collectionRouter('bookmark-folders', '/bookmark-folders', 'ブックマークフォルダ');

function folderResponse({ id, name }) {
    return { id, name };
}

register(router, 'get', '/', 'ブックマークフォルダを取得', async (req, res, db, viewerId) => {
    const page = pageQuery(req, `folders:${viewerId}`, '');
    if (!page) return invalid(res);
    const { items, next_cursor } = await readPage(page,
        (after, limit) => db.queryCollection('folders', viewerId, after, limit), ({ id }) => id);
    res.json({ folders: items.map(folderResponse), unfiled: { id: 'unfiled', name: '未分類' }, next_cursor });
});

register(router, 'post', '/', 'ブックマークフォルダを作成', async (req, res, db, viewerId) => {
    const name = parseName(req.body?.name);
    if (!name) return invalid(res);
    const [row] = await db.queryCollection('createFolder', randomUUID(), viewerId, name);
    res.status(201).json(folderResponse(row));
});

register(router, 'patch', '/:folderId', 'ブックマークフォルダの名前を変更', async (req, res, db, viewerId) => {
    const id = req.params.folderId;
    const name = parseName(req.body?.name);
    if (!validCollectionId(id) || !name) return invalid(res);
    const [row] = await db.queryCollection('updateFolder', id, viewerId, name);
    if (!row) return missing(res);
    res.json(folderResponse(row));
});

register(router, 'delete', '/:folderId', 'ブックマークフォルダを削除', async (req, res, db, viewerId) => {
    const id = req.params.folderId;
    if (!validCollectionId(id)) return invalid(res);
    const [row] = await db.queryCollection('deleteFolder', id, viewerId);
    if (!row) return missing(res);
    res.status(204).end();
});

register(router, 'put', '/posts/:postId', 'ブックマークを移動', async (req, res, db, viewerId) => {
    const postId = parseId(req.params.postId);
    const folderId = req.body?.folder_id;
    if (!postId || (folderId !== 'unfiled' && !validCollectionId(folderId))) return invalid(res);
    if (folderId === 'unfiled') {
        if (!await db.hasUserStarredPost(viewerId, postId)) return missing(res);
        await db.queryCollection('clearBookmarkFolder', viewerId, postId);
    } else {
        const [row] = await db.queryCollection('moveBookmark', viewerId, postId, folderId);
        if (!row) return missing(res);
    }
    res.status(204).end();
});

register(router, 'get', '/:folderId/posts', 'フォルダ内のブックマークを取得', async (req, res, db, viewerId) => {
    const id = req.params.folderId;
    const page = pageQuery(req, `bookmarks:${viewerId}:${id}`, null);
    if ((id !== 'unfiled' && !validCollectionId(id)) || !page) return invalid(res);
    const unfiled = id === 'unfiled';
    if (!unfiled && !(await db.queryCollection('getFolder', id, viewerId)).length) return missing(res);
    const visibility = { context: null };
    const { items, next_cursor } = await readPage(page,
        (after, limit) => unfiled
            ? db.queryCollection('unfiledPosts', viewerId, after, limit)
            : db.queryCollection('folderPosts', viewerId, id, after, limit),
        ({ post_id }) => post_id, (rows) => visiblePostRows(req, db, viewerId, rows, false, visibility));
    const posts = await serializePagePosts(req, db, viewerId, items, visibility.context);
    res.json({ posts, next_cursor });
});

module.exports = router;
