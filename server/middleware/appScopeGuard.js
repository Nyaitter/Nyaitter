'use strict';

const { getAuthenticatedPrincipal } = require('./auth');

// NyaitterAuth のアプリトークンは、ユーザーが承認したスコープの範囲でのみ
// 各リソースへアクセスできる。セッションと Bot トークンには適用しない。
const APP_RESOURCE_SCOPES = {
  posts: { read: ['posts:read', 'read:posts'], write: ['posts:write', 'write:posts'] },
  polls: { read: ['posts:read', 'read:posts'], write: ['posts:write', 'write:posts'] },
  dm: { read: ['dm:read', 'read:dm'], write: ['dm:write', 'write:dm'] },
  notifications: { read: ['notifications:read', 'read:notifications'], write: ['notifications:read', 'read:notifications'] },
  uploads: { read: ['storage:access'], write: ['storage:access'] },
  users: {
    read: ['profile:read', 'read:profile', 'users:read', 'read:users'],
    write: ['users:write', 'write:users'],
  },
  groups: { read: ['groups:read', 'read:groups'], write: ['groups:write', 'write:groups'] },
  hub: { read: ['hub:read', 'read:hub'], write: ['hub:write', 'write:hub'] },
  notes: { read: ['notes:read', 'read:notes'], write: ['notes:write', 'write:notes'] },
  spaces: {
    read: ['spaces:read', 'read:spaces', 'spaces:use'],
    write: ['spaces:write', 'write:spaces', 'spaces:use'],
  },
  calls: {
    read: ['spaces:read', 'read:spaces', 'spaces:use'],
    write: ['spaces:write', 'write:spaces', 'spaces:use'],
  },
  'verification-applications': {
    read: ['verification:read', 'read:verification'],
    write: ['verification:write', 'write:verification'],
  },
};

// Express のルーティングは末尾のスラッシュと大文字小文字を区別しないため、
// スコープ判定でも同じ形にそろえてから経路を比べる。
function normalizeRequestPath(requestPath) {
  const collapsed = String(requestPath || '/').toLowerCase().replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

// リソース単位の原則では足りない経路だけ、必要なスコープを個別に決める。
// null はスコープによらず通し、空配列は連携アプリでは使えない経路を表す。
function requiredScopesFor(resourcePath, method, rawRequestPath) {
  const policy = APP_RESOURCE_SCOPES[resourcePath];
  if (!policy) return null;
  const requestPath = normalizeRequestPath(rawRequestPath);
  const isReadMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

  // 添付の公開取得はトークンの有無によらず従来どおり公開する。
  if (resourcePath === 'uploads' && method === 'GET'
    && (requestPath === '/preview' || requestPath === '/download')) {
    return null;
  }
  // 投稿配下のノートは投稿ではなくノートのスコープで判定する。
  if (resourcePath === 'posts' && /^\/\d+\/notes$/.test(requestPath)) {
    return isReadMethod ? APP_RESOURCE_SCOPES.notes.read : APP_RESOURCE_SCOPES.notes.write;
  }
  // フォロー・ブロックの変更に、プロフィール・設定・ミュートの変更は含めない。
  if (resourcePath === 'users'
    && ((method === 'PUT' && requestPath === '/me')
      || (method === 'POST' && /^\/[^/]+\/mute$/.test(requestPath)))) {
    return [];
  }
  // 本人のブロック・ミュート・利用状態はプロフィール閲覧の範囲に含めない。
  if (resourcePath === 'users' && isReadMethod
    && /^\/me\/(mutes|blocks|status)$/.test(requestPath)) {
    return ['users:read', 'read:users'];
  }
  // ユーザー配下でも投稿本文を返す一覧は投稿のスコープで判定する。
  if (resourcePath === 'users' && isReadMethod
    && /^\/[^/]+\/(posts|media|likes|stars|pin|scheduled)$/.test(requestPath)) {
    return APP_RESOURCE_SCOPES.posts.read;
  }
  // 所属グループの一覧はグループのスコープで判定する。
  if (resourcePath === 'users' && isReadMethod
    && /^\/[^/]+\/groups$/.test(requestPath)) {
    return APP_RESOURCE_SCOPES.groups.read;
  }
  // 他のユーザーへの通知作成は、自分の通知の既読操作とは分けて判定する。
  if (resourcePath === 'notifications' && method === 'POST' && requestPath === '/') {
    return ['notifications:write', 'write:notifications'];
  }
  // 読み取り専用の POST は読み取りスコープで判定する。
  if (method === 'POST') {
    if (resourcePath === 'posts' && (requestPath === '/ids' || requestPath === '/hydrate')) {
      return policy.read;
    }
    if (resourcePath === 'notes' && requestPath === '/bulk') return policy.read;
    if (resourcePath === 'users' && requestPath === '/presence') return policy.read;
  }
  return isReadMethod ? policy.read : policy.write;
}

function insufficientScope(res) {
  return res.status(403).json({
    error: 'Insufficient scope',
    message: 'このアプリには必要な権限が許可されていません。',
  });
}

function createAppScopeGuard(resourcePath) {
  return async (req, res, next) => {
    try {
      const principal = await getAuthenticatedPrincipal(req);
      if (!principal || principal.tokenType !== 'app') return next();
      const scopes = Array.isArray(principal.scopes) ? principal.scopes : [];
      if (scopes.includes('*')) return next();
      const required = requiredScopesFor(resourcePath, req.method, req.path);
      if (!required || required.some((scope) => scopes.includes(scope))) return next();
      return insufficientScope(res);
    } catch (error) {
      console.error('[auth] app scope guard error:', error);
      return res.status(500).json({ error: 'Authentication error' });
    }
  };
}

// スコープが定義されていないリソースは、ユーザーがアプリへ許可する手段が
// ないため、アプリトークンでは使えない。
function createAppDenyGuard() {
  return async (req, res, next) => {
    try {
      const principal = await getAuthenticatedPrincipal(req);
      if (!principal || principal.tokenType !== 'app') return next();
      return insufficientScope(res);
    } catch (error) {
      console.error('[auth] app scope guard error:', error);
      return res.status(500).json({ error: 'Authentication error' });
    }
  };
}

module.exports = {
  APP_RESOURCE_SCOPES,
  requiredScopesFor,
  createAppScopeGuard,
  createAppDenyGuard,
};
