'use strict';

const { randomUUID } = require('node:crypto');
const config = require('../../config');
const { lookupActiveKey } = require('../ExtensionKeyService');
const { isImposter } = require('../ImposterService');
const { defaultRegistry } = require('./AuthProviderRegistry');
const { getPublicUrl } = require('../../utils/nyaitterAddress');
const { LOGIN_REQUEST, SENSITIVE_WARNING, registeredPublisher, requireConfirmation, isLinkProvider } = require('./sensitiveScopes');

const REQUEST_TTL_MS = 10 * 60 * 1000;
const RECENT_LOGIN_MS = 5 * 60 * 1000;

function fail(status, message, code) {
  throw Object.assign(new Error(message), { status, code });
}

function missing() {
  fail(404, '有効な連携リクエストが見つかりません。', 'link_request_not_found');
}

function checkProvider(req, provider) {
  if (!isLinkProvider(provider) || !defaultRegistry.getProvider(provider).isEnabled(config, req)) {
    fail(400, 'この認証方法は利用できません。', 'auth_provider_disabled');
  }
}

function currentPublisher(grant, userId) {
  if (!grant?.accessTokenId || grant.userId !== userId ||
      !grant.scopes.includes(LOGIN_REQUEST) || !grant.scopes.includes('continuous_access')) return null;
  const registered = registeredPublisher(config, grant.appId, grant.appTokenHash);
  return registered && registered.name === grant.appName ? registered : null;
}

// 認証情報や戻り先は受け付けない。実際の連携は本人が既存の認証画面で開始する。
async function createLinkRequest(req, key = null) {
  const db = req.app.locals.dbAdapter;
  const body = req.body || {};
  const userId = key ? body.user_id : req.user.id;
  const fields = key ? ['user_id', 'provider'] : ['provider'];
  if (Object.keys(body).some(field => !fields.includes(field))) fail(400, 'リクエストの項目が正しくありません。');
  let actor, accessTokenId = null;
  if (key) {
    if (!key.targetUsers.includes(userId) || !key.providers.includes(body.provider)) fail(403, '許可されていないユーザーまたは認証方法です。');
    actor = 'extension:' + key.id;
  } else {
    if (req.user.tokenType !== 'app' || !req.user.scopes?.includes(LOGIN_REQUEST)) fail(403, 'アプリに権限がありません。');
    const grant = await db.getAuthorizedAppById(req.user.appAuthId, userId);
    if (!currentPublisher(grant, userId) || grant.appId !== req.user.appId ||
        grant.appTokenHash !== req.user.appTokenHash) fail(403, 'アプリの許可が無効です。');
    actor = grant.appId;
    accessTokenId = grant.accessTokenId;
  }
  checkProvider(req, body.provider);
  const user = await db.getUserById(userId, { fresh: true });
  if (!user || user.freeze || user.account_operation || isImposter(user)) missing();
  const id = randomUUID();
  const expiresAt = new Date(Math.min(Date.now() + REQUEST_TTL_MS, key ? Date.parse(key.expiresAt) : Infinity)).toISOString();
  await db.createExtensionLinkRequest({
    id, user_id: userId, provider: body.provider, actor, access_token_id: accessTokenId, expires_at: expiresAt,
  });
  const consentUrl = getPublicUrl(req).replace(/\/+$/, '') + '/#link-request?request_id=' + id;
  return { request_id: id, expires_at: expiresAt, consent_url: consentUrl };
}

async function describeLinkRequest(req, id) {
  const db = req.app.locals.dbAdapter;
  if (req.user.tokenType !== 'session' || isImposter(req.user.visibilityUser)) missing();
  if (typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id)) missing();
  const row = await db.getExtensionLinkRequest(id, req.user.id);
  if (!row || row.user_id !== req.user.id) missing();
  checkProvider(req, row.provider);
  let publisher, name;
  if (row.access_token_id) {
    const grant = await db.getAuthorizedAppByAccessTokenId(row.access_token_id);
    const registered = currentPublisher(grant, req.user.id);
    if (!registered || grant.appId !== row.actor) missing();
    ({ publisher, name } = registered);
  } else {
    if (!row.actor.startsWith('extension:')) missing();
    const key = await lookupActiveKey(row.actor.slice('extension:'.length), LOGIN_REQUEST);
    if (!key?.targetUsers.includes(req.user.id) || !key.providers.includes(row.provider)) missing();
    publisher = key.issuer;
    name = key.name;
  }
  return { publisher, app_name: name, provider: row.provider, expires_at: row.expires_at, sensitive_warning: SENSITIVE_WARNING };
}

async function initiateRequestedLink(req, provider, initiate) {
  const db = req.app.locals.dbAdapter;
  const { extension_request_id: id, confirmed_sensitive_scopes: confirmed, ...payload } = req.body;
  requireConfirmation(confirmed);
  const pending = await describeLinkRequest(req, id);
  if (pending.provider !== provider) missing();
  const session = await db.getSessionByToken(req.user.sessionTokenHash);
  const age = Date.now() - new Date(session?.createdAt).getTime();
  if (session?.userId !== req.user.id || !session.createdAt || !(age >= 0 && age <= RECENT_LOGIN_MS)) {
    fail(403, 'ログインし直してから承認してください。', 'recent_login_required');
  }
  if (!await db.consumeExtensionLinkRequest(id, req.user.id)) missing();
  try {
    return await initiate(payload);
  } catch (error) {
    // 入力エラーやチャレンジの再試行だけを許す。通信障害など結果不明時は再利用しない。
    if (error.status === 400 || error.status === 422) await db.releaseExtensionLinkRequest(id, req.user.id);
    throw error;
  }
}

module.exports = { createLinkRequest, describeLinkRequest, initiateRequestedLink };
