'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../../config');
const { getPublicUrl } = require('../../utils/nyaitterAddress');
const { createKeyedLock } = require('../../utils/keyedLock');
const { LOGIN_REQUEST, SENSITIVE_WARNING, registeredPublisher, requireConfirmation, denyConfirmation } = require('./sensitiveScopes');
const { authenticateKey } = require('../ExtensionKeyService');
const { MAX_SCAN } = require('../../utils/boundedUniqueList');
const { OAUTH_APP_PREFIX } = require('../../mcp/oauthContext');
const { claimLastUsedWrite } = require('../../utils/lastUsedWriteThrottle');

const PENDING_STORE_FILE = path.resolve(__dirname, '../../data/nyaitter-auth-pending.json');
const MAX_PENDING_REQUESTS = 2000;
// 承認済みコードも保留リクエストと同じ総量で区切る。リクエストは
// 承認のたびに補充できるため、コード側に上限がないと保存先が膨らむ。
// 上限時は既存のコードやリクエストを消さず、新規の承認だけを断る。
const MAX_PENDING_CODES = 2000;
const MAX_PENDING_STORE_BYTES = 16 * 1024 * 1024;
// 一覧で返る件数に合わせる。これを超えると設定画面から見えず解除もできない。
const MAX_AUTHORIZED_APPS_PER_USER = 200;
const runApproveSerialized = createKeyedLock();
const OFFICIAL_LOGIN_APP_ID = 'nyaitter_client_login';
const OFFICIAL_LOGIN_API_TOKEN = 'nyaitter_login_token';

function isLoopbackHost(hostname) {
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(String(hostname || '').toLowerCase());
}

function originOf(value) {
  const raw = String(value || '').trim();
  if (!raw) return null;
  try {
    return new URL(raw).origin;
  } catch (_) {
    try {
      return new URL(`https://${raw}`).origin;
    } catch (_) {
      return null;
    }
  }
}

// 公式ログインの戻り先は、公開定数で誰でも作れるリクエストのため、
// このサーバーのクライアント公開URLか、信頼するサーバーのいずれかの
// オリジンでなければならない。未設定の環境ではループバックだけを通す。
function isOfficialLoginRedirectAllowed(redirectUrl) {
  if (isLoopbackHost(redirectUrl.hostname)) return true;
  const allowed = new Set();
  for (const entry of [config.client?.publicUrl, config.federation?.publicUrl]) {
    const origin = originOf(entry);
    if (origin) allowed.add(origin);
  }
  const trusted = config.federation?.trusted_servers;
  for (const entry of Array.isArray(trusted) ? trusted : []) {
    const origin = originOf(entry);
    if (origin) allowed.add(origin);
  }
  return allowed.has(redirectUrl.origin);
}

// なりすまし判定の前に名前を正規化する。不可視文字・結合文字・
// バリエーションセレクタと、先頭末尾の記号類を取り除く。
function normalizeAppNameForBlocklist(name) {
  return String(name || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\p{Cf}\p{Mn}\p{Me}]/gu, '')
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/[\s_-]+/g, '');
}

function redirectAllowedByList(redirectUri, allowlist) {
  return (Array.isArray(allowlist) ? allowlist : []).some((entry) => {
    const allowed = String(entry || '').trim();
    if (!allowed) return false;
    if (allowed.endsWith('/*')) return redirectUri.startsWith(allowed.slice(0, -1));
    if (allowed === redirectUri) return true;
    try {
      return new URL(allowed).origin === new URL(redirectUri).origin
        && new URL(allowed).pathname === '/';
    } catch (_) {
      return false;
    }
  });
}

const STANDARD_SCOPES = {
  [LOGIN_REQUEST]: {
    id: LOGIN_REQUEST,
    name: 'ログイン方法の追加をリクエスト',
    description: 'あなたにログイン方法の追加を依頼できます。追加するには、別途あなたの確認と認証が必要です。',
    sensitive: true,
    defaultRequired: false,
  },
  'profile:read': {
    id: 'profile:read',
    name: '基本情報の閲覧',
    description: 'ユーザー名、アイコン、Nyaitter ID、自己紹介などの基本情報を閲覧します。',
    defaultRequired: true,
  },
  'posts:read': {
    id: 'posts:read',
    name: 'タイムライン・ポストの閲覧',
    description: 'タイムライン、公開ポスト、返信を閲覧します。',
    defaultRequired: false,
  },
  'posts:write': {
    id: 'posts:write',
    name: 'ポストの投稿・リアクション',
    description: 'あなたのアカウントからポストの投稿、返信、いいね、リポスト等を行います。',
    defaultRequired: false,
  },
  'dm:read': {
    id: 'dm:read',
    name: 'ダイレクトメッセージの閲覧',
    description: 'DMメッセージを閲覧します。',
    defaultRequired: false,
  },
  'dm:write': {
    id: 'dm:write',
    name: 'ダイレクトメッセージの送信',
    description: 'あなたのアカウントからDMメッセージを送信します。',
    defaultRequired: false,
  },
  'notifications:read': {
    id: 'notifications:read',
    name: '通知の閲覧',
    description: '通知一覧を確認します。',
    defaultRequired: false,
  },
  'notifications:write': {
    id: 'notifications:write',
    name: '通知の送信',
    description: 'あなたのアカウントから通知を送信します。',
    defaultRequired: false,
  },
  'users:read': {
    id: 'users:read',
    name: 'ユーザーの閲覧',
    description: 'ユーザーの検索やフォロー関係を閲覧します。',
    defaultRequired: false,
  },
  'users:write': {
    id: 'users:write',
    name: 'フォロー・ブロックの変更',
    description: 'あなたのアカウントからユーザーのフォローやブロックを変更します。',
    defaultRequired: false,
  },
  'groups:read': {
    id: 'groups:read',
    name: 'グループの閲覧',
    description: 'グループとそのメンバーを閲覧します。',
    defaultRequired: false,
  },
  'groups:write': {
    id: 'groups:write',
    name: 'グループの変更',
    description: 'あなたのアカウントからグループの作成・編集・参加・脱退、メンバーの招待や参加申請への対応を行います。',
    defaultRequired: false,
  },
  'hub:read': {
    id: 'hub:read',
    name: 'NyaitterHub の閲覧',
    description: 'NyaitterHub のカスタム絵文字やテーマを閲覧します。',
    defaultRequired: false,
  },
  'hub:write': {
    id: 'hub:write',
    name: 'NyaitterHub への公開・変更',
    description: 'あなたのアカウントからカスタム絵文字やテーマの公開・編集・いいねを行います。',
    defaultRequired: false,
  },
  'notes:read': {
    id: 'notes:read',
    name: 'コミュニティノートの閲覧',
    description: 'コミュニティノートを閲覧します。',
    defaultRequired: false,
  },
  'notes:write': {
    id: 'notes:write',
    name: 'コミュニティノートの作成・評価',
    description: 'あなたのアカウントからコミュニティノートの作成と評価を行います。',
    defaultRequired: false,
  },
  'spaces:read': {
    id: 'spaces:read',
    name: 'スペース・ステージの閲覧',
    description: 'スペース、チャンネル、ステージを閲覧します。',
    defaultRequired: false,
  },
  'spaces:write': {
    id: 'spaces:write',
    name: 'スペース・ステージの変更',
    description: 'あなたのアカウントからスペースやステージの作成・編集・参加を行います。',
    defaultRequired: false,
  },
  'spaces:use': {
    id: 'spaces:use',
    name: 'スペース・通話の利用',
    description: 'あなたのアカウントからスペースの通話やステージに参加します。',
    defaultRequired: false,
  },
  'verification:read': {
    id: 'verification:read',
    name: '認証申請の閲覧',
    description: 'あなたの認証申請の状態を閲覧します。',
    defaultRequired: false,
  },
  'verification:write': {
    id: 'verification:write',
    name: '認証申請の送信',
    description: 'あなたのアカウントから認証申請を送信します。',
    defaultRequired: false,
  },
  'imposters:manage': {
    id: 'imposters:manage',
    name: 'インポスターの管理',
    description: 'あなたのアカウントのインポスターを一覧・作成・切替・削除し、共同運用者を管理します。',
    defaultRequired: false,
  },
  'connect:use': {
    id: 'connect:use',
    name: 'NyaitterConnect の利用',
    description: '外部アプリからインスタンスの作成・参加と、参加者同士の接続の仲介を利用します。',
    defaultRequired: false,
  },
  'storage:access': {
    id: 'storage:access',
    name: 'ストレージへのアクセス',
    description: 'あなたのストレージにファイルやプロジェクトを保存し、閲覧・更新・削除します。',
    defaultRequired: false,
  },
  'continuous_access': {
    id: 'continuous_access',
    name: '継続してアカウントにアクセス',
    description: 'アプリケーションがバックグラウンド等で継続してAPIにアクセスするための専用トークンを発行します。',
    defaultRequired: false,
  },
};

// 別名スコープも同一の定義を共有する。
STANDARD_SCOPES['offline_access'] = { ...STANDARD_SCOPES['continuous_access'], id: 'offline_access' };
STANDARD_SCOPES['read:profile'] = { ...STANDARD_SCOPES['profile:read'], id: 'read:profile' };
STANDARD_SCOPES['read:posts'] = { ...STANDARD_SCOPES['posts:read'], id: 'read:posts' };
STANDARD_SCOPES['write:posts'] = { ...STANDARD_SCOPES['posts:write'], id: 'write:posts' };
STANDARD_SCOPES['read:dm'] = { ...STANDARD_SCOPES['dm:read'], id: 'read:dm' };
STANDARD_SCOPES['write:dm'] = { ...STANDARD_SCOPES['dm:write'], id: 'write:dm' };
STANDARD_SCOPES['read:notifications'] = { ...STANDARD_SCOPES['notifications:read'], id: 'read:notifications' };
STANDARD_SCOPES['write:notifications'] = { ...STANDARD_SCOPES['notifications:write'], id: 'write:notifications' };
STANDARD_SCOPES['read:users'] = { ...STANDARD_SCOPES['users:read'], id: 'read:users' };
STANDARD_SCOPES['write:users'] = { ...STANDARD_SCOPES['users:write'], id: 'write:users' };
STANDARD_SCOPES['read:groups'] = { ...STANDARD_SCOPES['groups:read'], id: 'read:groups' };
STANDARD_SCOPES['write:groups'] = { ...STANDARD_SCOPES['groups:write'], id: 'write:groups' };
STANDARD_SCOPES['read:hub'] = { ...STANDARD_SCOPES['hub:read'], id: 'read:hub' };
STANDARD_SCOPES['write:hub'] = { ...STANDARD_SCOPES['hub:write'], id: 'write:hub' };
STANDARD_SCOPES['read:notes'] = { ...STANDARD_SCOPES['notes:read'], id: 'read:notes' };
STANDARD_SCOPES['write:notes'] = { ...STANDARD_SCOPES['notes:write'], id: 'write:notes' };
STANDARD_SCOPES['read:spaces'] = { ...STANDARD_SCOPES['spaces:read'], id: 'read:spaces' };
STANDARD_SCOPES['write:spaces'] = { ...STANDARD_SCOPES['spaces:write'], id: 'write:spaces' };
STANDARD_SCOPES['read:verification'] = { ...STANDARD_SCOPES['verification:read'], id: 'read:verification' };
STANDARD_SCOPES['write:verification'] = { ...STANDARD_SCOPES['verification:write'], id: 'write:verification' };

class NyaitterAuthManager {
  constructor({ dbAdapter = null } = {}) {
    this.db = dbAdapter;
  }

  // Static stores synchronized across detached processes via pending store file
  static pendingRequests = new Map(); // requestId -> requestData
  static pendingCodes = new Map(); // code -> approvedData

  static _pendingStoreKey = null;

  static _pendingStoreFile() {
    return PENDING_STORE_FILE;
  }

  static _pendingStoreFileKey() {
    try {
      const stat = fs.statSync(NyaitterAuthManager._pendingStoreFile(), { bigint: true });
      return `${stat.ino}:${stat.mtimeNs}:${stat.size}`;
    } catch (_) {
      return null;
    }
  }

  static _loadPendingStore() {
    try {
      // 未認証で届く経路からも呼ばれるため、ファイルが変わっていない間は
      // 同期読み込みと解析を繰り返さない。別プロセスの保存は鍵の変化で取り込む。
      const fileKey = NyaitterAuthManager._pendingStoreFileKey();
      if (!fileKey) {
        NyaitterAuthManager._pendingStoreKey = null;
        return;
      }
      if (fileKey === NyaitterAuthManager._pendingStoreKey) return;
      NyaitterAuthManager._pendingStoreKey = fileKey;
      if (Number(fileKey.split(':')[2]) > MAX_PENDING_STORE_BYTES) return;
      const raw = fs.readFileSync(NyaitterAuthManager._pendingStoreFile(), 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object') {
        const now = Date.now();
        if (Array.isArray(parsed.requests)) {
          for (const r of parsed.requests) {
            if (!r || !r.requestId || !(r.expiresAt > now)) continue;
            if (NyaitterAuthManager.pendingRequests.size >= MAX_PENDING_REQUESTS
              && !NyaitterAuthManager.pendingRequests.has(r.requestId)) continue;
            NyaitterAuthManager.pendingRequests.set(r.requestId, r);
          }
        }
        if (Array.isArray(parsed.codes)) {
          for (const c of parsed.codes) {
            if (!c || !c.code || !(c.expiresAt > now)) continue;
            if (NyaitterAuthManager.pendingCodes.size >= MAX_PENDING_CODES
              && !NyaitterAuthManager.pendingCodes.has(c.code)) continue;
            NyaitterAuthManager.pendingCodes.set(c.code, c);
          }
        }
      }
    } catch (_) {
      // 保存済みストアを読み込めない場合は空の状態で開始する。
    }
  }

  static _savePendingStore() {
    try {
      const file = NyaitterAuthManager._pendingStoreFile();
      const dir = path.dirname(file);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      const data = {
        requests: Array.from(NyaitterAuthManager.pendingRequests.values()),
        codes: Array.from(NyaitterAuthManager.pendingCodes.values()),
      };
      fs.writeFileSync(file, JSON.stringify(data), { encoding: 'utf8', mode: 0o600 });
      fs.chmodSync(file, 0o600);
      NyaitterAuthManager._pendingStoreKey = NyaitterAuthManager._pendingStoreFileKey();
    } catch (_) {
      // ストアを保存できない環境でもリクエスト処理は継続する。
    }
  }

  static _sweepExpired() {
    NyaitterAuthManager._loadPendingStore();
    const now = Date.now();
    let changed = false;
    for (const [key, value] of NyaitterAuthManager.pendingRequests.entries()) {
      if (value.expiresAt <= now) {
        NyaitterAuthManager.pendingRequests.delete(key);
        changed = true;
      }
    }
    for (const [key, value] of NyaitterAuthManager.pendingCodes.entries()) {
      if (value.expiresAt <= now) {
        NyaitterAuthManager.pendingCodes.delete(key);
        changed = true;
      }
    }
    if (changed) NyaitterAuthManager._savePendingStore();
  }

  static getStandardScopes() { return Object.fromEntries(Object.entries(STANDARD_SCOPES).map(([key,value])=>[key,{...value}])); }

  static computeAppTokenHash(appId, apiToken) {
    return crypto.createHash('sha256').update(`${appId}:${apiToken}`).digest('hex');
  }

  normalizeRequestedScopes(scopes) {
    if (Array.isArray(scopes) && scopes.length > MAX_SCAN) {
      const err = new Error('スコープが多すぎます。');
      err.status = 400;
      throw err;
    }
    if (!Array.isArray(scopes) || scopes.length === 0) {
      return [
        { ...STANDARD_SCOPES['profile:read'], required: true },
        { ...STANDARD_SCOPES['posts:read'], required: false },
        { ...STANDARD_SCOPES['posts:write'], required: false },
        { ...STANDARD_SCOPES['continuous_access'], required: false },
      ];
    }

    const normalized = [];
    const seen = new Set();

    for (const item of scopes) {
      let scopeId = '';
      if (typeof item === 'string') {
        scopeId = item.trim();
      } else if (item && typeof item === 'object') {
        scopeId = String(item.scope || item.id || '').trim();
      }

      if (!scopeId || seen.has(scopeId)) continue;
      // 名前・説明・必須かどうかはサーバー側の定義だけを使い、定義にないスコープは受け付けない。
      const std = Object.hasOwn(STANDARD_SCOPES, scopeId) ? STANDARD_SCOPES[scopeId] : null;
      if (!std) {
        const err = new Error('利用できないスコープが含まれています。');
        err.status = 400;
        throw err;
      }
      seen.add(scopeId);

      normalized.push({
        scope: scopeId,
        name: std.name,
        description: std.description || '',
        required: Boolean(std.defaultRequired),
        ...(std.sensitive ? { sensitive: true } : {}),
      });
    }

    return normalized;
  }

  async createAuthorizationRequest(params = {}, req = null, options = {}) {
    NyaitterAuthManager._sweepExpired();

    const appId = String(params.app_id || params.appId || params.client_id || '').trim();
    const apiToken = String(params.api_token || params.apiToken || params.client_secret || '').trim();
    let name = String(params.name || params.app_name || params.appName || '').trim();
    let iconUrl = params.icon_url || params.iconUrl || params.app_icon_url || null;
    const redirectUri = String(params.redirect_uri || params.redirectUri || '').trim();
    const state = params.state ? String(params.state) : null;
    const rawScopes = params.scopes || params.permissions || [];

    if (!appId) {
      const err = new Error('アプリケーションID (app_id) が必要です。');
      err.status = 400;
      throw err;
    }
    // extension: は拡張キー経由の連携だけが使う予約の接頭辞で、公開経路からは名乗れない。
    if (appId.startsWith(OAUTH_APP_PREFIX) || (appId.startsWith('extension:') && !options.allowExtensionAppId)) {
      const err = new Error('このアプリケーションIDは利用できません。');
      err.status = 403;
      throw err;
    }
    if (!apiToken) {
      const err = new Error('アプリケーションのAPIトークン (api_token) が必要です。');
      err.status = 400;
      throw err;
    }
    if (!name) {
      const err = new Error('アプリケーション名 (name) が必要です。');
      err.status = 400;
      throw err;
    }
    if (!redirectUri) {
      const err = new Error('リダイレクト先URL (redirect_uri) が必要です。');
      err.status = 400;
      throw err;
    }

    // 保存される項目は長さを区切る。未認証で作れるリクエストが保存先を
    // 膨らませ続けないようにする。
    const fieldLimits = [
      [appId, 128, 'アプリケーションID (app_id)'],
      [apiToken, 512, 'アプリケーションのAPIトークン (api_token)'],
      [name, 100, 'アプリケーション名 (name)'],
      [iconUrl ? String(iconUrl) : '', 2048, 'アイコンURL (icon_url)'],
      [redirectUri, 2048, 'リダイレクト先URL (redirect_uri)'],
      [state || '', 512, 'state'],
    ];
    for (const [value, limit, label] of fieldLimits) {
      if (value.length > limit) {
        const err = new Error(`${label} が長すぎます。`);
        err.status = 400;
        throw err;
      }
    }

    let redirectUrl;
    try {
      redirectUrl = new URL(redirectUri);
    } catch (_) {
      const err = new Error('リダイレクト先URL (redirect_uri) の形式が無効です。');
      err.status = 400;
      throw err;
    }
    // 承認後にクライアントがこのURLへ遷移するため、http(s) 以外の
    // スキームや認証情報付きURLは受け付けない。
    if (!['http:', 'https:'].includes(redirectUrl.protocol) || redirectUrl.username || redirectUrl.password) {
      const err = new Error('リダイレクト先URL (redirect_uri) の形式が無効です。');
      err.status = 400;
      throw err;
    }
    if (redirectUrl.protocol === 'http:' && !isLoopbackHost(redirectUrl.hostname)) {
      const err = new Error('リダイレクト先URLは https で指定してください。');
      err.status = 400;
      throw err;
    }
    const codeChallenge = String(params.code_challenge || params.codeChallenge || '').trim();
    const codeChallengeMethod = String(params.code_challenge_method || params.codeChallengeMethod || '').trim();
    if (codeChallenge && (codeChallengeMethod !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(codeChallenge))) {
      const err = new Error('code_challenge が正しくありません。');
      err.status = 400;
      throw err;
    }
    if (NyaitterAuthManager.pendingRequests.size >= MAX_PENDING_REQUESTS) {
      const err = new Error('認証リクエストが多すぎます。しばらく待ってから再度お試しください。');
      err.status = 429;
      throw err;
    }

    const appTokenHash = NyaitterAuthManager.computeAppTokenHash(appId, apiToken);
    const scopes = this.normalizeRequestedScopes(rawScopes);

    const authConfig = config.auth?.nyaitterAuth || {};
    if (appId === OFFICIAL_LOGIN_APP_ID) {
      const scopeIds = scopes.map((scope) => scope.scope);
      const hash = redirectUrl.hash || '';
      if (apiToken !== OFFICIAL_LOGIN_API_TOKEN
        || !scopeIds.every((scope) => ['profile:read', 'read:profile'].includes(scope))
        || !(hash === '#login-callback' || hash.startsWith('#login-callback?'))
        || !isOfficialLoginRedirectAllowed(redirectUrl)) {
        const err = new Error('このアプリケーションIDは利用できません。');
        err.status = 403;
        throw err;
      }
      name = 'Nyaitter Client';
      iconUrl = null;
    } else {
      const normalizedName = normalizeAppNameForBlocklist(name);
      if (['nyaitterclient', 'nyaitterofficial', 'nyaitter'].includes(normalizedName)) {
        const err = new Error('このアプリケーション名は利用できません。');
        err.status = 403;
        throw err;
      }
      const registeredClients = Array.isArray(authConfig.registeredClients)
        ? authConfig.registeredClients : [];
      const registered = registeredClients.find((client) => (
        String(client?.appId || client?.app_id || '') === appId
      ));
      if (registered || authConfig.requireRegisteredClients) {
        const registeredHash = String(registered?.apiTokenHash || registered?.api_token_hash || '');
        const registeredRedirects = registered?.redirectUris || registered?.redirect_uris || [];
        if (!registered || registeredHash !== appTokenHash
          || !redirectAllowedByList(redirectUri, registeredRedirects)) {
          const err = new Error('このアプリケーションは登録されていません。');
          err.status = 403;
          throw err;
        }
        if (registered.name) name = String(registered.name);
        if (registered.iconUrl || registered.icon_url) iconUrl = registered.iconUrl || registered.icon_url;
      }
      const redirectAllowlist = Array.isArray(authConfig.redirectAllowlist)
        ? authConfig.redirectAllowlist : [];
      if (redirectAllowlist.length > 0 && !redirectAllowedByList(redirectUri, redirectAllowlist)) {
        const err = new Error('このリダイレクト先URLは許可されていません。');
        err.status = 403;
        throw err;
      }
    }
    let publisher;
    if (scopes.some(s => s.sensitive)) {
      const registered = registeredPublisher(config, appId, appTokenHash, redirectUri);
      if (!registered || !scopes.some(s => s.scope === 'continuous_access')) denyConfirmation();
      publisher = registered.publisher;
      name = registered.name;
      iconUrl = registered.icon;
    }
    const requestId = 'req_' + crypto.randomBytes(24).toString('hex');
    const expiresAt = Date.now() + 15 * 60 * 1000; // 15 minutes TTL

    const requestData = {
      requestId,
      appId,
      appTokenHash,
      name,
      iconUrl: iconUrl ? String(iconUrl) : null,
      redirectUri,
      scopes,
      publisher,
      state,
      codeChallenge: codeChallenge || null,
      boundUserId: null,
      createdAt: Date.now(),
      expiresAt,
    };

    NyaitterAuthManager._loadPendingStore();
    // 読み込みで他プロセス分が増えた場合も上限を超えて積まない。
    if (NyaitterAuthManager.pendingRequests.size >= MAX_PENDING_REQUESTS) {
      const err = new Error('認証リクエストが多すぎます。しばらく待ってから再度お試しください。');
      err.status = 429;
      throw err;
    }
    NyaitterAuthManager.pendingRequests.set(requestId, requestData);
    NyaitterAuthManager._savePendingStore();

    const baseUrl = req ? getPublicUrl(req) : (config.federation?.publicUrl || 'http://localhost:3000');
    const normalizedBaseUrl = baseUrl.replace(/\/+$/, '');
    const authUrl = `${normalizedBaseUrl}/#nyaitter-auth?request_id=${encodeURIComponent(requestId)}`;

    return {
      success: true,
      request_id: requestId,
      auth_url: authUrl,
      expires_at: new Date(expiresAt).toISOString(),
    };
  }

  async getAuthorizationRequest(requestId, currentUserId = null, db = this.db) {
    NyaitterAuthManager._sweepExpired();

    const requestData = NyaitterAuthManager.pendingRequests.get(String(requestId));
    if (!requestData || requestData.expiresAt <= Date.now()) {
      const err = new Error('認証リクエストが見つからないか、有効期限が切れています。');
      err.status = 404;
      err.code = 'request_not_found';
      throw err;
    }

    if (currentUserId) {
      if (requestData.boundUserId && Number(requestData.boundUserId) !== Number(currentUserId)) {
        const err = new Error('認証リクエストが見つからないか、有効期限が切れています。');
        err.status = 404;
        err.code = 'request_not_found';
        throw err;
      }
      if (!requestData.boundUserId) {
        requestData.boundUserId = Number(currentUserId);
        NyaitterAuthManager._savePendingStore();
      }
    }

    let alreadyAuthorized = false;
    let existingScopes = [];

    if (currentUserId && db && typeof db.getAuthorizedAppByUserAndAppToken === 'function') {
      try {
        const existing = await db.getAuthorizedAppByUserAndAppToken(currentUserId, requestData.appId, requestData.appTokenHash);
        if (existing) {
          alreadyAuthorized = true;
          existingScopes = Array.isArray(existing.scopes) ? existing.scopes : [];
        }
      } catch (e) {
        console.warn('[nyaitter-auth] Failed to check existing authorized app:', e.message);
      }
    }

    // 権限の変更・追加差分の計算
    const requestedScopes = Array.isArray(requestData.scopes) ? requestData.scopes : [];
    const newScopes = alreadyAuthorized
      ? requestedScopes.filter((s) => !existingScopes.includes(s.scope))
      : requestedScopes;
    const hasScopeChanges = alreadyAuthorized && newScopes.length > 0;
    const sensitive = requestedScopes.some(s => s.scope === LOGIN_REQUEST);
    const canPassThrough = alreadyAuthorized && newScopes.length === 0 && !sensitive;

    return {
      request_id: requestData.requestId,
      app_id: requestData.appId,
      application_id: requestData.appTokenHash,
      name: requestData.name,
      icon_url: requestData.iconUrl,
      redirect_uri: requestData.redirectUri,
      scopes: requestData.scopes,
      ...(sensitive ? { publisher: requestData.publisher, sensitive_warning: SENSITIVE_WARNING } : {}),
      state: requestData.state,
      already_authorized: alreadyAuthorized,
      existing_scopes: existingScopes,
      has_scope_changes: hasScopeChanges,
      new_scopes: newScopes,
      can_pass_through: canPassThrough,
      expires_at: new Date(requestData.expiresAt).toISOString(),
    };
  }

  async checkUserGrant(userId, appId, appTokenHash, db = this.db) {
    if (!userId || !appId || !db || typeof db.getAuthorizedAppByUserAndAppToken !== 'function') {
      return { granted: false, scopes: [] };
    }
    try {
      const existing = await db.getAuthorizedAppByUserAndAppToken(userId, appId, appTokenHash);
      if (existing) {
        return {
          granted: true,
          scopes: Array.isArray(existing.scopes) ? existing.scopes : [],
          app_id: existing.app_id || appId,
          name: existing.name || '',
          authorized_at: existing.authorized_at || existing.created_at || null,
        };
      }
    } catch (e) {
      console.warn('[nyaitter-auth] Failed to checkUserGrant:', e.message);
    }
    return { granted: false, scopes: [] };
  }

  async approveAuthorization(requestId, userId, grantedScopes = [], db = this.db, confirmed = []) {
    return runApproveSerialized(String(userId), () => this._approveAuthorization(requestId, userId, grantedScopes, db, confirmed));
  }

  async _approveAuthorization(requestId, userId, grantedScopes = [], db = this.db, confirmed = []) {
    NyaitterAuthManager._sweepExpired();

    const requestData = NyaitterAuthManager.pendingRequests.get(String(requestId));
    if (!requestData || requestData.expiresAt <= Date.now()) {
      const err = new Error('認証リクエストが見つからないか、有効期限が切れています。');
      err.status = 404;
      throw err;
    }

    if (!userId) {
      const err = new Error('認証を完了するにはログインが必要です。');
      err.status = 401;
      throw err;
    }
    if (requestData.boundUserId && Number(requestData.boundUserId) !== Number(userId)) {
      const err = new Error('認証リクエストが見つからないか、有効期限が切れています。');
      err.status = 404;
      throw err;
    }

    const requestedScopes = (requestData.scopes || [])
      .filter((s) => s && Object.hasOwn(STANDARD_SCOPES, s.scope));
    const requestedScopeIds = new Set(requestedScopes.map((s) => s.scope));
    if (Array.isArray(grantedScopes) && grantedScopes.length > MAX_SCAN) {
      const err = new Error('スコープが多すぎます。');
      err.status = 400;
      throw err;
    }
    const grantedSet = new Set(
      (Array.isArray(grantedScopes) ? grantedScopes : []).filter((s) => requestedScopeIds.has(s)),
    );

    if (grantedSet.has(LOGIN_REQUEST)) {
      const registered = registeredPublisher(config, requestData.appId, requestData.appTokenHash, requestData.redirectUri);
      if (!registered || registered.publisher !== requestData.publisher || registered.name !== requestData.name ||
          !grantedSet.has('continuous_access')) denyConfirmation();
      requireConfirmation(confirmed);
    }

    // Ensure all required scopes are granted
    for (const s of requestedScopes) {
      if (STANDARD_SCOPES[s.scope].defaultRequired && !grantedSet.has(s.scope)) {
        grantedSet.add(s.scope); // Auto-include required scope
      }
    }

    const finalGrantedScopes = Array.from(grantedSet);
    const hasContinuousAccess = finalGrantedScopes.includes('continuous_access') || finalGrantedScopes.includes('offline_access');

    let accessTokenId = null;
    let accessTokenHash = null;
    let fullAccessToken = null;

    if (hasContinuousAccess) {
      accessTokenId = crypto.randomBytes(16).toString('hex');
      const rawAccessToken = crypto.randomBytes(32).toString('hex');
      accessTokenHash = crypto.createHash('sha256').update(rawAccessToken).digest('hex');
      fullAccessToken = `nyauth_${accessTokenId}_${rawAccessToken}`;
    }

    if (NyaitterAuthManager.pendingCodes.size >= MAX_PENDING_CODES) {
      const err = new Error('認証リクエストが多すぎます。しばらく待ってから再度お試しください。');
      err.status = 429;
      throw err;
    }

    // 新規の連携だけ総量を確認する。既存アプリの再承認は件数を増やさない。
    if (db && typeof db.createAuthorizedApp === 'function'
      && typeof db.getAuthorizedAppByUserAndAppToken === 'function'
      && typeof db.getUserAuthorizedApps === 'function') {
      const existingApp = await db.getAuthorizedAppByUserAndAppToken(userId, requestData.appId, requestData.appTokenHash);
      if (!existingApp) {
        const authorizedApps = await db.getUserAuthorizedApps(userId);
        if (Array.isArray(authorizedApps) && authorizedApps.length >= MAX_AUTHORIZED_APPS_PER_USER) {
          const err = new Error(`連携アプリは最大${MAX_AUTHORIZED_APPS_PER_USER}件までです。不要な連携を解除してください。`);
          err.status = 400;
          throw err;
        }
      }
    }

    // Upsert into authorized_apps table
    if (db && typeof db.createAuthorizedApp === 'function') {
      await db.createAuthorizedApp(
        userId,
        requestData.appId,
        requestData.appTokenHash,
        requestData.name,
        requestData.iconUrl,
        finalGrantedScopes,
        accessTokenId,
        accessTokenHash,
      );
    }

    // 承認ユーザーのスナップショット情報取得
    let userSnapshot = null;
    if (db && typeof db.getUserById === 'function') {
      try {
        const u = await db.getUserById(userId);
        if (u) {
          userSnapshot = {
            id: u.id,
            username: u.username,
            name: u.name,
            admin: u.admin === true,
            icon_url: u.icon_url || null,
          };
        }
      } catch (_) {
        // ユーザー情報を取得できなければスナップショット無しで続行する。
      }
    }

    // Generate temporary one-time authorization code
    const code = 'authcode_' + crypto.randomBytes(32).toString('hex');
    const codeExpiresAt = Date.now() + 5 * 60 * 1000; // 5 minutes TTL

    NyaitterAuthManager._loadPendingStore();
    if (NyaitterAuthManager.pendingCodes.size >= MAX_PENDING_CODES) {
      const err = new Error('認証リクエストが多すぎます。しばらく待ってから再度お試しください。');
      err.status = 429;
      throw err;
    }
    NyaitterAuthManager.pendingCodes.set(code, {
      code,
      requestId: requestData.requestId,
      appId: requestData.appId,
      appTokenHash: requestData.appTokenHash,
      userId: Number(userId),
      user: userSnapshot,
      grantedScopes: finalGrantedScopes,
      codeChallenge: requestData.codeChallenge || null,
      accessToken: fullAccessToken,
      createdAt: Date.now(),
      expiresAt: codeExpiresAt,
    });

    // Remove pending request
    NyaitterAuthManager.pendingRequests.delete(requestId);
    NyaitterAuthManager._savePendingStore();

    // Build redirect URI
    const targetUrl = new URL(requestData.redirectUri);
    targetUrl.searchParams.set('token', code);
    targetUrl.searchParams.set('code', code);
    if (requestData.state) {
      targetUrl.searchParams.set('state', requestData.state);
    }

    return {
      success: true,
      redirect_uri: targetUrl.toString(),
      code,
    };
  }

  async denyAuthorization(requestId, userId = null) {
    NyaitterAuthManager._sweepExpired();

    const requestData = NyaitterAuthManager.pendingRequests.get(String(requestId));
    if (!requestData) {
      const err = new Error('認証リクエストが見つかりません。');
      err.status = 404;
      throw err;
    }

    if (userId != null) {
      if (requestData.boundUserId && Number(requestData.boundUserId) !== Number(userId)) {
        const err = new Error('認証リクエストが見つかりません。');
        err.status = 404;
        throw err;
      }
      if (!requestData.boundUserId) {
        requestData.boundUserId = Number(userId);
      }
    }

    NyaitterAuthManager.pendingRequests.delete(requestId);
    NyaitterAuthManager._savePendingStore();

    const targetUrl = new URL(requestData.redirectUri);
    targetUrl.searchParams.set('error', 'access_denied');
    targetUrl.searchParams.set('error_description', 'ユーザーによってアクセスが拒否されました。');
    if (requestData.state) {
      targetUrl.searchParams.set('state', requestData.state);
    }

    return {
      success: true,
      redirect_uri: targetUrl.toString(),
    };
  }

  async exchangeCodeForToken(params = {}, db = this.db) {
    NyaitterAuthManager._sweepExpired();

    const appId = String(params.app_id || params.appId || params.client_id || '').trim();
    const apiToken = String(params.api_token || params.apiToken || params.client_secret || '').trim();
    const code = String(params.code || params.token || '').trim();

    if (!appId || !apiToken) {
      const err = new Error('アプリケーションIDとAPIトークンが必要です。');
      err.status = 400;
      throw err;
    }
    if (!code) {
      const err = new Error('認証コード (token / code) が必要です。');
      err.status = 400;
      throw err;
    }

    const approvedData = NyaitterAuthManager.pendingCodes.get(code);
    if (!approvedData || approvedData.expiresAt <= Date.now()) {
      const err = new Error('認証コードが無効か、有効期限が切れています。');
      err.status = 400;
      err.code = 'invalid_code';
      throw err;
    }

    const appTokenHash = NyaitterAuthManager.computeAppTokenHash(appId, apiToken);
    if (approvedData.appId !== appId || approvedData.appTokenHash !== appTokenHash) {
      const err = new Error('アプリケーションの認証情報が一致しません。');
      err.status = 401;
      err.code = 'invalid_credentials';
      throw err;
    }

    // 拡張の承認済みコードは、失効したキーでは公開経路から交換できない。
    if (appId.startsWith('extension:')) {
      let extension = null;
      try {
        extension = await authenticateKey(apiToken, 'nyaitter-auth');
      } catch (_) {
        extension = null;
      }
      if (!extension || extension.id !== appId.slice('extension:'.length)) {
        const err = new Error('拡張APIキーが無効または失効しています。');
        err.status = 401;
        err.code = 'invalid_credentials';
        throw err;
      }
    }

    if (approvedData.codeChallenge) {
      const verifier = String(params.code_verifier || params.codeVerifier || '');
      const computed = crypto.createHash('sha256').update(verifier).digest('base64url');
      const expected = Buffer.from(approvedData.codeChallenge);
      const actual = Buffer.from(computed);
      if (!verifier || expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) {
        const err = new Error('認証コードの検証に失敗しました。');
        err.status = 400;
        err.code = 'invalid_code_verifier';
        throw err;
      }
    }

    // Consume code (single-use)
    NyaitterAuthManager.pendingCodes.delete(code);
    NyaitterAuthManager._savePendingStore();

    let user = null;
    if (db && typeof db.getUserById === 'function') {
      user = await db.getUserById(approvedData.userId);
    }

    if (!user) {
      const err = new Error('ユーザーが見つかりません。');
      err.status = 404;
      throw err;
    }

    const responseData = {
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
      granted_scopes: approvedData.grantedScopes,
    };

    if (approvedData.accessToken) {
      responseData.access_token = approvedData.accessToken;
      responseData.token_type = 'Bearer';
    }

    return responseData;
  }

  async validateAccessToken(token, db = this.db) {
    if (!token || typeof token !== 'string' || !token.startsWith('nyauth_') || !db) {
      return null;
    }

    const withoutPrefix = token.slice('nyauth_'.length);
    const parts = withoutPrefix.split('_');
    if (parts.length !== 2) return null;

    const accessTokenId = parts[0];
    const rawAccessToken = parts[1];
    const tokenHash = crypto.createHash('sha256').update(rawAccessToken).digest('hex');

    if (typeof db.getAuthorizedAppByAccessTokenId !== 'function') return null;

    const record = await db.getAuthorizedAppByAccessTokenId(accessTokenId);
    if (!record || String(record.appId||'').startsWith(OAUTH_APP_PREFIX) || record.accessTokenHash !== tokenHash) return null;

    if (typeof db.updateAuthorizedAppLastUsed === 'function'
      && claimLastUsedWrite(`authorized-app:${record.id}`, record.lastUsedAt)) {
      void db.updateAuthorizedAppLastUsed(record.id).catch(() => {});
    }

    return {
      id: record.id,
      userId: record.userId,
      appId: record.appId,
      appName: record.appName,
      appTokenHash: record.appTokenHash,
      scopes: Array.isArray(record.scopes) ? record.scopes : [],
    };
  }

  async getUserAuthorizedApps(userId, db = this.db) {
    if (!db || typeof db.getUserAuthorizedApps !== 'function') return [];
    const apps = await db.getUserAuthorizedApps(userId);
    return apps.map((app) => ({
      id: app.id,
      app_id: app.appId,
      application_id: app.appTokenHash,
      app_name: app.appName,
      app_icon_url: app.appIconUrl,
      scopes: app.scopes,
      has_continuous_access: Boolean(app.accessTokenId || (String(app.appId||'').startsWith(OAUTH_APP_PREFIX) && app.scopes.some(scope=>['continuous_access','offline_access'].includes(scope)))),
      created_at: app.createdAt,
      last_used_at: app.lastUsedAt,
    }));
  }

  async updateAuthorizedAppScopes(id, userId, newScopes, db = this.db) {
    if (!db || typeof db.getAuthorizedAppById !== 'function' || typeof db.updateAuthorizedAppScopes !== 'function') {
      throw new Error('データベースが連携アプリ更新に対応していません');
    }

    if (Array.isArray(newScopes) && newScopes.length > MAX_SCAN) {
      const err = new Error('スコープが多すぎます。');
      err.status = 400;
      throw err;
    }

    const existing = await db.getAuthorizedAppById(id, userId);
    if (!existing) {
      const err = new Error('連携アプリが見つかりません。');
      err.status = 404;
      throw err;
    }

    // 承認時と同じく、標準スコープとして定義されたものだけを保存する。
    const scopes = [...new Set((Array.isArray(newScopes) ? newScopes : [])
      .filter((scope) => typeof scope === 'string' && Object.hasOwn(STANDARD_SCOPES, scope)))];
    if (String(existing.appId||'').startsWith(OAUTH_APP_PREFIX)) {
      if (typeof db.updateMcpOAuthAppScopes !== 'function') throw new Error('MCP OAuth storage unavailable');
      const updated = await db.updateMcpOAuthAppScopes(id,userId,scopes);
      if (!updated || updated.error) throw Object.assign(new Error('OAuth権限を追加するにはアプリから再認可してください。'),{status:403,code:'consent_required'});
      return {id:updated.id,app_id:updated.appId,application_id:updated.appTokenHash,app_name:updated.appName,app_icon_url:updated.appIconUrl,scopes:updated.scopes,
        has_continuous_access:updated.scopes.some(scope=>['continuous_access','offline_access'].includes(scope)),updated_at:updated.updatedAt};
    }
    const hasContinuousAccess = scopes.includes('continuous_access') || scopes.includes('offline_access');

    if (scopes.includes(LOGIN_REQUEST) &&
        (!existing.scopes?.includes(LOGIN_REQUEST) || !existing.accessTokenId || !scopes.includes('continuous_access'))) {
      denyConfirmation();
    }
    let accessTokenId = existing.accessTokenId;
    let accessTokenHash = existing.accessTokenHash;
    let fullAccessToken = null;

    if (hasContinuousAccess && !accessTokenId) {
      accessTokenId = crypto.randomBytes(16).toString('hex');
      const rawToken = crypto.randomBytes(32).toString('hex');
      accessTokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');
      fullAccessToken = `nyauth_${accessTokenId}_${rawToken}`;
    } else if (!hasContinuousAccess && accessTokenId) {
      accessTokenId = null;
      accessTokenHash = null;
    }

    const updated = await db.updateAuthorizedAppScopes(id, userId, scopes, accessTokenId, accessTokenHash);
    return {
      id: updated.id,
      app_id: updated.appId,
      application_id: updated.appTokenHash,
      app_name: updated.appName,
      app_icon_url: updated.appIconUrl,
      scopes: updated.scopes,
      has_continuous_access: Boolean(updated.accessTokenId),
      updated_at: updated.updatedAt,
      ...(fullAccessToken ? { access_token: fullAccessToken } : {}),
    };
  }

  async revokeAuthorizedApp(id, userId, db = this.db) {
    if (!db || typeof db.deleteAuthorizedApp !== 'function') {
      throw new Error('データベースが連携アプリ削除に対応していません');
    }
    if (!/^[1-9]\d{0,18}$/.test(String(id)) || BigInt(id) > 9223372036854775807n) {
      const err = new Error('連携レコードIDが正しくありません。');
      err.status = 400;
      throw err;
    }
    const record = await db.getAuthorizedAppById(id, userId);
    if (!record) return { success: true };
    await db.deleteAuthorizedApp(record.id, userId);
    // A concurrent DELETE may already have removed the row. Check the resulting
    // state rather than interpreting every adapter's deletion result as boolean.
    if (await db.getAuthorizedAppById(record.id, userId)) {
      throw new Error('連携アプリの削除を完了できませんでした。もう一度お試しください。');
    }
    return { success: true };
  }
}

module.exports = NyaitterAuthManager;
