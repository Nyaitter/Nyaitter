'use strict';

const api = require('../utils/ApiRegistry');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { denyAppToken } = require('../utils/appScope');
const { viewerKeyForRequest } = require('../utils/clientIp');
const { getPublicUrl } = require('../utils/nyaitterAddress');
const { decodeOpaqueCursor, encodeOpaqueCursor } = require('../utils/signedCursor');
const { extendPostVisibilityContext, filterViewablePosts, filterDiscoverablePosts } = require('../utils/postVisibility');
const { serializePostsBatch } = require('../utils/serialize');

const CURSOR_PREFIX = 'collections1.';

function collectionRouter(tag, basePath, description) {
    const router = api.createRouter({ tag, basePath, description });
    router.use((req, res, next) => {
        res.set('Cache-Control', 'private, no-store');
        next();
    });
    return router;
}

function register(router, method, path, summary, handler, { publicRead = false } = {}) {
    router[method]({ path, summary, auth: publicRead ? 'optional' : 'required' },
        publicRead ? optionalAuth : requireAuth, denyAppToken, async (req, res) => {
            try {
                await handler(req, res, req.app.locals.dbAdapter, req.user?.id ?? null);
            } catch (error) {
                console.error('[collections]', error);
                res.status(500).json({ error: '処理に失敗しました。' });
            }
        });
}

function invalid(res) {
    return res.status(400).json({ error: '入力を確認してください。' });
}

function missing(res) {
    return res.status(404).json({ error: '見つかりませんでした。' });
}

function validCollectionId(value) {
    return typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
}

function parseId(value) {
    if (typeof value !== 'string' || !/^\d{1,10}$/.test(value)) return null;
    const id = Number(value);
    return id <= 2147483647 ? id : null;
}

function parseName(value) {
    if (typeof value !== 'string') return null;
    const name = value.trim();
    return name.length > 0 && name.length <= 100 && !name.includes('\0') ? name : null;
}

function pageQuery(req, key, initial) {
    const limit = req.query.limit === undefined ? 30 : parseId(req.query.limit);
    if (!limit || limit > 100) return null;
    const raw = req.query.cursor;
    if (raw === undefined) return { limit, after: initial, key };
    const state = decodeOpaqueCursor(CURSOR_PREFIX, raw);
    if (!state || state.key !== key) return null;
    return { limit, after: state.after, key };
}

async function readPage(page, fetchRows, rowKey, mapVisible = async (rows) => rows) {
    const items = [];
    let after = page.after;
    const size = Math.max(50, page.limit + 1);
    for (let window = 0; window < 5; window += 1) {
        const rows = await fetchRows(after, size);
        const visible = await mapVisible(rows);
        if (items.length + visible.length > page.limit) {
            items.push(...visible.slice(0, page.limit - items.length));
            return {
                items,
                next_cursor: encodeOpaqueCursor(CURSOR_PREFIX, { key: page.key, after: rowKey(items.at(-1)) }),
            };
        }
        items.push(...visible);
        if (rows.length < size) return { items, next_cursor: null };
        after = rowKey(rows.at(-1));
    }
    return { items, next_cursor: encodeOpaqueCursor(CURSOR_PREFIX, { key: page.key, after }) };
}

async function visiblePostRows(req, db, viewerId, rows, timeline, visibility) {
    if (!rows.length) return [];
    const posts = await db.getPostsByIds(rows.map(({ post_id }) => post_id));
    const viewer = req.user?.visibilityUser || null;
    const context = await extendPostVisibilityContext(db, visibility?.context, posts, viewerId, null, viewer);
    if (visibility) visibility.context = context;
    const viewable = await filterViewablePosts(db, posts, viewerId, context);
    const visible = timeline
        ? await filterDiscoverablePosts(db, viewable.filter((post) => !(post.scheduledAt ?? post.scheduled_at)), viewerId, context, {
            includeJoinedGroups: true,
            ngWords: context.viewer?.settings?.ng_words,
        })
        : viewable;
    const byId = new Map(visible.map((post) => [Number(post.id), post]));
    return rows.flatMap((row) => {
        const post_id = Number(row.post_id);
        const post = byId.get(post_id);
        return post ? [{ ...row, post_id, post }] : [];
    });
}

async function serializePagePosts(req, db, viewerId, rows, context = null) {
    const viewer = req.user?.visibilityUser || null;
    return serializePostsBatch(db, rows.map(({ post }) => post), viewerId, getPublicUrl(req), viewer, context, {
        viewerKey: viewerKeyForRequest(req, viewerId),
    });
}

module.exports = {
    collectionRouter, register, invalid, missing, validCollectionId, parseId, parseName,
    pageQuery, readPage, visiblePostRows, serializePagePosts,
};
