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
  imposters: { read: ['imposters:manage'], write: ['imposters:manage'] },
};

// Express のルーティングは末尾のスラッシュと大文字小文字を区別しないため、
// スコープ判定でも同じ形にそろえてから経路を比べる。百分率符号化された
// セグメントも、ルーターが解釈するのと同じ形に解いてから比べる。
function decodePathSegment(segment) {
  try {
    return decodeURIComponent(segment);
  } catch (_) {
    return segment;
  }
}

function normalizeRequestPath(requestPath) {
  const decoded = String(requestPath || '/').split('/').map(decodePathSegment).join('/');
  const collapsed = decoded.toLowerCase().replace(/\/{2,}/g, '/');
  return collapsed.length > 1 ? collapsed.replace(/\/+$/, '') : collapsed;
}

// リソース単位の原則では足りない経路だけ、必要なスコープを個別に決める。
// null はスコープによらず通し、空配列は連携アプリでは使えない経路を表す。
function requiredScopesFor(resourcePath, method, rawRequestPath) {
  const policy = APP_RESOURCE_SCOPES[resourcePath];
  if (!policy) return null;
  const requestPath = normalizeRequestPath(rawRequestPath);
  const isReadMethod = method === 'GET' || method === 'HEAD' || method === 'OPTIONS';

  // 添付の読み取りは公開状態と参照元の閲覧スコープで判定する。
  if (resourcePath === 'uploads' && (method === 'GET' || method === 'HEAD')
    && (requestPath === '/file' || requestPath === '/preview' || requestPath === '/download')) {
    return null;
  }
  // 投稿配下のノートは投稿ではなくノートのスコープで判定する。
  if (resourcePath === 'posts' && /^\/\d+\/notes$/.test(requestPath)) {
    return isReadMethod ? APP_RESOURCE_SCOPES.notes.read : APP_RESOURCE_SCOPES.notes.write;
  }
  // グループ内投稿の一覧は投稿本文を返すため、投稿の閲覧スコープで判定する。
  if (resourcePath === 'groups' && isReadMethod && /^\/[^/]+\/posts$/.test(requestPath)) {
    return APP_RESOURCE_SCOPES.posts.read;
  }
  // DM通話の参加情報はDMの閲覧スコープで判定する。
  if (resourcePath === 'calls' && isReadMethod && /^\/dm\/[^/]+$/.test(requestPath)) {
    return APP_RESOURCE_SCOPES.dm.read;
  }
  // ステージの作成・編集・終了は通話の利用だけでは行えない。
  if (resourcePath === 'calls' && !isReadMethod
    && ((method === 'POST' && requestPath === '/stages')
      || (method === 'PATCH' && /^\/stages\/[^/]+$/.test(requestPath)))) {
    return ['spaces:write', 'write:spaces'];
  }
  // スペースの変更はスペースの書き込みスコープだけが行える。退出は参加の範囲。
  if (resourcePath === 'spaces' && !isReadMethod) {
    if (/^\/[^/]+\/leave$/.test(requestPath)) {
      return ['spaces:use', 'spaces:write', 'write:spaces'];
    }
    return ['spaces:write', 'write:spaces'];
  }
  // 禁止・ロール操作・所有権移転は連携アプリでは行えない。
  if (resourcePath === 'groups' && !isReadMethod
    && (/^\/[^/]+\/members\/[^/]+\/(ban|unban)$/.test(requestPath)
      || /^\/[^/]+\/members\/[^/]+$/.test(requestPath)
      || /^\/[^/]+\/roles(\/[^/]+)?$/.test(requestPath)
      || /^\/[^/]+\/transfer-owner$/.test(requestPath))) {
    return [];
  }
  // ユーザー検索・おすすめ・プレゼンス・フォロー関係の一覧は users:read が要る。
  if (resourcePath === 'users' && isReadMethod
    && (requestPath === '/search' || requestPath === '/recommended'
      || /^\/[^/]+\/(followers|following|friends)$/.test(requestPath))) {
    return ['users:read', 'read:users'];
  }
  if (resourcePath === 'users' && method === 'POST' && requestPath === '/presence') {
    return ['users:read', 'read:users'];
  }
  // 予約投稿の一覧は連携アプリでは使えない。
  if (resourcePath === 'users' && isReadMethod && /^\/[^/]+\/scheduled$/.test(requestPath)) {
    return [];
  }
  // 通知の削除は書き込みスコープが要る。既読化は閲覧の範囲のまま。
  if (resourcePath === 'notifications' && method === 'DELETE') {
    return ['notifications:write', 'write:notifications'];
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
    if (resourcePath === 'posts' && (requestPath === '/ids' || requestPath === '/hydrate' || requestPath === '/recommended/head')) {
      return policy.read;
    }
    if (resourcePath === 'notes' && requestPath === '/bulk') return policy.read;
    if (resourcePath === 'users' && requestPath === '/presence') return policy.read;
    if (resourcePath === 'hub' && requestPath === '/emoji-sets/lookup') return policy.read;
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
