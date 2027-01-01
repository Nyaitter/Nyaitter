'use strict';

const api = require('../utils/ApiRegistry');
const config = require('../config');
const { requireAuth } = require('../middleware/auth');
const { resolvePostingUser, assertPostingUserWritable } = require('../services/auth/PostAsUserService');
const { authorizeAttachmentAccess } = require('../utils/attachmentAccess');
const { serveAttachment } = require('./uploads');
const { validRevision, validUserId, validAttachmentKey, validateDraftState, draftAttachmentKeys } = require('../utils/postDrafts');

const router = api.createRouter({
  tag: 'post-drafts', basePath: '/post-drafts', description: '投稿の下書き API',
});

router.use((req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.vary(['Cookie', 'Authorization', 'X-Api-Key']);
  next();
});

function requireDraftSession(req, res, next) {
  if (req.user?.tokenType !== 'session' || !req.user.sessionTokenHash || !validUserId(Number(req.user.id))) {
    return res.status(403).json({ error: 'draft_access_denied' });
  }
  return next();
}

async function postingAccount(req, requestedId) {
  if (requestedId != null && !(validUserId(requestedId) || (typeof requestedId === 'string'
    && /^[1-9]\d*$/.test(requestedId) && validUserId(Number(requestedId))))) {
    throw Object.assign(new Error('Invalid posting account'), { statusCode: 400 });
  }
  return Number(assertPostingUserWritable(
    await resolvePostingUser(req, req.app.locals.dbAdapter, requestedId),
  ).id);
}

function draftError(res, error) {
  const status = Number(error?.statusCode);
  if ([400, 403, 404, 409, 423].includes(status)) {
    return res.status(status).json({ error: status === 409 ? 'draft_attachment_unavailable' : 'draft_access_denied' });
  }
  if (error?.code === '23503') return res.status(409).json({ error: 'draft_attachment_unavailable' });
  // Database diagnostics can contain the rejected JSON value.
  console.warn('[post-drafts] operation failed:', error?.code || error?.name);
  return res.status(503).json({ error: 'draft_sync_unavailable' });
}

router.get({
  path: '/', summary: '投稿の下書き一覧を取得', auth: 'session',
}, requireAuth, requireDraftSession, async (req, res) => {
  try {
    const postingUserId = await postingAccount(req, req.query.as_user_id);
    return res.json(await req.app.locals.dbAdapter.getPostDrafts(Number(req.user.id), postingUserId));
  } catch (error) {
    return draftError(res, error);
  }
});

router.put({
  path: '/', summary: '投稿の下書きを保存', auth: 'session',
}, requireAuth, requireDraftSession, async (req, res) => {
  try {
    const body = req.body;
    if (!body || Array.isArray(body) || typeof body !== 'object'
      || Object.keys(body).some(key => !['as_user_id', 'base_revision', 'state'].includes(key))
      || !validRevision(body.base_revision)) {
      return res.status(400).json({ error: 'invalid_draft_state' });
    }
    const postingUserId = await postingAccount(req, body.as_user_id);
    if (!validateDraftState(body.state, postingUserId, config.limits)) {
      return res.status(400).json({ error: 'invalid_draft_state' });
    }
    const { applied, revision, state } = await req.app.locals.dbAdapter.compareAndSetPostDrafts(
      Number(req.user.id), postingUserId, body.base_revision, body.state,
    );
    if (!applied) return res.status(409).json({ error: 'draft_revision_conflict', revision, state });
    return res.json({ revision, state });
  } catch (error) {
    return draftError(res, error);
  }
});

const serveDraftAttachment = serveAttachment({ download: true, authorize: async (req, key) => {
  const denied = { allowed: false, isPublic: false };
  const db = req.app.locals.dbAdapter;
  const postingUserId = await postingAccount(req, req.query.as_user_id);
  if (!validAttachmentKey(key, postingUserId)) return denied;
  const record = await db.getPostDrafts(Number(req.user.id), postingUserId);
  if (!draftAttachmentKeys(record.state).includes(key)) return denied;
  const ordinary = await authorizeAttachmentAccess(db, key, req.user);
  if (ordinary.allowed) return { allowed: true, isPublic: false };
  // 委譲先の未使用の自分の添付のみ。非公開の投稿・DM の閲覧権は追加しない。
  const delegated = await authorizeAttachmentAccess(db, key, {
    id: postingUserId, tokenType: 'app', scopes: ['storage:access'],
  });
  return { allowed: delegated.allowed, isPublic: false };
}});

router.get({
  path: '/attachment', summary: '下書きに含まれる添付のダウンロード', auth: 'session',
}, requireAuth, requireDraftSession, async (req, res) => {
  try {
    return await serveDraftAttachment(req, res);
  } catch (error) {
    if (!res.headersSent) return draftError(res, error);
  }
});

module.exports = router;
