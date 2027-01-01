const { isUserId, isSystemUserId, parseUserId } = require('./userIds');
const config = require('../config');
const { hasTrustedProxyPeer } = require('./clientIp');
const { selectNyaitterId } = require('./nyaitterId');

const DEFAULT_PORTS = new Map([
  ['http:', '80'],
  ['https:', '443'],
]);

function formatNyaitterId(value) {
  const id = Number(value);
  if (!isUserId(id)) {
    throw new Error('Invalid Nyaitter ID');
  }
  return isSystemUserId(id) ? `#${id}` : `#${String(id).padStart(4, '0')}`;
}

function normalizePublicUrl(value) {
  if (!value || typeof value !== 'string') return null;

  try {
    const parsed = new URL(value.trim());
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password
      || !isSafeHost(parsed.host)) {
      return null;
    }
    // 任意の配信ベース（サブパス）配下でも成立するようパス接頭辞を保持する。
    // 末尾スラッシュとクエリ・ハッシュは落とし、オリジンのみの指定ならオリジンを返す。
    const basePath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${basePath}`;
  } catch (_) {
    return null;
  }
}

function isSafeHost(host) {
  if (typeof host !== 'string' || host.length === 0 || host.length > 255) return false;
  const match = /^(?:\[[0-9A-Fa-f:]+\]|[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.?)(?::(\d{1,5}))?$/.exec(host);
  if (!match) return false;
  if (match[1] !== undefined && (Number(match[1]) < 1 || Number(match[1]) > 65535)) return false;
  try {
    return new URL(`http://${host}`).host.toLowerCase() === host.toLowerCase();
  } catch (_) {
    return false;
  }
}

// 転送プロトコルは信頼できる接続元からのときだけ採用する。
function getRequestProtocol(req) {
  if (hasTrustedProxyPeer(req)) {
    const forwarded = String(req.headers?.['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
    if (forwarded === 'https' || forwarded === 'http') return forwarded;
  }
  if (req?.socket) return req.socket.encrypted ? 'https' : 'http';
  return req?.protocol === 'https' ? 'https' : 'http';
}

function getConfiguredPublicUrl() {
  return normalizePublicUrl(
    config.client?.publicUrl ||
    process.env.NYAITTER_CLIENT_PUBLIC_URL ||
    process.env.NYAITTER_PUBLIC_URL ||
    process.env.PUBLIC_URL ||
    config.federation?.publicUrl
  );
}

function getPublicUrl(req = null) {
  const configured = getConfiguredPublicUrl();

  // 本番は設定済みの正規URLを使い、利用者が送るHostヘッダーで認証コールバックや
  // 共有URLのオリジンが変化しないようにする。
  if (configured) {
    return configured;
  }

  if (req && typeof req.get === 'function') {
    const forwardedHost = hasTrustedProxyPeer(req)
      ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim()
      : '';
    const host = forwardedHost || req.get('host');
    if (isSafeHost(host)) {
      const protocol = getRequestProtocol(req);
      const derived = normalizePublicUrl(`${protocol}://${host}`);
      if (derived) return derived;
    }
  }

  const port = config.server?.port || 3000;
  return `http://localhost:${port}`;
}

function getConfiguredApiPublicUrl() {
  return normalizePublicUrl(
    config.server?.publicUrl ||
    process.env.NYAITTER_API_PUBLIC_URL ||
    process.env.NYAITTER_API_URL
  );
}

function getApiPublicUrl(req = null) {
  return getConfiguredApiPublicUrl() || getPublicUrl(req);
}

// 共有用のリスナーにも /api/oembed があるので、API の公開 URL が
// 未設定のときはフロントエンドではなく共有 URL にディスカバリを向ける。
function getOembedBaseUrl(req = null) {
  return getConfiguredApiPublicUrl() || getShareUrl(req);
}

function attachmentFileUrl(fileId, base) {
  const endpoint = String(config.server?.apiEndpoint || '/').replace(/^\/+|\/+$/g, '');
  return `${String(base || '').replace(/\/+$/, '')}${endpoint ? '/' + endpoint : ''}/uploads/file?file_id=${encodeURIComponent(fileId)}`;
}

function getFrontendUrl(req = null) {
  return normalizePublicUrl(config.frontendUrl) || getPublicUrl(req);
}

function getFrontendRedirectBase() {
  return normalizePublicUrl(config.frontendUrl) || getConfiguredPublicUrl() || '';
}

// A share redirect is not an active document. COOP on the intermediate 302
// prevents WebKit from following links opened in sandbox-inheriting popups.
// Keep COOP on every actual document and API response; only this redirect
// to the configured client omits it. Other security headers stay intact.
function redirectToClient(res, target, base) {
  res.set('Cache-Control', 'private, no-store');
  res.removeHeader('Cross-Origin-Opener-Policy');
  return res.redirect(302, `${base}/#${target}`);
}

function getShareUrl(req = null) {
  const configuredShareUrl =
    config.shareUrl ||
    config.postShareUrl ||
    process.env.SHARE_URL ||
    process.env.POST_SHARE_URL;
  if (configuredShareUrl) {
    const normalized = normalizePublicUrl(configuredShareUrl);
    if (normalized) return normalized;
  }

  const portSetting =
    process.env.SHARE_PORT ||
    process.env.POST_SHARE_PORT ||
    config.sharePort ||
    config.postSharePort;
  if (portSetting) {
    const port = Number(portSetting);
    if (Number.isInteger(port) && port >= 1 && port <= 65535) {
      const publicBase = getPublicUrl(req);
      try {
        const parsed = new URL(publicBase);
        parsed.port = (port === 80 || port === 443) ? '' : String(port);
        return parsed.origin;
      } catch (_) {
        // publicBase が URL として解釈できない場合はポート変更せず、そのまま返す。
      }
    }
  }

  return getPublicUrl(req);
}

// 後方互換: 旧名 getPostShareUrl は共有URLの取得にそのまま使える。
const getPostShareUrl = getShareUrl;

// Express が実際に待ち受ける共有ポート。ゲート有効時、公開ポートは
// ゲート自身が使うため、bind と要求の識別はどちらも内部ポートを使う。
function getShareListenPort() {
  return Number(config.restartGate?.enabled ? config.restartGate.shareInternalPort : config.sharePort) || null;
}

// 共有URL経由のリクエストかどうか。共有ポートが設定されていればポートで判定し、
// なければ共有URLのホストとリクエストのホストが一致するかで判定する。
function isShareRequest(req) {
  if (config.sharePort) {
    return Number(req?.socket?.localPort) === getShareListenPort();
  }
  try {
    const shareHost = new URL(getShareUrl(req)).host;
    const requestHost = String(req?.headers?.host || '');
    return Boolean(shareHost) && shareHost === requestHost;
  } catch (_) {
    return false;
  }
}

// リクエストパスから組み立てたリダイレクト先を同一オリジン内に閉じる。
// 先頭のスラッシュやバックスラッシュが重なると、ブラウザは
// プロトコル相対URLとして別オリジンへ遷移してしまう。
function toLocalRedirectPath(value) {
  const path = String(value || '').replace(/^[\\/]+/, '/');
  if (!path.startsWith('/') || /[\u0000-\u001F\u007F]/.test(path)) return '/';
  return path;
}

function getUserNyaitterId(user) {
	if (!user) return null;
	return formatNyaitterId(selectNyaitterId(user.id, user.auth_provider, user.external_id));
}

// HandleIDは英数字と一部の記号で作る変更可能なID。空白と、URLやメンションの
// 区切りになる文字は使えない。数字だけのIDはNyaitterIDと区別できないため使えない。
const HANDLE_ID_FORBIDDEN = /[\s@#\/\\?&%+="'<>\x60^{}|']/;
function normalizeHandleId(value) {
	if (value === null || value === undefined) return null;
	const handle = String(value).trim();
	return handle === '' ? null : handle;
}
function validateHandleId(value) {
	const handle = normalizeHandleId(value);
	if (handle === null) return null;
	if (handle.length > config.limits.handleIdLength) return `HandleIDは${config.limits.handleIdLength}文字以内で入力してください`;
	if (!/^[\x21-\x7E]+$/.test(handle) || HANDLE_ID_FORBIDDEN.test(handle)) return 'HandleIDに使えない文字が含まれています';
	if (/^-?\d+$/.test(handle)) return '数字だけのHandleIDは使えません';
	return null;
}

async function resolveUserReference(db, value, { fresh = false } = {}) {
  const raw = String(value ?? '').trim().replace(/^@/, '');
  if (/^-?\d+$/.test(raw)) return { userId: parseUserId(raw) ?? NaN, user: null };
  const user = raw && typeof db?.getUserByHandleId === 'function'
    ? await db.getUserByHandleId(raw, { fresh }).catch(() => null)
    : null;
  return { userId: user ? Number(user.id) : NaN, user };
}

async function resolveUserIdValue(db, value) {
  const { userId } = await resolveUserReference(db, value);
  return userId;
}

module.exports = {
  formatNyaitterId,
  getPublicUrl,
  getRequestProtocol,
  getApiPublicUrl,
  getConfiguredApiPublicUrl,
  getOembedBaseUrl,
  attachmentFileUrl,
  getFrontendUrl,
  getFrontendRedirectBase,
  redirectToClient,
  getShareUrl,
  getPostShareUrl,
  getShareListenPort,
  isShareRequest,
  getUserNyaitterId,
  normalizePublicUrl,
  isSafeHost,
  toLocalRedirectPath,
  normalizeHandleId,
  validateHandleId,
  resolveUserReference,
  resolveUserIdValue,
};
