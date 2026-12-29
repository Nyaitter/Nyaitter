'use strict';

const api = require('../utils/ApiRegistry');
const NyaitterAuthManager = require('../services/auth/NyaitterAuthManager');
const mcpOAuth = require('../mcp/oauth');
const { createLinkRequest } = require('../services/auth/ExtensionLinkRequests');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { createRateLimiter, getClientIp } = require('../middleware/rateLimit');
const config = require('../config');
const { requireAppScope } = require('../utils/appScope');
const { isImposterRequest } = require('../services/ImposterService');
const { isDmKeyGatePassed } = require('../utils/dmKeyProof');

// 未認証で作れる保留リクエストが全体の枠を埋めないよう、接続元で区切る。
const initiateLimiter = createRateLimiter({
  category: 'auth',
  keyGenerator: (req) => `ip:${getClientIp(req)}`,
  windowMs: config.rateLimit?.auth?.windowMs,
  max: config.rateLimit?.auth?.max || 60,
});

const router = api.createRouter({
  tag: 'nyaitter-auth',
  basePath: '/nyaitter-auth',
  description: 'NyaitterAuth 外部連携・認可 API',
});

// 認可の承認と連携アプリの管理は、Botトークンや連携アプリのトークンでは行えない。
function requireInteractiveSession(req, res, next) {
  if (req.user?.tokenType !== 'session') {
    return res.status(403).json({ success: false, error: 'この操作にはログイン済み端末のセッションが必要です。' });
  }
  return next();
}

// 切替済みセッションは共同運用者と区別できないため、メンバー削除後も
// 残る連携の許可や、その範囲の変更は行わせない。
function rejectImposterSession(req, res, next) {
  if (isImposterRequest(req)) {
    return res.status(403).json({ success: false, error: 'インポスターアカウントではアプリ連携を管理できません。' });
  }
  return next();
}

const DM_SCOPES = ['dm:read', 'dm:write', 'read:dm', 'write:dm'];

// DMの権限を含む連携は、キーコード設定済みなら証明済みの端末からだけ許可する。
async function dmScopeGatePassed(req, scopes) {
  if (!Array.isArray(scopes) || !scopes.some((scope) => DM_SCOPES.includes(scope))) return true;
  return isDmKeyGatePassed(
    req.app.locals.dbAdapter,
    req.user.id,
    req.user.sessionTokenHash,
    { allowUnconfigured: true },
  );
}

function sendDmKeyProofRequired(res) {
  return res.status(403).json({
    success: false,
    error: 'キーコードの入力が必要です',
    code: 'dm-key-proof-required',
  });
}

function getMcpOAuthSettings() {
  const settings=process.env.NYAITTER_MCP_ENABLED==='true'?mcpOAuth.oauthConfig():null;
  if(!settings)throw Object.assign(new Error('MCP OAuth unavailable'),{status:503});
  return settings;
}

function getAuthManager(req) {
  return new NyaitterAuthManager({
    dbAdapter: req.app.locals.dbAdapter,
  });
}

// ステータスを持つエラーは利用者向けに用意されたものとして内容を返し、
// それ以外の内部エラーは内容を出さず、サーバー側の記録だけに残す。
function sendNyaitterAuthError(res, error, fallbackMessage, { includeCode = false } = {}) {
  const hasStatus = Number.isInteger(error?.status);
  if (!hasStatus) console.error('[nyaitter-auth] unexpected error:', error);
  return res.status(hasStatus ? error.status : 500).json({
    success: false,
    error: hasStatus ? (error.message || fallbackMessage) : fallbackMessage,
    ...(includeCode ? { code: hasStatus ? (error.code || undefined) : undefined } : {}),
  });
}

router.post({
  path: '/login-methods/requests',
  summary: '許可した本人へのログイン方法追加リクエスト',
  auth: 'required',
}, initiateLimiter, requireAuth, rejectImposterSession, async (req, res) => {
  res.set('Cache-Control', 'no-store');
  try {
    return res.json(await createLinkRequest(req));
  } catch (error) {
    return sendNyaitterAuthError(res, error, '連携リクエストの作成に失敗しました。', { includeCode: true });
  }
});

// 1. Initiate authorization request (called by external app with its API credentials)
router.post({
  path: '/initiate',
  summary: '外部アプリによる認証リクエストの開始',
  auth: 'none',
}, initiateLimiter, async (req, res) => {
  try {
    const manager = getAuthManager(req);
    const result = await manager.createAuthorizationRequest(req.body, req);
    return res.json(result);
  } catch (error) {
    return sendNyaitterAuthError(res, error, '認証リクエストの作成に失敗しました。');
  }
});

// 2. Get authorization request details (called by Nyaitter client on #nyaitter-auth)
router.get({
  path: '/requests/:requestId',
  summary: '認証リクエストの詳細取得',
  auth: 'optional',
}, optionalAuth, async (req, res) => {
  try {
    const manager = getAuthManager(req);
    const currentUserId = req.user?.id || null;
    const result = mcpOAuth.isOAuthRequestId(req.params.requestId)
      ? await mcpOAuth.getRequest(req.app.locals.dbAdapter,getMcpOAuthSettings(),req.params.requestId,req.user?.tokenType==='session'&&!isImposterRequest(req)?currentUserId:null)
      : await manager.getAuthorizationRequest(req.params.requestId, currentUserId, req.app.locals.dbAdapter);
    if(mcpOAuth.isOAuthRequestId(req.params.requestId))res.set('Cache-Control','private, no-store');
    return res.json({
      success: true,
      request: result,
    });
  } catch (error) {
    return sendNyaitterAuthError(res, error, '認証リクエストの取得に失敗しました。', { includeCode: true });
  }
});

// 3. User approves authorization (requires user login)
router.post({
  path: '/approve',
  summary: 'ユーザーによるアプリ連携リクエストの承認',
  auth: 'required',
}, requireAuth, requireInteractiveSession, rejectImposterSession, async (req, res) => {
  try {
    const { request_id, granted_scopes } = req.body;
    if (!request_id) {
      return res.status(400).json({
        success: false,
        error: 'リクエストID (request_id) が必要です。',
      });
    }

    if (!await dmScopeGatePassed(req, granted_scopes)) return sendDmKeyProofRequired(res);

    if(mcpOAuth.isOAuthRequestId(request_id)){
      res.set('Cache-Control','private, no-store');
      return res.json(await mcpOAuth.approve(req.app.locals.dbAdapter,getMcpOAuthSettings(),request_id,req.user.id,granted_scopes));
    }
    const manager = getAuthManager(req);
    const result = await manager.approveAuthorization(
      request_id,
      req.user.id,
      granted_scopes,
      req.app.locals.dbAdapter,
      req.body.confirmed_sensitive_scopes,
    );
    return res.json(result);
  } catch (error) {
    return sendNyaitterAuthError(res, error, '認証の承認に失敗しました。', { includeCode: true });
  }
});

// 3.5 Auto pass-through for already-authorized apps without scope changes
router.post({
  path: '/auto-pass',
  summary: '許可済みアプリの自動パススルー承認',
  auth: 'required',
}, requireAuth, requireInteractiveSession, rejectImposterSession, async (req, res) => {
  try {
    const { request_id } = req.body;
    if (!request_id) {
      return res.status(400).json({ success: false, error: 'リクエストID (request_id) が必要です。' });
    }

    if(mcpOAuth.isOAuthRequestId(request_id))return res.status(400).json({success:false,error:'OAuth requires explicit approval'});
    const manager = getAuthManager(req);
    const authReq = await manager.getAuthorizationRequest(request_id, req.user.id, req.app.locals.dbAdapter);

    if (!authReq.can_pass_through) {
      return res.status(400).json({
        success: false,
        error: '権限の変更または未許可の権限があるため、ユーザーの明示的な承認が必要です。',
        has_scope_changes: authReq.has_scope_changes,
        new_scopes: authReq.new_scopes,
      });
    }

    if (!await dmScopeGatePassed(req, authReq.existing_scopes)) return sendDmKeyProofRequired(res);

    // 既存の許可済みスコープをそのまま適用して承認
    const result = await manager.approveAuthorization(
      request_id,
      req.user.id,
      authReq.existing_scopes,
      req.app.locals.dbAdapter,
    );
    return res.json(result);
  } catch (error) {
    return sendNyaitterAuthError(res, error, '自動パススルーに失敗しました。');
  }
});

// 3.6 Check if application is already granted
router.get({
  path: '/check-grant',
  summary: 'アプリが許可済みかどうかの確認',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const { app_id, api_token, app_token_hash } = req.query;
    if (!app_id) {
      return res.status(400).json({ success: false, error: 'app_id が必要です。' });
    }

    const hash = app_token_hash || (api_token ? NyaitterAuthManager.computeAppTokenHash(app_id, api_token) : null);
    const manager = getAuthManager(req);
    const grant = await manager.checkUserGrant(req.user.id, app_id, hash, req.app.locals.dbAdapter);

    return res.json({ success: true, ...grant });
  } catch (error) {
    return sendNyaitterAuthError(res, error, '許可状態の取得に失敗しました。');
  }
});

// 4. User denies authorization
router.post({
  path: '/deny',
  summary: 'ユーザーによるアプリ連携リクエストの拒否',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const { request_id } = req.body;
    if (!request_id) {
      return res.status(400).json({
        success: false,
        error: 'リクエストID (request_id) が必要です。',
      });
    }

    if(mcpOAuth.isOAuthRequestId(request_id)){
      if(req.user?.tokenType!=='session'||isImposterRequest(req))return res.status(403).json({success:false,error:'Interactive session required'});
      res.set('Cache-Control','private, no-store');
      return res.json(await mcpOAuth.deny(req.app.locals.dbAdapter,getMcpOAuthSettings(),request_id));
    }
    const manager = getAuthManager(req);
    const result = await manager.denyAuthorization(request_id, req.user.id);
    return res.json(result);
  } catch (error) {
    return sendNyaitterAuthError(res, error, '認証の拒否処理に失敗しました。');
  }
});

// 5. Exchange temporary token/code for user info & persistent access token (called by external app)
router.post({
  path: '/token',
  summary: '認可コードとアクセストークンの交換',
  auth: 'none',
}, async (req, res) => {
  try {
    const manager = getAuthManager(req);
    const result = await manager.exchangeCodeForToken(req.body, req.app.locals.dbAdapter);
    return res.json(result);
  } catch (error) {
    return sendNyaitterAuthError(res, error, 'トークンの検証・交換に失敗しました。', { includeCode: true });
  }
});

// 6. Userinfo endpoint (called with Authorization: Bearer nyauth_...)
router.get({
  path: '/userinfo',
  summary: 'アクセストークンに紐づくユーザー情報とスコープの取得',
  auth: 'required',
}, requireAuth, requireAppScope('profile:read', 'read:profile'), async (req, res) => {
  try {
    const db = req.app.locals.dbAdapter;
    const knownUser = req.user?.visibilityUser;
    const user = knownUser && Number(knownUser.id) === Number(req.user.id)
      ? knownUser
      : await db.getUserById(req.user.id);
    if (!user) {
      return res.status(404).json({ success: false, error: 'ユーザーが見つかりません。' });
    }
    return res.json({
      success: true,
      user: {
        id: user.id,
        name: user.name,
        scid: user.scid || null,
        handle: user.handle || null,
        icon_data: user.icon_data || null,
        me: user.me || null,
        header_image: user.header_image || null,
        created_at: user.created_at || null,
      },
      scopes: req.user.scopes || ['*'],
      app_id: req.user.appId || null,
    });
  } catch (error) {
    return sendNyaitterAuthError(res, error, 'ユーザー情報の取得に失敗しました。');
  }
});

// 7. Get user's authorized applications (Settings screen)
router.get({
  path: '/authorized-apps',
  summary: '連携中アプリケーション一覧の取得',
  auth: 'required',
}, requireAuth, requireInteractiveSession, rejectImposterSession, async (req, res) => {
  try {
    const manager = getAuthManager(req);
    const apps = await manager.getUserAuthorizedApps(req.user.id, req.app.locals.dbAdapter);
    return res.json({
      success: true,
      apps,
    });
  } catch (error) {
    return sendNyaitterAuthError(res, error, '連携アプリ一覧の取得に失敗しました。');
  }
});

// 8. Update authorized application scopes (Settings screen)
router.patch({
  path: '/authorized-apps/:id',
  summary: '連携アプリケーションのスコープ更新',
  auth: 'required',
}, requireAuth, requireInteractiveSession, rejectImposterSession, async (req, res) => {
  try {
    const manager = getAuthManager(req);
    const { scopes } = req.body;
    if (!Array.isArray(scopes)) {
      return res.status(400).json({
        success: false,
        error: 'scopes は配列である必要があります。',
      });
    }
    if (!await dmScopeGatePassed(req, scopes)) return sendDmKeyProofRequired(res);

    const updated = await manager.updateAuthorizedAppScopes(
      req.params.id,
      req.user.id,
      scopes,
      req.app.locals.dbAdapter,
    );
    req.app.locals.realtime?.closeUserSession?.(req.user.id, `app-auth:${req.params.id}`, 1012, 'Authorized app updated');
    return res.json({
      success: true,
      app: updated,
    });
  } catch (error) {
    return sendNyaitterAuthError(res, error, '連携アプリの権限更新に失敗しました。');
  }
});

// 9. Revoke authorized application (Settings screen)
router.delete({
  path: '/authorized-apps/:id',
  summary: '連携アプリケーションの連携解除',
  auth: 'required',
}, requireAuth, requireInteractiveSession, rejectImposterSession, async (req, res) => {
  try {
    const manager = getAuthManager(req);
    const result = await manager.revokeAuthorizedApp(
      req.params.id,
      req.user.id,
      req.app.locals.dbAdapter,
    );
    req.app.locals.realtime?.closeUserSession?.(req.user.id, `app-auth:${req.params.id}`, 1012, 'Authorized app revoked');
    return res.json(result);
  } catch (error) {
    return sendNyaitterAuthError(res, error, '連携アプリの解除に失敗しました。');
  }
});

module.exports = router;
