const express = require('express');
const { isCustomRewardId, validRewardName, validRewardDetail, customRewardDetails, DEFAULT_REWARD_SUMMARY } = require('../utils/accountBadges');
const { createLinkRequest } = require('../services/auth/ExtensionLinkRequests');
const { LOGIN_REQUEST } = require('../services/auth/sensitiveScopes');
const { authenticateKey } = require('../services/ExtensionKeyService');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const { createRateLimiter, getClientIp } = require('../middleware/rateLimit');
const config = require('../config');
const { MAX_SCAN } = require('../utils/boundedUniqueList');

// 未認証で作れる保留リクエストが全体の枠を埋めないよう、接続元で区切る。
const initiateLimiter = createRateLimiter({
  category: 'auth',
  keyGenerator: (req) => `ip:${getClientIp(req)}`,
  windowMs: config.rateLimit?.auth?.windowMs,
  max: config.rateLimit?.auth?.max || 60,
});

const router = express.Router();

function privileged(scope, handler) {
  return async function (req, res) {
    res.setHeader('Cache-Control', 'no-store');
    let key;
    try {
      key = await authenticateKey(req.get('x-nyaitter-extension-key'), scope);
      if (!key) return res.status(401).json({ error: '無効な拡張キー、または許可されていない権限です。' });
      const result = await handler(req, key, req.app.locals.dbAdapter);
      return res.json(result);
    } catch (error) {
      if (key) console.warn('[extensions]', { actor: key.id, action: scope, result: 'denied', status: error.status || 503 });
      if (!Number.isInteger(error.status) || error.status >= 500) return res.status(503).json({ error: '拡張機能を利用できません。' });
      return res.status(error.status).json({ error: error.message, code: error.code });
    }
  };
}

function reject(status, message) {
  throw Object.assign(new Error(message), { status });
}

router.post('/badges', initiateLimiter, privileged('badges:create', async (req, key, db) => {
  const { slug, title, name = title, summary = DEFAULT_REWARD_SUMMARY, flavor } = req.body || {};
  if (typeof slug !== 'string' || !/^[a-z][a-z0-9_-]{0,31}$/.test(slug) ||
      !validRewardName(name) || (title !== undefined && title !== name)
      || !validRewardDetail(summary) || (flavor != null && flavor !== '' && !validRewardDetail(flavor))
      || Object.keys(req.body).some(field => !['slug', 'name', 'title', 'summary', 'flavor'].includes(field))) {
    reject(400, 'バッジの識別子・タイトル・説明文を確認してください。');
  }
  const id = 'reward:custom:' + key.issuer + ':' + slug;
  const badge = await db.createExtensionBadge({ id, name, keyId: key.id, summary, flavor: flavor || null });
  if (!badge) reject(409, 'このバッジの識別子は既に使われています。');
  return customRewardDetails(badge);
}));

router.post('/badges/grant', initiateLimiter, privileged('badges:grant', async (req, key, db) => {
  const { badge_id: id, user_id: userId } = req.body || {};
  if (typeof id !== 'string' || !id.startsWith('reward:custom:' + key.issuer + ':') ||
      !isCustomRewardId(id) || !key.targetUsers.includes(userId)) reject(403, '許可されていないバッジまたはユーザーです。');
  if (Object.keys(req.body).some(field => !['badge_id', 'user_id'].includes(field))) reject(400, 'リクエストの項目が正しくありません。');
  if (!await db.grantExtensionBadge({ id, userId, keyId: key.id })) reject(404, 'バッジまたはユーザーが見つかりません。');
  return { success: true };
}));

router.post('/login-methods/requests', initiateLimiter, privileged(LOGIN_REQUEST, createLinkRequest));

router.use(async (req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  try {
    const token = req.get('x-nyaitter-extension-key');
    const extension = await authenticateKey(token, 'nyaitter-auth');
    if (!extension) return res.status(401).json({ error: '拡張APIキーが無効または失効しています。' });
    req.extension = extension;
    req.extensionToken = token;
    next();
  } catch {
    res.status(503).json({ error: '拡張APIキーの設定を読み取れません。' });
  }
});

function identity(req) {
  return { app_id: `extension:${req.extension.id}`, api_token: req.extensionToken, name: req.extension.name };
}

function sendError(res, error) {
  return res.status(error.status || 500).json({ error: error.status ? error.message : '拡張認証の処理に失敗しました。', code: error.code || undefined });
}

router.post('/nyaitter-auth/initiate', initiateLimiter, async (req, res) => {
  try {
    const body = req.body || {};
    let redirect;
    try { redirect = new URL(body.redirect_uri); } catch { return res.status(400).json({ error: '戻り先URLが無効です。' }); }
    if (!req.extension.redirectOrigins.includes(redirect.origin) || redirect.username || redirect.password) {
      return res.status(403).json({ error: 'この拡張キーに許可されていない戻り先です。' });
    }
    const scopes = body.scopes || [{ scope: 'profile:read', required: true }, { scope: 'continuous_access', required: true }];
    if (!Array.isArray(scopes) || scopes.length > MAX_SCAN || scopes.some(scope => !['profile:read', 'storage:access', 'continuous_access'].includes(typeof scope === 'string' ? scope : scope?.scope))) {
      return res.status(400).json({ error: '許可されていない認証スコープです。' });
    }
    const manager = new NyaitterAuthManager({ dbAdapter: req.app.locals.dbAdapter });
    return res.json(await manager.createAuthorizationRequest({ ...identity(req), redirect_uri: redirect.href, state: body.state, scopes }, req, { allowExtensionAppId: true }));
  } catch (error) { return sendError(res, error); }
});

router.post('/nyaitter-auth/token', async (req, res) => {
  try {
    const manager = new NyaitterAuthManager({ dbAdapter: req.app.locals.dbAdapter });
    return res.json(await manager.exchangeCodeForToken({ ...identity(req), code: req.body?.code || req.body?.token }));
  } catch (error) { return sendError(res, error); }
});

router.post('/nyaitter-auth/userinfo', async (req, res) => {
  try {
    const manager = new NyaitterAuthManager({ dbAdapter: req.app.locals.dbAdapter });
    const token = /^Bearer (.+)$/i.exec(req.get('authorization') || '')?.[1];
    const grant = await manager.validateAccessToken(token);
    if (!grant || grant.appId !== identity(req).app_id || !grant.scopes.includes('profile:read')) {
      return res.status(401).json({ error: 'この拡張に対するユーザー認証が無効です。' });
    }
    const user = await req.app.locals.dbAdapter.getUserById(grant.userId);
    if (!user) return res.status(404).json({ error: 'ユーザーが見つかりません。' });
    return res.json({ success: true, app_id: grant.appId, granted_scopes: grant.scopes, scopes: grant.scopes, token_type: 'app', user: {
      id: user.id, name: user.name, scid: user.scid || null, handle: user.handle || null,
      icon_data: user.icon_data || null, me: user.me || null, created_at: user.created_at || null, frozen: Boolean(user.frozen), account_operation: user.account_operation || null,
    } });
  } catch (error) { return sendError(res, error); }
});

module.exports = router;
