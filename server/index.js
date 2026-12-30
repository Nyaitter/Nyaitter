'use strict';

process.env.AWS_SDK_JS_SUPPRESS_MAINTENANCE_MODE_MESSAGE = '1';
const originalEmitWarning = process.emitWarning ? process.emitWarning.bind(process) : null;
if (originalEmitWarning) {
    process.emitWarning = (warning, ...args) => {
        const name = typeof warning === 'object' ? warning?.name : (typeof args[0] === 'string' ? args[0] : '');
        const message = typeof warning === 'string' ? warning : (warning?.message || '');
        if (name === 'NodeVersionSupportWarning' || message.includes('AWS SDK') || message.includes('upgrade to node')) {
            return;
        }
        return originalEmitWarning(warning, ...args);
    };
}

require('dotenv').config({ path: __dirname + '/.env' });

const path = require('path');
const fs = require('fs');
const http = require('http');
const nodeCrypto = require('crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const config = require('./config');

if (config.server.maintenanceMode) {
    console.warn('[server] メンテナンスモードが有効です。サーバーの起動を拒否しています。解除するまでアクセスを受け付けません。');
    if (process.env.pm_id !== undefined) {
        setInterval(() => {}, 60 * 60 * 1000);
    }
    return;
}

const { createDatabaseAdapter, createStorageAdapter } = require('./adapters');
const DatabaseAdapter = require('./adapters/database/DatabaseAdapter');
const {
    apiCachePolicy,
    csrfProtection,
    flexibleCors,
    connectCors,
    securityHeaders,
    getAuthenticatedPrincipal,
    extractToken,
    isAllowedRealtimeOrigin,
} = require('./middleware/auth');
const {
    requestId,
    applyTrustProxy,
    requestLogger,
    sendRequestError,
    httpCompression,
    compressedStatic,
} = require('./middleware/system');
const { createRateLimiter, generalLimiter, authLimiter, authAttemptLimiter, isAuthAttemptPath, getClientIp } = require('./middleware/rateLimit');
const { APP_RESOURCE_SCOPES, createAppScopeGuard, createAppDenyGuard } = require('./middleware/appScopeGuard');
const healthLimiter = createRateLimiter({ windowMs: 60 * 1000, max: 120 });
const { requireSignedInForBrowsingGet } = require('./middleware/guestBrowsing');
const { normalizePaginationParams } = require('./middleware/pagination');
const { sdkVersionContext } = require('./utils/sdkVersion');
const ByteBoundedCache = require('./utils/byteBoundedCache');
const { createWsUpgradeRateLimiter } = require('./utils/wsUpgradeRateLimit');
const { filterViewablePosts } = require('./utils/postVisibility');
const ConnectionManager = require('./services/realtime/ConnectionManager');
const PushNotificationService = require('./services/PushNotificationService');
const { ModerationReportService } = require('./services/ModerationReportService');
const { configureNotificationDelivery } = require('./services/NotificationDeliveryService');
const { startModerationAssignmentScheduler } = require('./services/ModerationAssignmentScheduler');
const { AutoModerationService } = require('./services/AutoModerationService');
const { TranslationService } = require('./services/TranslationService');
const { DecorationsService } = require('./services/DecorationsService');
const { startPollExpirationScheduler } = require('./services/PollExpirationScheduler');
const { startConnectInstanceSweeper } = require('./services/ConnectInstanceSweeper');
const { startRetentionSweeper } = require('./services/RetentionSweeper');
const { startIdleIdReclamation } = require('./services/IdleIdReclamation');
const { startPostArchiveSweeper } = require('./services/PostArchiveSweeper');
const { startTrustFactorArchiveSweeper } = require('./services/TrustFactorArchiveSweeper');
const { startScheduledPostPublisher } = require('./services/ScheduledPostPublisher');
const { AccountRecoveryService } = require('./services/auth/AccountRecoveryService');
const { startAccountRecoveryScheduler } = require('./services/AccountRecoveryScheduler');
const PostActionQueue = require('./services/PostActionQueue');
const ReadOnlyRequestQueue = require('./services/ReadOnlyRequestQueue');
const PostEventOutbox = require('./services/PostEventOutbox');
const PostKeywordBackfillService = require('./services/PostKeywordBackfillService');
const { startPostExtractionSweep } = require('./services/PostKeywordBackfillService');
const { getPublicUrl, getFrontendUrl, getFrontendRedirectBase, getOembedBaseUrl, getShareUrl, getShareListenPort, isShareRequest, toLocalRedirectPath } = require('./utils/nyaitterAddress');
const { startOperatorControlServer } = require('./utils/operatorControl');
const { getEmbeddedMailServer } = require('./services/mail/EmbeddedMailServer');
const {
    isCrawler,
    generatePostHtml,
    generateGroupHtml,
    generateStageHtml,
    generateUserHtml,
    generateListHtml,
} = require('./services/OgpService');
const {
    getPublicGroup, getPublicStage, parseSharePath, getPublicPostEmbed, findShareUser,
    getPublicUserEmbed, getPublicList, isShareableUser,
} = require('./services/EmbedService');
const { getGuestCallSession, guestClientBanKey } = require('./services/GuestCallSessionService');

let embeddedMailServer = null;

// ── Security Check ─────────────────────────────────────────────────────────────
if (process.env.DEV_BYPASS_AUTH === 'true') {
    const isDevEnv = ['development', 'test'].includes(process.env.NODE_ENV || '');
    console.warn('\n⚠️  WARNING: DEV_BYPASS_AUTH is ENABLED');
    console.warn('     This completely disables authentication verification.');
    console.warn('     NEVER enable this in production or on publicly accessible servers.\n');
    if (!isDevEnv) {
        console.error('❌ FATAL: DEV_BYPASS_AUTH=true requires NODE_ENV=development. Refusing to start.');
        process.exit(1);
    }
}

// ── Server & App Setup ─────────────────────────────────────────────────────────
const app = express();
app.disable('x-powered-by');

const PORT = config.restartGate?.enabled
    ? (config.restartGate.internalPort || 3000)
    : (config.server.port || 3000);
const LISTEN_HOST = config.server.listenHost;
const DISPLAY_HOST = LISTEN_HOST || 'localhost';
const USER_FILES_HOST = config.userFiles.listenHost;
const SHARE_HOST = config.shareListenHost;
const API_ENDPOINT = config.server.apiEndpoint;
const apiPath = (suffix = '') => {
    const normalizedSuffix = String(suffix || '').replace(/^\/+/, '');
    if (API_ENDPOINT === '/') return normalizedSuffix ? `/${normalizedSuffix}` : '/';
    return normalizedSuffix ? `${API_ENDPOINT}/${normalizedSuffix}` : API_ENDPOINT;
};

const httpServer = http.createServer(app);
// Reverse proxy / Keep-Alive optimization (prevents race conditions and socket thrashing)
httpServer.keepAliveTimeout = 65000;
httpServer.headersTimeout = 66000;

let userFilesServer = null;
let userFilesApp = null;
const configuredUploadDir = config.storage?.local?.uploadDir || './uploads';
const uploadsDir = path.isAbsolute(configuredUploadDir)
    ? configuredUploadDir
    : path.resolve(process.cwd(), configuredUploadDir);
const userFilesEndpoint = config.userFiles?.endpoint;
const userFilesPort = config.restartGate?.enabled
    ? (config.restartGate.userFilesInternalPort || null)
    : config.userFiles?.port;
// 専用ポートの配信は、公開先がフルURLのときはそのパス部分で受ける。
const userFilesMountPath = userFilesEndpoint && /^https?:\/\//i.test(userFilesEndpoint)
    ? new URL(userFilesEndpoint).pathname || '/'
    : userFilesEndpoint;
const userFilesStaticOptions = {
    maxAge: '365d',
    etag: true,
    lastModified: true,
    setHeaders: (res, filePath) => {
        const isReportEvidence = String(filePath || '').split(path.sep).includes('moderation-reports');
        res.setHeader('Cache-Control', isReportEvidence
            ? 'private, no-store'
            : 'public, max-age=31536000, immutable');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'; img-src data:; style-src 'unsafe-inline'");
    },
};

// 通常ポートのユーザーファイル配信は、同名のAPIアップロード操作ルートより先に登録する。
// express.staticはGET/HEAD以外を通過させるため、POST /<api>/uploadsはAPIルートが処理する。

// Timeline payloads reference uploaded user icons by their file URL, which
// bypasses the /users/:id/icon endpoint. Serve the same kind of resized
// variant (cap 512px, original file untouched) for the icons/ subpath so
// avatar-heavy pages do not download multi-megabyte originals. Anything
// that is not a resizable still image (GIF/SVG/small/animated) falls
// through to the static handler and is served exactly as before.
const iconUploadVariantCache = new ByteBoundedCache({ maxBytes: 24 * 1024 * 1024, maxEntries: 4096 });
const USE_ORIGINAL_ICON = { buffer: Buffer.alloc(0) };
const pendingIconUploadVariants = new Map();
const ICON_UPLOAD_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif' };

const { runImageGeneration } = require('./utils/imageGenerationGate');

async function buildIconUploadVariant(filePath, contentType) {
  return runImageGeneration(async () => {
    const buffer = await fs.promises.readFile(filePath);
    const sharp = require('sharp');
    const metadata = await sharp(buffer, { limitInputPixels: 40_000_000 }).metadata();
    if (!metadata.width || !metadata.height) return null;
    if (metadata.width <= 512 && metadata.height <= 512) return null;
    if ((metadata.pages || 1) > 1) return null;
    let pipeline = sharp(buffer, { limitInputPixels: 40_000_000 }).resize({ width: 512, height: 512, fit: 'inside', withoutEnlargement: true });
    if (contentType === 'image/jpeg') pipeline = pipeline.jpeg({ quality: 85 });
    else if (contentType === 'image/webp') pipeline = pipeline.webp({ quality: 85 });
    else if (contentType === 'image/avif') pipeline = pipeline.avif({ quality: 70 });
    const variant = await pipeline.toBuffer();
    if (!variant || variant.length >= buffer.length) return null;
    return {
        buffer: variant,
        etag: `"iconup-${require('crypto').createHash('sha256').update(variant).digest('hex').slice(0, 24)}"`,
    };
  });
}

async function resizedIconUpload(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const rel = String(req.path || '').replace(/^\/+/, '');
    if (!rel.startsWith('icons/')) return next();
    const contentType = ICON_UPLOAD_TYPES[path.extname(rel).toLowerCase()];
    if (!contentType) return next();
    const filePath = path.resolve(uploadsDir, rel);
    if (!filePath.startsWith(path.resolve(uploadsDir) + path.sep)) return next();
    try {
        const stat = await fs.promises.stat(filePath);
        if (!stat.isFile()) return next();
        const cacheKey = `${rel}|${stat.dev}|${stat.ino}|${stat.size}|${stat.mtimeMs}|${stat.ctimeMs}`;
        let entry = iconUploadVariantCache.get(cacheKey);
        if (!entry) {
            // 同じアイコンへの同時要求で生成を重ねない。
            let pending = pendingIconUploadVariants.get(cacheKey);
            if (!pending) {
                pending = buildIconUploadVariant(filePath, contentType).then((variant) => {
                    const outcome = variant || USE_ORIGINAL_ICON;
                    iconUploadVariantCache.set(cacheKey, outcome);
                    return outcome;
                });
                pendingIconUploadVariants.set(cacheKey, pending);
                pending.finally(() => {
                    if (pendingIconUploadVariants.get(cacheKey) === pending) {
                        pendingIconUploadVariants.delete(cacheKey);
                    }
                }).catch(() => {});
            }
            entry = await pending;
        }
        if (entry === USE_ORIGINAL_ICON) return next();
        const etag = entry.etag;
        res.setHeader('Cache-Control', 'public, max-age=86400');
        res.setHeader('Content-Type', contentType);
        res.setHeader('ETag', etag);
        if (req.headers['if-none-match'] === etag) {
            res.status(304).end();
            return;
        }
        res.send(entry.buffer);
    } catch (error) {
        return next();
    }
}

if (userFilesEndpoint && !userFilesPort) {
    app.use(userFilesMountPath, require('./routes/uploads').serveLegacyAttachment);
    app.use(userFilesMountPath, resizedIconUpload);
    app.use(userFilesMountPath, express.static(uploadsDir, userFilesStaticOptions));
}

const realtimeConnections = new ConnectionManager();
realtimeConnections.startHeartbeat(30000);
const realtimeServer = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    perMessageDeflate: false,
});
app.locals.realtime = realtimeConnections;
// 生の表示回数の加算が終わったら、その値を購読中へ送る。反応の配信には
// 生の値を載せないため、閲覧での変化はここからのみ届く。
const { setRawImpressionsFlushedListener, averageEngagementCount, flushImpressions } = require('./services/ImpressionService');
setRawImpressionsFlushedListener(async (db, postIds) => {
	const ids = [...new Set((postIds || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 100);
	if (ids.length === 0) return;
	try {
		const metrics = typeof db.getPostMetricsBatch === 'function'
			? await db.getPostMetricsBatch(ids)
			: await Promise.all(ids.map(async (id) => {
				const counts = await db.getImpressionCounts(id);
				return { post_id: id, impression_view_count: counts.view, impression_reaction_count: counts.reaction, impression_detail_count: counts.detail, impression_raw_count: counts.raw };
			}));
		for (const metric of metrics || []) {
			const postId = Number(metric?.post_id ?? metric?.postId);
			if (!Number.isSafeInteger(postId) || postId <= 0) continue;
			const view = Math.max(0, Number(metric.impression_view_count) || 0);
			const reaction = Math.max(0, Number(metric.impression_reaction_count) || 0);
			const detail = Math.max(0, Number(metric.impression_detail_count) || 0);
			const raw = Math.max(0, Number(metric.impression_raw_count) || 0);
			realtimeConnections.publishPostMetrics(postId, {
				impression_count: averageEngagementCount(view, reaction, detail),
				impression_view_count: view,
				impression_reaction_count: reaction,
				impression_detail_count: detail,
				impression_raw_count: raw,
			});
		}
	} catch (_) {
		// 配信の失敗で表示を止めない。
	}
});
const { CallService } = require('./services/CallService');
const calls = new CallService(realtimeConnections, () => app.locals.dbAdapter);
app.locals.calls = calls;

applyTrustProxy(app);

// ── Middleware Pipeline ────────────────────────────────────────────────────────
// API routes parse body and attach tracking headers; static files bypass body parser for low CPU/memory
app.use(httpCompression);
// CORS はボディパーサーより前に置く。JSON 不正や容量超過でパーサーが
// エラーを返した場合も、エラーレスポンスに CORS ヘッダーを残すため。
const mcp = process.env.NYAITTER_MCP_ENABLED === 'true' ? require('./mcp') : null;
const mcpOAuth = mcp ? mcp.oauth.oauthConfig() : null;
const mcpRoutes = mcp ? mcp.bindingRoutes(apiPath,mcpOAuth) : [];
if (mcpOAuth) {
    const { oauthInternal } = require('./mcp/oauthContext');
    const allowed = new Set(['/', mcpOAuth.path, mcpOAuth.metadataPath, mcpOAuth.authMetadataPath,
        mcp.oauth.ROOT_METADATA_PATH,`${mcp.oauth.ROOT_METADATA_PATH}/`,'/oauth/authorize','/oauth/token','/oauth/register','/oauth/revoke']);
    app.use((req,res,next)=>{
        if (!req[oauthInternal] && mcp.oauth.matchesHost(req.headers.host,mcpOAuth) && !allowed.has(req.path)) return res.status(404).end();
        return next();
    });
    mcp.oauth.registerRoutes(app,mcpOAuth);
}
if (mcp) {
    const gate=mcp.createGate(undefined,undefined,mcpOAuth);
    for (const {path,guard} of mcpRoutes) app.all(path,...guard,gate);
}
app.use(connectCors);
app.use(flexibleCors);
// パーサーより前段の接続元単位の上限。不正なボディで弾かれる要求は後段の
// 制限に数えられないため、解析コストだけを狙う洪水をここで止める。
// 後段の全体制限より緩くし、正規の利用が先にここへ当たらないようにする。
const preParseLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: Math.max(1200, (config.rateLimit?.general?.max || 600) * 2),
    keyGenerator: (req) => `ip:${getClientIp(req)}`,
});
app.use(API_ENDPOINT, preParseLimiter);
const separateMcpRoutes = mcpRoutes.filter(route => route.path !== apiPath('/mcp'));
for (const {path,guard} of separateMcpRoutes) app.all(path,...guard,preParseLimiter);
// ルート直下の共有・埋め込み表示も接続元で数える。
const embedLimiter = createRateLimiter({
    windowMs: 60 * 1000,
    max: Math.max(120, config.rateLimit?.general?.max || 600),
    keyGenerator: (req) => `ip:${getClientIp(req)}`,
});
const EMBED_PATH = /^(?:\/(?:page|share))?(?:\/(?:@[^/]+\/)?posts?\/\d+|\/(?:groups?|stages?|spaces?)\/[^/]+|\/(?:users?\/[^/]+|@[^/]+)|\/(?:api\/)?oembed)\/?$|^\/share\/lists?\/[^/]+\/?$/i;
app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (isExplicitSharePath(req) && isUnderApiPrefix(req)) return next();
    if (!EMBED_PATH.test(req.path) && !(req.path === '/' && req.query.post)) return next();
    return embedLimiter(req, res, next);
});
app.use(API_ENDPOINT, express.json({ limit: config.server.jsonBodyLimit }));
app.use(
    API_ENDPOINT,
    express.urlencoded({
        extended: true,
        limit: config.server.jsonBodyLimit,
        parameterLimit: 100,
    }),
);
app.use(API_ENDPOINT, requestId);
app.use(API_ENDPOINT, sdkVersionContext);
app.use(securityHeaders);
app.use(API_ENDPOINT, apiCachePolicy);
app.use(API_ENDPOINT, csrfProtection);
const healthPaths = new Set([apiPath('/health'), apiPath('/ready')]);
const apiRateGuard = (req, res, next) => {
    const requestPath = String(req.originalUrl || req.url || '').split('?', 1)[0].replace(/\/+$/, '') || '/';
    if (healthPaths.has(requestPath)) return next();
    return generalLimiter(req, res, next).catch((error) => {
        console.error('[rateLimit] general limiter error:', error.message);
        if (!res.headersSent) res.status(500).json({ error: 'Internal Server Error' });
    });
};
app.use(API_ENDPOINT, apiRateGuard);
for (const {path,guard} of separateMcpRoutes) app.all(path,...guard,apiRateGuard);
// Bound deep OFFSET requests before they reach SQL-backed listing routes.
app.use(API_ENDPOINT, normalizePaginationParams);
const authAttemptGuard = (options) => (req, res, next) => {
    if (req.method === 'POST' && isAuthAttemptPath(req.path, options)) return authAttemptLimiter(req, res, next);
    return next();
};
app.use(apiPath('/auth'), authAttemptGuard());
app.use(apiPath('/api/auth'), authAttemptGuard());
app.use(apiPath('/nyaitter-auth'), authAttemptGuard({ tokenExchangeOnly: true }));
app.use(apiPath('/api/nyaitter-auth'), authAttemptGuard({ tokenExchangeOnly: true }));
app.use(apiPath('/internal/extensions'), authAttemptGuard({ tokenExchangeOnly: true }));
app.use(apiPath('/api/internal/extensions'), authAttemptGuard({ tokenExchangeOnly: true }));
app.use(apiPath('/auth'), authLimiter);
app.use(API_ENDPOINT, requestLogger);

// API Documentation
if (config.apiDocs?.enabled) {
    const swaggerUi = require('swagger-ui-express');
    const swaggerDocument = require('./swagger-output.json');
    app.use(apiPath('/apidocs'), swaggerUi.serve, swaggerUi.setup(swaggerDocument));
}

// ── WebSocket Realtime Handling ────────────────────────────────────────────────
const wsUpgradeRateLimiter = createWsUpgradeRateLimiter();
// 資格情報がある試行は資格情報ごとに数え、接続元は緩い上限だけを掛ける。
// 前段プロキシ配下で全利用者が同じ接続元に見えても止まらない。
function checkWsUpgradeRateLimit(request, clientIp) {
    const guestToken = String(request.headers.cookie || '').split(';')
        .map((part) => part.trim())
        .find((part) => part.startsWith('nyaitter_stage_guest='))
        ?.slice('nyaitter_stage_guest='.length);
    const credential = extractToken(request) || guestToken;
    if (!credential) return wsUpgradeRateLimiter.check(`ip:${clientIp}`);
    const digest = nodeCrypto.createHash('sha256').update(String(credential)).digest('hex');
    const credentialAllowed = wsUpgradeRateLimiter.check(`cred:${digest.slice(0, 32)}`);
    const ipAllowed = wsUpgradeRateLimiter.check(`ip:${clientIp}`, 1200);
    return credentialAllowed && ipAllowed;
}

function rejectRealtimeUpgrade(socket, status, message) {
    try {
        socket.write(
            `HTTP/1.1 ${status} ${message}\r\n` +
            'Connection: close\r\n' +
            'Content-Length: 0\r\n\r\n',
        );
    } finally {
        socket.destroy();
    }
}

async function handleRealtimeUpgrade(request, socket, head) {
    let parsedUrl;
    try {
        parsedUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    } catch (_) {
        return rejectRealtimeUpgrade(socket, 400, 'Bad Request');
    }
    if (parsedUrl.pathname !== apiPath('/realtime')) {
        return socket.destroy();
    }
    const clientIp = getClientIp(request);
    if (!checkWsUpgradeRateLimit(request, clientIp)) {
        return rejectRealtimeUpgrade(socket, 429, 'Too Many Requests');
    }
    if (!isAllowedRealtimeOrigin(request, PORT)) {
        return rejectRealtimeUpgrade(socket, 403, 'Forbidden');
    }

    const authRequest = { headers: { ...request.headers }, app };
    let principal;
    try {
        principal = await getAuthenticatedPrincipal(authRequest);
    } catch (error) {
        console.warn('[realtime] WebSocket auth failed:', error.message);
        return rejectRealtimeUpgrade(socket, 500, 'Internal Server Error');
    }
    if (!principal) {
        // Stage のゲストは閲覧制限中も使える。ゲストセッションがあるときだけ通す。
        const guestToken = String(request.headers.cookie || '').split(';').map(part => part.trim()).find(part => part.startsWith('nyaitter_stage_guest='))?.slice('nyaitter_stage_guest='.length);
        const guest = getGuestCallSession(guestToken);
        if (!guest) return rejectRealtimeUpgrade(socket, 401, 'Unauthorized');
        principal = { id: guest.guestId, guestStageId: guest.stageId, guest: true, guestRole: guest.role === 'host' ? 'host' : 'audience',
            guestBanKey: guest.clientKey ? guestClientBanKey(guest.stageId, guest.clientKey) : null };
    }
    if (principal.frozen) {
        return rejectRealtimeUpgrade(socket, 403, 'Account frozen');
    }
    if (principal.accountOperation) {
        return rejectRealtimeUpgrade(socket, 423, 'Account maintenance in progress');
    }

    realtimeServer.handleUpgrade(request, socket, head, (webSocket) => {
        realtimeServer.emit('connection', webSocket, request, principal);
    });
}

httpServer.on('upgrade', (request, socket, head) => {
    void handleRealtimeUpgrade(request, socket, head);
});

// スペース・Connect の参加確認は短い TTL でキャッシュする。シグナリングは
// 接続確立時に集中し、毎回 DB を引くとメッセージ数だけ往復が増えるため。
// 参加の取消や削除は該当する経路で即時に無効化する。それ以外の変更の
// 反映は最大でこの TTL 分遅れる。
const RealtimeMembershipCache = require('./utils/RealtimeMembershipCache');
const realtimeMembershipCache = new RealtimeMembershipCache();
const cachedRealtimeLookup = (key, loader) => realtimeMembershipCache.lookup(key, loader);

app.locals.invalidateRealtimeMembership = (key) => {
    realtimeMembershipCache.invalidate(key);
};
app.locals.invalidateRealtimeMembershipByPrefix = (prefix) => {
    realtimeMembershipCache.invalidateByPrefix(prefix);
};

const { createSpaceMessageHandler } = require('./services/realtime/spaceMessageHandler');
const handleRealtimeSpaceMessage = createSpaceMessageHandler({
    getDb: () => app.locals.dbAdapter,
    realtimeConnections,
    cachedLookup: cachedRealtimeLookup,
});

// NyaitterConnect の接続仲介を WebSocket 上で処理する。
// 参加の記録は DB で確認する（メモリ上のロスターだけを信用しない）。
async function handleRealtimeConnectMessage(webSocket, principal, message) {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('connect:')) return;
    const db = app.locals.dbAdapter;
    if (!db) return;
    const userId = principal.id;

    const sendConnectError = (errorMessage) => {
        if (webSocket.readyState === 1) webSocket.send(JSON.stringify({ type: 'connect:error', message: errorMessage }));
    };
    if (principal.tokenType === 'app') {
        const scopes = Array.isArray(principal.scopes) ? principal.scopes : [];
        if (!scopes.includes('connect:use') && !scopes.includes('*')) {
            return sendConnectError('このアプリには NyaitterConnect の利用が許可されていません。');
        }
    }
    const { normalizeConnectInstanceId } = require('./services/ConnectService');
    const instanceId = normalizeConnectInstanceId(message.instanceId);
    if (!instanceId) return sendConnectError('インスタンスIDが正しくありません。');
    const [instance, participant] = await Promise.all([
        cachedRealtimeLookup(`connect-instance:${instanceId}`, () => db.getConnectInstanceById(instanceId).catch(() => null)),
        cachedRealtimeLookup(`connect-participant:${instanceId}:${userId}`, () => db.getConnectParticipant(instanceId, userId).catch(() => null)),
    ]);
    if (!instance) return sendConnectError('インスタンスが見つかりません。');
    if (!participant || participant.role === 'invited') return sendConnectError('このインスタンスに参加している必要があります。');
    const { hasBlockRelationship } = require('./utils/blockRelationship');
    const { canJoinConnectInstance } = require('./services/ConnectService');
    const blockedWith = (otherId) => hasBlockRelationship(db, userId, otherId).catch(() => false);
    // 参加条件はメッセージごとに現在の状態で判定する。
    if (!await canJoinConnectInstance(db, instance, userId, participant).catch(() => false)) {
        realtimeConnections.leaveConnect(userId, instanceId);
        return sendConnectError('このインスタンスに参加している必要があります。');
    }

    if (message.type === 'connect:join') {
        const roster = realtimeConnections.joinConnect(userId, instanceId, webSocket);
        webSocket.send(JSON.stringify({ type: 'connect_roster', instance_id: instanceId, roster }));
        return;
    }

    if (message.type === 'connect:leave') {
        const roster = realtimeConnections.leaveConnect(userId, instanceId);
        webSocket.send(JSON.stringify({ type: 'connect_roster', instance_id: instanceId, roster }));
        return;
    }

    if (message.type === 'connect:signal') {
        const toUserId = Number(message.toUserId);
        if (!Number.isInteger(toUserId) || !message.data) return;
        if (await blockedWith(toUserId)) return sendConnectError('接続先の参加者が見つかりません。');
        const targetParticipant = await db.getConnectParticipant(instanceId, toUserId).catch(() => null);
        if (!targetParticipant || targetParticipant.role === 'invited'
            || !await canJoinConnectInstance(db, instance, toUserId, targetParticipant).catch(() => false)) {
            return sendConnectError('接続先の参加者が見つかりません。');
        }
        const delivered = realtimeConnections.relayConnectSignal(userId, instanceId, toUserId, message.data);
        if (!delivered) sendConnectError('接続先の参加者が見つかりません。');
        return;
    }
}

// リアルタイム反映の購読登録。接続が切れると購読も消える。
async function handleRealtimeSubscriptionMessage(webSocket, userId, message, principal = null) {
    if (!message || typeof message.type !== 'string') return;

    // 連携アプリの購読は、対応する読み取りスコープがある場合だけ受け付ける。
    const appScopes = principal?.tokenType === 'app' && Array.isArray(principal.scopes)
        ? principal.scopes
        : null;
    const hasScope = (scopes) => !appScopes
        || appScopes.includes('*')
        || scopes.some((scope) => appScopes.includes(scope));

    if (message.type === 'posts:subscribe') {
        if (!hasScope(['posts:read', 'read:posts'])) return;
        // 購読は接続者が表示できるポストだけに限る。
        const db = app.locals.dbAdapter;
        const requestedIds = (Array.isArray(message.post_ids) ? message.post_ids : [])
            .map(Number)
            .filter((postId) => Number.isInteger(postId) && postId > 0)
            .slice(0, 500);
        if (!db || typeof db.getPostsByIds !== 'function' || requestedIds.length === 0) {
            realtimeConnections.setPostSubscriptions(userId, webSocket, []);
            return;
        }
        const posts = await db.getPostsByIds(requestedIds).catch(() => []);
        const viewable = await filterViewablePosts(db, posts, userId).catch(() => []);
        realtimeConnections.setPostSubscriptions(userId, webSocket, viewable.map((post) => post.id));
        // 判定と登録の間に権限が変わっていた場合、登録直後に見直して外す。
        for (const post of viewable) {
            await realtimeConnections.revalidatePostSubscriptions(post.id, db).catch(() => 0);
        }
        return;
    }

    if (message.type === 'timeline:subscribe' || message.type === 'timeline:unsubscribe') {
        const stream = typeof message.stream === 'string' ? message.stream : '';
        if (message.type === 'timeline:unsubscribe') {
            realtimeConnections.unsubscribeTimeline(webSocket, stream || null);
            return;
        }
        if (stream === 'following' || stream === 'foryou') {
            if (!hasScope(['posts:read', 'read:posts'])) return;
            realtimeConnections.subscribeTimeline(userId, webSocket, stream);
            return;
        }
        const groupMatch = /^group:(\S+)$/.exec(stream);
        if (groupMatch) {
            if (!hasScope(['groups:read', 'read:groups'])) return;
            const { normalizeGroupId } = require('./services/GroupService');
            const groupId = normalizeGroupId(groupMatch[1]);
            if (!groupId) return;
            const db = app.locals.dbAdapter;
            if (!db) return;
            const group = await db.getGroupById(groupId).catch(() => null);
            if (!group) return;
            const { requireActiveMembership } = require('./services/GroupService');
            try {
                await requireActiveMembership(db, group, userId);
            } catch (_) {
                return;
            }
            realtimeConnections.subscribeTimeline(userId, webSocket, `group:${groupId}`);
            // 判定と登録の間に参加状態が変わっていた場合、登録直後に見直して外す。
            await realtimeConnections.revalidateGroupStreamSubscriptions(groupId, db).catch(() => 0);
        }
        return;
    }
}

realtimeServer.on('connection', (webSocket, _request, principal) => {
    const userId = principal.id;
    if (!principal.guest) realtimeConnections.register(userId, webSocket, principal.sessionTokenHash || principal.realtimeCredentialKey, principal);

    // DB-backed realtime handlers must be serialized and bounded per socket.
    const MAX_REALTIME_MESSAGES_PER_WINDOW = 1000;
    const REALTIME_MESSAGE_WINDOW_MS = 10_000;
    const MAX_PENDING_REALTIME_MESSAGES = 32;
    let messageWindowStartedAt = Date.now();
    let realtimeMessageCount = 0;
    let pendingRealtimeMessages = 0;
    let realtimeQueue = Promise.resolve();

    webSocket.on('message', (rawMessage, isBinary) => {
        const now = Date.now();
        if (now - messageWindowStartedAt >= REALTIME_MESSAGE_WINDOW_MS) {
            messageWindowStartedAt = now;
            realtimeMessageCount = 0;
        }
        realtimeMessageCount += 1;
        if (realtimeMessageCount > MAX_REALTIME_MESSAGES_PER_WINDOW) {
            webSocket.close(1008, 'Too many realtime messages');
            return;
        }
        if (isBinary) {
            webSocket.close(1003, 'Binary messages are not supported');
            return;
        }

        let message;
        try {
            message = JSON.parse(rawMessage.toString());
        } catch (_) {
            return;
        }

        // Keep heartbeats responsive, but include them in the per-socket rate limit.
        if (message?.type === 'ping') {
            if (webSocket.readyState === 1 && webSocket.bufferedAmount < 1024 * 1024) {
                webSocket.send(JSON.stringify({ type: 'pong' }));
            }
            return;
        }

        if (message?.type === 'presence_activity') {
            if (!principal.guest) realtimeConnections.recordActivity(userId, webSocket);
            return;
        }

        if (pendingRealtimeMessages >= MAX_PENDING_REALTIME_MESSAGES) {
            webSocket.close(1008, 'Too many pending realtime messages');
            return;
        }
        pendingRealtimeMessages += 1;
        realtimeQueue = realtimeQueue.then(async () => {
            try {
                if (webSocket.readyState !== 1) return;
                if (!principal.guest) realtimeConnections.recordActivity(userId, webSocket);
                const { enforceRealtimeAccess } = require('./utils/featureAccess');
                if (!await enforceRealtimeAccess(app.locals.dbAdapter, principal, message, config.reputation)) {
                    calls.disconnect(webSocket);
                    webSocket.send(JSON.stringify({ type: message.type?.startsWith('call:') ? 'call:error' : message.type?.startsWith('connect:') ? 'connect:error' : 'space:error', request_id: message.request_id, message: '現在のアカウント状態ではこの機能を利用できません' }));
                    return;
                }
                // アプリトークンのスペース・通話メッセージは spaces:use の承認が要る。
                const isVoiceMessage = typeof message.type === 'string'
                    && (message.type.startsWith('call:') || message.type.startsWith('space:'));
                let voiceAllowed = true;
                if (isVoiceMessage && principal.tokenType === 'app') {
                    const scopes = Array.isArray(principal.scopes) ? principal.scopes : [];
                    voiceAllowed = scopes.includes('*')
                        || scopes.includes('spaces:use')
                        || scopes.includes('spaces:write')
                        || scopes.includes('write:spaces');
                    if (!voiceAllowed) {
                        webSocket.send(JSON.stringify({
                            type: message.type.startsWith('call:') ? 'call:error' : 'space:error',
                            request_id: message.request_id,
                            message: 'このアプリにはスペース・通話の利用が許可されていません。',
                        }));
                    }
                }
                if (voiceAllowed) {
                    await calls.handle(webSocket, principal.guest ? userId : Number(userId), message, principal.guestStageId || null, principal.guestBanKey || null, principal.guestRole || 'audience');
                }
                if (!principal.guest && webSocket.readyState === 1) {
                    await handleRealtimeSubscriptionMessage(webSocket, userId, message, principal);
                    if (voiceAllowed) await handleRealtimeSpaceMessage(webSocket, userId, message);
                    await handleRealtimeConnectMessage(webSocket, principal, message);
                }
            } catch (_) {
                // 1通の処理例外で接続を切らず、後続メッセージの処理を続ける。
            } finally {
                pendingRealtimeMessages -= 1;
            }
        });
    });
    webSocket.on('close', () => { calls.disconnect(webSocket); realtimeConnections.clearSocketSubscriptions(webSocket); if (!principal.guest) realtimeConnections.unregister(userId, webSocket); });
    webSocket.on('error', () => { calls.disconnect(webSocket); realtimeConnections.clearSocketSubscriptions(webSocket); if (!principal.guest) realtimeConnections.unregister(userId, webSocket); });

    if (!principal.guest) Promise.all([
        realtimeConnections.publishNotificationUnreadCount(userId, app.locals.dbAdapter),
        realtimeConnections.publishDmUnreadCount(userId, app.locals.dbAdapter),
    ]).catch((error) => {
        console.warn('[realtime] Failed to publish initial unread counts:', error.message);
    });
});


// ── Health & Readiness ─────────────────────────────────────────────────────────
app.get(apiPath('/health'), healthLimiter, (req, res) => {
    const base = {
        status: 'ok',
        timestamp: new Date().toISOString(),
    };

    if (config.health?.detailed) {
        const db = app.locals.dbAdapter;
        const dbStatus = db && typeof db.connect === 'function' ? 'connected' : 'unknown';
        base.version = '0.1.0';
        base.uptime = process.uptime();
        base.env = process.env.NODE_ENV || 'development';
        base.details = {
            database: dbStatus,
            adapter: config.database.adapter,
            storage: config.storage.adapter,
        };
    }

    res.json(base);
});

app.get(apiPath('/ready'), healthLimiter, async (req, res) => {
    try {
        const db = app.locals.dbAdapter;
        if (db && db.pool && typeof db.pool.query === 'function') {
            await db.pool.query('SELECT 1');
        } else if (db && typeof db.getUserById === 'function') {
            await db.getUserById(-1);
        }
        res.json({ status: 'ready', timestamp: new Date().toISOString() });
    } catch (err) {
        console.error('[ready] Readiness check failed:', err.message);
        res.status(503).json({ status: 'not ready', timestamp: new Date().toISOString() });
    }
});

// ── REST Routes ────────────────────────────────────────────────────────────────
function redirectToClient(res, target, base) {
    res.set('Cache-Control', 'private, no-store');
    return res.redirect(302, `${base}/#${target}`);
}

function isExplicitSharePath(req) {
    return /^\/share\//i.test(req.path);
}

function isUnderApiPrefix(req) {
    if (API_ENDPOINT === '/') return false;
    const path = req.path.toLowerCase();
    const prefix = API_ENDPOINT.toLowerCase();
    return path === prefix || path.startsWith(prefix + '/');
}

function getShareTarget(req) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return null;
    if (isExplicitSharePath(req) || !isShareRequest(req)) return null;
    const target = parseSharePath(req.path, req.query.post);
    return target?.kind === 'list' ? null : target;
}

function wantsShareApi(req) {
    return req.headers.authorization || req.headers['x-api-key']
        || req.headers.accept?.includes('application/json');
}

function shareNotFound(res) {
    return res.status(404).type('text/plain').send('Not Found');
}

const { isIndexablePost, isIndexableUser } = require('./utils/seoVisibility');

app.get('/sitemap.xml', async (req, res, next) => {
    if (!isShareRequest(req)) return next();
    try {
        const base = getShareUrl(req).replace(/\/+$/, '');
        const { posts, users } = await req.app.locals.dbAdapter.getSitemapEntries(5000);
        const urls = [
            ...posts.map(({ id }) => `${base}/posts/${encodeURIComponent(id)}`),
            ...users.map(({ id, handle_id }) => `${base}/users/${encodeURIComponent(handle_id || id)}`),
        ];
        const locations = urls.map(url => `<url><loc>${url.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')}</loc></url>`);
        return res.type('application/xml').send(
            `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">${locations.join('')}</urlset>`,
        );
    } catch (error) {
        return next(error);
    }
});

async function renderShareOgp(req, res, next) {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    if (wantsShareApi(req)) return next();
    const explicit = isExplicitSharePath(req);
    if (explicit && isUnderApiPrefix(req)) return next();
    const crawler = isCrawler(req.headers['user-agent']);
    if (!crawler && !explicit) return next();
    const target = explicit ? parseSharePath(req.path) : getShareTarget(req);
    if (!target) return next();

    const db = req.app.locals.dbAdapter;
    const publicUrl = getPublicUrl();
    const frontendUrl = getFrontendUrl();
    const shareBase = getShareUrl();
    const oembedBaseUrl = getOembedBaseUrl();
    const options = { publicUrl, frontendUrl, oembedBaseUrl };
    const redirect = target => redirectToClient(res, target, getFrontendRedirectBase());
    const { kind, id } = target;
    res.vary('User-Agent').vary('Accept').set('Cache-Control', 'private, no-store');
    try {
        let html;
        if (kind === 'post') {
            const result = await getPublicPostEmbed(db, id);
            if (!result) return shareNotFound(res);
            if (!crawler) return redirect(`post/${result.post.id}`);
            if (!isIndexablePost(result.post, result.author)) res.set('X-Robots-Tag', 'noindex');
            html = generatePostHtml({ ...result, ...options });
        } else if (kind === 'group') {
            const group = await getPublicGroup(db, id);
            if (!group) return shareNotFound(res);
            if (!crawler) return redirect(`group/${encodeURIComponent(group.id)}`);
            const shareUrl = `${shareBase}/groups/${encodeURIComponent(group.id)}`;
            html = generateGroupHtml({ group, ...options, shareUrl });
        } else if (kind === 'stage') {
            const result = await getPublicStage(db, id);
            if (!result) return shareNotFound(res);
            if (!crawler) return redirect(`stage/${encodeURIComponent(result.stage.id)}`);
            const shareUrl = `${shareBase}/stages/${encodeURIComponent(result.stage.id)}`;
            html = generateStageHtml({ ...result, ...options, shareUrl });
        } else if (kind === 'list') {
            const result = await getPublicList(db, id);
            if (!result) return shareNotFound(res);
            const shareUrl = `${shareBase}/share/lists/${encodeURIComponent(result.list.id)}`;
            html = generateListHtml({ ...result, ...options, shareUrl });
        } else {
            const user = explicit ? await getPublicUserEmbed(db, target) : await findShareUser(db, target, { fresh: true });
            if (!isShareableUser(user)) return shareNotFound(res);
            if (!crawler) return redirect(`profile/${user.id}`);
            if (!isIndexableUser(user)) res.set('X-Robots-Tag', 'noindex');
            const shareUrl = `${shareBase}/users/${encodeURIComponent(user.handle_id || user.id)}`;
            html = generateUserHtml({ user, ...options, shareUrl });
        }
        return res.type('html').send(html);
    } catch (err) {
        return next(err);
    }
}

async function redirectRestrictedShare(req, res, next) {
    if (isCrawler(req.headers['user-agent'])) return next();
    if (!config.sharePort && wantsShareApi(req)) return next();
    const target = getShareTarget(req);
    if (!target) return next();

    const { kind, id } = target;
    if (kind === 'user') {
        try {
            const user = await findShareUser(req.app.locals.dbAdapter, target);
            if (!user) return shareNotFound(res);
            return redirectToClient(res, `profile/${user.id}`, getFrontendUrl(req));
        } catch (err) {
            return next(err);
        }
    }
    return redirectToClient(res, `${kind}/${encodeURIComponent(String(id).toLowerCase())}`, getFrontendUrl(req));
}

app.use(renderShareOgp);
if (config.server.guestBrowsingDisabled && (config.sharePort || config.shareUrl)) {
    app.use(redirectRestrictedShare);
}

const restRoutes = [
    ['', require('./routes/status')],
    ['posts', require('./routes/posts')],
    ['analytics', require('./routes/analytics')],
    ['polls', require('./routes/polls')],
    ['', require('./routes/notes')],
    ['uploads', require('./routes/uploads')],
    ['url-cards', require('./routes/urlCards')],
    ['translate', require('./routes/translate')],
    ['decorations', require('./routes/decorations')],
    ['ranking', require('./routes/ranking')],
    ['hub', require('./routes/hub')],
    ['ui', require('./routes/ui')],
    ['dm', require('./routes/dm')],
    ['users', require('./routes/users')],
    ['imposters', require('./routes/imposters')],
    ['groups', require('./routes/groups')],
    ['lists', require('./routes/lists')],
    ['bookmark-folders', require('./routes/bookmarkFolders')],
    ['spaces', require('./routes/spaces')],
    ['calls', require('./routes/calls')],
    ['connect', require('./routes/connect')],
    ['notifications', require('./routes/notifications')],
    ['reports', require('./routes/reports')],
    ['admin/recommendations', require('./routes/adminRecommendations')],
    ['appeals', require('./routes/appeals')],
    ['verification-applications', require('./routes/verificationApplications')],
    ['signup-invites', require('./routes/signupInvites')],
    ['push', require('./routes/push')],
    ['rules', require('./routes/rules')],
    ['rule', require('./routes/rules')],
    ['auth/nyaitter-auth', require('./routes/nyaitterAuth')],
    ['nyaitter-auth', require('./routes/nyaitterAuth')],
    ['internal/extensions', require('./routes/extensions')],
    ['oembed', require('./routes/oembed')],
    ['spec', require('./routes/spec')],
    ['docs', require('./routes/docs')],
];

const appScopeGuards = {};
for (const resourcePath of Object.keys(APP_RESOURCE_SCOPES)) {
    appScopeGuards[resourcePath] = createAppScopeGuard(resourcePath);
}

for (const resourcePath of ['translate', 'decorations', 'reports', 'appeals', 'ui']) {
    appScopeGuards[resourcePath] = createAppDenyGuard();
}

// コミュニティノートのルーターはルート直下に載るため、/notes 配下だけを先に絞る。
app.use(apiPath('/notes'), appScopeGuards.notes);
app.use(apiPath('/api/notes'), appScopeGuards.notes);

// Stage（calls）はゲストも使えるため、閲覧制限の対象にしない。
const signedInBrowsingResources = new Set([
    'posts', 'polls', 'users', 'groups', 'lists', 'spaces', 'ranking', 'url-cards',
]);
for (const [resourcePath, router] of restRoutes) {
    const resourceSuffix = resourcePath ? `/${resourcePath}` : '';
    if (config.server.guestBrowsingDisabled && signedInBrowsingResources.has(resourcePath)) {
        app.use(apiPath(resourceSuffix), requireSignedInForBrowsingGet);
        app.use(apiPath(`/api${resourceSuffix}`), requireSignedInForBrowsingGet);
    }
    const scopeGuard = appScopeGuards[resourcePath];
    if (scopeGuard) {
        app.use(apiPath(resourceSuffix), scopeGuard);
        app.use(apiPath(`/api${resourceSuffix}`), scopeGuard);
    }
    app.use(apiPath(resourceSuffix), router);
    app.use(apiPath(`/api${resourceSuffix}`), router);
}

app.use(apiPath('/auth'), require('./routes/auth'));
if (mcp) {
    const { operations } = require('./mcp/catalog');
    const endpoint=mcp.createEndpoint({ apiPath, operations, settings: mcpOAuth });
    for (const {path,guard} of mcpRoutes) {
        const parser = path === apiPath('/mcp') ? [] : [express.json({limit:config.server.jsonBodyLimit})];
        app.post(path,...guard,...parser,...endpoint);
    }
}

if (config.server.guestBrowsingDisabled && !config.sharePort && !config.shareUrl) {
    app.use(redirectRestrictedShare);
}

// ── Root oEmbed Endpoint ───────────────────────────────────────────────────────
app.use('/api/oembed', require('./routes/oembed'));
app.use('/oembed', require('./routes/oembed'));

app.get('/favicon.ico', (req, res) => {
    const faviconPath = path.join(__dirname, '../page/favicon.png');
    if (fs.existsSync(faviconPath)) {
        return res.sendFile(faviconPath);
    }
    return res.status(204).end();
});

// ── Static Frontend Serving ────────────────────────────────────────────────────
const pageDir = path.join(__dirname, '../page');
const hasStaticPage = fs.existsSync(pageDir) && fs.statSync(pageDir).isDirectory();
const realPageDir = hasStaticPage ? fs.realpathSync(pageDir) : path.resolve(pageDir);
const indexPath = path.join(pageDir, 'index.html');

function isPathWithinDirectory(directoryPath, targetPath) {
    const relativePath = path.relative(directoryPath, targetPath);
    return relativePath !== ''
        && relativePath !== '..'
        && !relativePath.startsWith('..' + path.sep)
        && !path.isAbsolute(relativePath);
}
let indexHtmlTemplate = null;
if (hasStaticPage) {
    try {
        indexHtmlTemplate = fs.readFileSync(indexPath, 'utf8');
    } catch (_) {
        // index.html を読めない場合はテンプレート無しで起動する。
    }
}
function configurePageCsp(template) {
    const csp = require('./middleware/auth').buildContentSecurityPolicy();
    const escapedCsp = csp.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
    const pattern = /<meta\b(?=[^>]*\bhttp-equiv\s*=\s*(["'])Content-Security-Policy\1)[^>]*>/i;
    const meta = `<meta http-equiv="Content-Security-Policy" content="${escapedCsp}">`;
    return pattern.test(template) ? template.replace(pattern, meta)
        : template.replace(/<head(?:\s[^>]*)?>/i, (head) => `${head}${meta}`);
}
const configuredIndexHtmlTemplate = indexHtmlTemplate && configurePageCsp(indexHtmlTemplate);
const postPageHtmlTemplate = configuredIndexHtmlTemplate?.replace(
    /<head(?:\s[^>]*)?>/i,
    (match) => `${match}<base href="/">`,
);

// ── NyaitterUI (separate npm package) ──────────────────────────────────────────
// 本番は nyaitter.js と同様、CDN から読む。開発時は隣接する nyaitter-ui パッケージの
// dist を配信する (存在しなければ何もしない)。クライアントは /nyaitter-ui/ を先に試す。
const nyaitterUiDirCandidates = [
    path.join(__dirname, '../../nyaitter-ui/dist'),
    path.join(__dirname, '../node_modules/nyaitter-ui/dist'),
];
const nyaitterUiDir = nyaitterUiDirCandidates.find((dir) => {
    try {
        return fs.existsSync(dir) && fs.statSync(dir).isDirectory();
    } catch (_) {
        return false;
    }
});
// Static cache policy shared by express.static and the compressed static
// middleware. JS/CSS get the configured short TTL (the Service Worker and the
// client_version update check still guarantee freshness), binary assets get
// the configured long TTL, and documents/manifests keep revalidation so app
// updates and the service worker itself are never stuck behind a stale copy.
function staticCacheHeaders(res, filePath) {
    if (filePath.endsWith('/sw.js') || filePath.endsWith('\\sw.js')) {
        res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
        return;
    }
    if (filePath.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
        return;
    }
    const ext = path.extname(filePath).toLowerCase();
    if (ext === '.js' || ext === '.mjs' || ext === '.css') {
        // 開発時は再検証を必ずサーバーへ届かせ、古い JS/CSS がブラウザや SW に残らないようにする。
        if (process.env.NODE_ENV === 'development') {
            res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
            return;
        }
        res.setHeader('Cache-Control', `public, max-age=${config.static.jsCssCacheMaxAge}`);
        return;
    }
    if (['.png', '.jpg', '.jpeg', '.gif', '.webp', '.avif', '.svg', '.ico', '.woff', '.woff2', '.ttf', '.otf'].includes(ext)) {
        res.setHeader('Cache-Control', `public, max-age=${config.static.assetCacheMaxAge}`);
        return;
    }
    res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate');
}

if (nyaitterUiDir) {
    app.use('/nyaitter-ui', compressedStatic(nyaitterUiDir, staticCacheHeaders));
    app.use(
        '/nyaitter-ui',
        express.static(nyaitterUiDir, {
            etag: true,
            lastModified: true,
            setHeaders: staticCacheHeaders,
        }),
    );
    console.info('[server] nyaitter-ui served from', nyaitterUiDir);
}

// ── NyaitterIME (patched build) ──────────────────────────────────────────────
// クライアントには同梱せず、パッチ済みビルドを独立アセットとして配信する。
// クライアントは manifest の nyaitter_ime（既定は /nyaitter-ime/ 配下）で参照する。
const nyaitterImeDir = path.join(__dirname, '../nyaitter-ime');
if (fs.existsSync(nyaitterImeDir) && fs.statSync(nyaitterImeDir).isDirectory()) {
    app.use('/nyaitter-ime', compressedStatic(nyaitterImeDir, staticCacheHeaders));
    app.use(
        '/nyaitter-ime',
        express.static(nyaitterImeDir, {
            etag: true,
            lastModified: true,
            setHeaders: staticCacheHeaders,
        }),
    );
    console.info('[server] nyaitter-ime served from', nyaitterImeDir);
}

if (hasStaticPage) {
    const indexRedirects = new Set(['/index', '/index.html', '/page/index', '/page/index.html', '/page', '/page/']);

    app.get('/', (req, res, next) => {
        if (!indexHtmlTemplate) return next();
        res.type('html').send(configuredIndexHtmlTemplate);
    });

    app.use((req, res, next) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
            return next();
        }

        const urlPath = req.path;

        if (indexRedirects.has(urlPath)) {
            const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            return res.redirect(301, '/' + query);
        }

        let cleanPath = urlPath.startsWith('/page/') ? '/' + urlPath.slice(6) : urlPath;

        if (cleanPath === '/login') {
            const rawQuery = req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '';
            const query = new URLSearchParams(rawQuery);
            if (query.get('external_login') !== '1') query.set('login', '1');
            return res.redirect(302, `/?${query.toString()}`);
        }

        if (cleanPath === '/auth/external') {
            const rawQuery = req.url.includes('?') ? req.url.slice(req.url.indexOf('?') + 1) : '';
            const query = new URLSearchParams(rawQuery);
            query.set('external_confirm', '1');
            return res.redirect(302, `/?${query.toString()}`);
        }

        const target = getShareTarget(req);
        if (target && target.kind !== 'user' && !isCrawler(req.headers['user-agent'])) {
            return (async () => {
                const db = app.locals.dbAdapter;
                const { kind, id } = target;
                try {
                    if (kind === 'post') {
                        const post = await db.getPostById(id);
                        if (post) return res.redirect(302, `${getFrontendUrl(req)}/#post/${post.id}`);
                        if (postPageHtmlTemplate) return res.type('html').send(postPageHtmlTemplate);
                    } else {
                        const normalizedId = id.toLowerCase();
                        const entity = kind === 'group'
                            ? await db.getGroupById(normalizedId)
                            : await db.getSpaceById(normalizedId);
                        if (entity) return res.redirect(302, `${getFrontendUrl(req)}/#${kind}/${encodeURIComponent(normalizedId)}`);
                    }
                    return shareNotFound(res);
                } catch (err) {
                    return next(err);
                }
            })();
        }

        if (cleanPath.endsWith('.html')) {
            const targetPath = cleanPath.slice(0, -5);
            const query = req.url.includes('?') ? req.url.slice(req.url.indexOf('?')) : '';
            return res.redirect(301, toLocalRedirectPath(targetPath) + query);
        }

        if (!path.extname(cleanPath) && cleanPath !== '/') {
            // Prefix with '.' so leading slashes stay relative; verify the normalized
            // path and its realpath to reject traversal and symlink escapes.
            const htmlFilePath = path.resolve(realPageDir, '.' + cleanPath + '.html');
            if (isPathWithinDirectory(realPageDir, htmlFilePath) && fs.existsSync(htmlFilePath)) {
                try {
                    const realHtmlFilePath = fs.realpathSync(htmlFilePath);
                    if (isPathWithinDirectory(realPageDir, realHtmlFilePath) && fs.statSync(realHtmlFilePath).isFile()) {
                        return res.sendFile(realHtmlFilePath);
                    }
                } catch (_) {
                    // Missing files and invalid paths fall through to the static handler.
                }
            }
        }

        next();
    });

    app.use(compressedStatic(pageDir, staticCacheHeaders));
    app.use(
        express.static(pageDir, {
            index: 'index.html',
            extensions: ['html'],
            etag: true,
            lastModified: true,
            setHeaders: staticCacheHeaders,
        }),
    );
} else {
    console.info('[server] page/ directory not found; static file serving is disabled.');
}

// ── User Files Serving ─────────────────────────────────────────────────────────
// 専用ポートでは別Expressアプリにのみ公開し、通常ポートでは上でAPIルートより先に登録済み。
if (userFilesEndpoint && userFilesPort) {
    userFilesApp = express();
    userFilesApp.disable('x-powered-by');
    userFilesApp.use(userFilesMountPath, require('./routes/uploads').serveLegacyAttachment);
    userFilesApp.use(userFilesMountPath, resizedIconUpload);
    userFilesApp.use(userFilesMountPath, express.static(uploadsDir, userFilesStaticOptions));
    userFilesServer = http.createServer(userFilesApp);
}

let shareServer = null;

// ── Error & 404 Handlers ───────────────────────────────────────────────────────
app.use(sendRequestError);

if (API_ENDPOINT !== '/') {
    app.use(API_ENDPOINT, (req, res) => {
        res.status(404).json({
            error: 'Not Found',
            path: req.originalUrl,
        });
    });
}

// ── Services & Server Bootstrap ────────────────────────────────────────────────
const dbAdapter = createDatabaseAdapter();
const storageAdapter = createStorageAdapter();
if (typeof storageAdapter.setUsagePoolFoldersResolver === 'function') {
    const { resolveStoragePoolUserIds } = require('./services/ImposterService');
    storageAdapter.setUsagePoolFoldersResolver(async (folder) => {
        const match = /^attachments\/(\d+)$/.exec(String(folder || ''));
        if (!match) return [folder];
        const poolIds = await resolveStoragePoolUserIds(dbAdapter, Number(match[1]));
        return poolIds.length > 0 ? poolIds.map((id) => `attachments/${id}`) : [folder];
    });
}
let operatorControl = null;
let moderationScheduler = null;
let pollExpirationScheduler = null;
let connectInstanceSweeper = null;
let dailyRankings = null;
let retentionSweeper = null;
let idleIdReclamation = null;
let postArchiveSweeper = null;
let trustFactorArchiveSweeper = null;
let scheduledPostPublisher = null;
let accountRecoveryScheduler = null;
let contributorBadgeTimer = null;
let postExtractionSweep = null;
let postEventOutbox = null;

const pushNotificationService = new PushNotificationService({
    dbAdapter,
    pushConfig: config.push,
    realtime: realtimeConnections,
});

const accountRecoveryService = new AccountRecoveryService({
    db: dbAdapter,
    config: config.auth,
    realtime: realtimeConnections,
});

configureNotificationDelivery({
    realtime: realtimeConnections,
    pushService: pushNotificationService,
});

const moderationReportService = new ModerationReportService({
    dbAdapter,
    storageAdapter,
    realtime: realtimeConnections,
});
const autoModerationService = new AutoModerationService({
    dbAdapter,
    storageAdapter,
    moderationConfig: config.autoMod,
    ageVerifyConfig: config.ageVerify,
    realtime: realtimeConnections,
});
const translationService = new TranslationService({
    dbAdapter,
    translationConfig: config.translation,
});
const decorationsService = new DecorationsService({
    decorationsConfig: {
        ...config.decorations,
        maxTextLength: config.limits.decorationsTextLength?.max,
        maxListLength: config.limits.decorationsListLength,
    },
});
const postActionQueue = new PostActionQueue();
const postKeywordBackfillQueue = new PostActionQueue({ maxPendingJobs: 2000 });
const readOnlyRequestQueue = new ReadOnlyRequestQueue({ concurrency: 5, maxPending: 100, maxWaitMs: 15000 });
const postKeywordBackfillService = new PostKeywordBackfillService({ postActionQueue: postKeywordBackfillQueue });
dbAdapter.postKeywordBackfillService = postKeywordBackfillService;
postEventOutbox = new PostEventOutbox({
    db: dbAdapter,
    handlers: {
        'post.created': (event) => dbAdapter.processPostCreatedEvent?.(event),
    },
});

app.locals.pushNotificationService = pushNotificationService;
app.locals.moderationReportService = moderationReportService;
app.locals.autoModerationService = autoModerationService;
app.locals.translationService = translationService;
app.locals.decorationsService = decorationsService;
app.locals.postActionQueue = postActionQueue;
app.locals.readOnlyRequestQueue = readOnlyRequestQueue;
app.locals.postKeywordBackfillQueue = postKeywordBackfillQueue;
app.locals.postKeywordBackfillService = postKeywordBackfillService;

async function startServer() {
    await dbAdapter.connect();
    await dbAdapter.attachmentCleanup?.start(storageAdapter, require('./routes/uploads').invalidatePreview);
    if (dbAdapter.constructor.prototype.claimPostEvents !== DatabaseAdapter.prototype.claimPostEvents) {
        postEventOutbox.start();
    }
    app.locals.dbAdapter = dbAdapter;
    app.locals.storageAdapter = storageAdapter;
    if (userFilesApp) Object.assign(userFilesApp.locals, { dbAdapter, storageAdapter });
    const userFileEndpoint = config.userFiles?.endpoint || null;
    const shareUrl = getShareUrl();
    const turnstileSiteKey = config.turnstile?.siteKey || '';

    moderationScheduler = startModerationAssignmentScheduler(moderationReportService);
    pollExpirationScheduler = startPollExpirationScheduler(dbAdapter);
    connectInstanceSweeper = startConnectInstanceSweeper(dbAdapter, {
        ttlMs: config.limits?.connectEmptyInstanceTtlMs ?? 60 * 60 * 1000,
        intervalMs: config.limits?.connectSweepIntervalMs ?? 60 * 1000,
    });
    dailyRankings = require('./services/DailyRankings').startDailyRankings(dbAdapter);
    retentionSweeper = startRetentionSweeper(dbAdapter, { initialDelayMs: 5 * 60 * 1000 });
    if (config.idleIdReclamation?.enabled) {
        idleIdReclamation = startIdleIdReclamation(dbAdapter, {
            inactiveDays: config.idleIdReclamation.inactiveDays,
            noEngagementDays: config.idleIdReclamation.noEngagementDays,
            batchSize: config.idleIdReclamation.batchSize,
            intervalMs: config.idleIdReclamation.sweepIntervalMs,
            reputationPolicy: config.reputation,
            initialDelayMs: 15 * 60 * 1000,
        });
    }
    if (config.postArchive?.enabled && typeof dbAdapter.archiveColdPostBodies === 'function') {
        postArchiveSweeper = startPostArchiveSweeper(dbAdapter, {
            intervalMs: config.postArchive.sweepIntervalMs,
            initialDelayMs: 15 * 60 * 1000,
        });
    }
    postExtractionSweep = startPostExtractionSweep(postKeywordBackfillService, dbAdapter, {
        initialDelayMs: 60 * 1000,
    });
    trustFactorArchiveSweeper = startTrustFactorArchiveSweeper(dbAdapter);
    scheduledPostPublisher = startScheduledPostPublisher(dbAdapter, realtimeConnections, { postActionQueue });
    accountRecoveryScheduler = startAccountRecoveryScheduler(dbAdapter, accountRecoveryService);
    const contributor = require('./routes/auth').contributorBadgeService;
    if (contributor.isEnabled()) {
        contributorBadgeTimer = setInterval(() => {
            contributor.checkNext(dbAdapter).catch(err =>
                console.warn('[contributor-badge] Recheck failed:', err.name));
        }, 60_000);
        contributorBadgeTimer.unref();
    }
    operatorControl = await startOperatorControlServer({
        dbAdapter,
        signupInvites: config.auth.signupInvites,
        shutdown,
        getStatus: () => ({
            pid: process.pid,
            port: PORT,
            databaseAdapter: config.database.adapter,
            storageAdapter: config.storage?.adapter || 'local',
            startedAt: new Date().toISOString(),
            client_config: {
                user_file_endpoint: userFileEndpoint,
                share_url: shareUrl,
                post_share_url: shareUrl,
                turnstile_site_key: turnstileSiteKey,
                resource_links: config.client?.resourceLinks || [],
                widget_links: config.client?.widgetLinks || [],
                ui: config.client?.ui || {},
            },
        }),
    });
    console.log(`[operator-control] Listening on ${operatorControl.socketPath}`);

    httpServer.listen(PORT, LISTEN_HOST, async () => {
        console.log(`[server] heap limit ${Math.round(require('v8').getHeapStatistics().heap_size_limit / 1048576)} MB; exec args: ${process.execArgv.join(' ') || '(none)'}`);
        console.log(`
╔══════════════════════════════════════════════════════════════
║  Nyaitter Server                                           
╠══════════════════════════════════════════════════════════════
║  Server running at:   http://${DISPLAY_HOST}:${PORT}
║
║  Health check:        http://${DISPLAY_HOST}:${PORT}${apiPath('/health')}
║  Frontend (SPA):      http://${DISPLAY_HOST}:${PORT}/
║
║  DB Adapter:      ${process.env.DB_ADAPTER || 'memory'}
║  Storage Adapter: ${process.env.STORAGE_ADAPTER || 'local'}
║  AutoMod:         ${autoModerationService.enabled ? 'enabled' : 'disabled'}
╚══════════════════════════════════════════════════════════════
`);
        if (userFilesServer) {
            userFilesServer.once('error', (error) => {
                console.error(`[user-files] Failed to listen on port ${userFilesPort}:`, error.message);
            });
            userFilesServer.listen(userFilesPort, USER_FILES_HOST, () => {
                console.log(`[user-files] Serving ${userFilesEndpoint} on http://${USER_FILES_HOST || 'localhost'}:${userFilesPort}${userFilesEndpoint}`);
            });
        }

        const sharePort = getShareListenPort();
        if (sharePort && sharePort !== PORT && Number.isInteger(sharePort) && sharePort > 0) {
            shareServer = http.createServer(app);
            shareServer.once('error', (error) => {
                console.error(`[share-server] Failed to listen on port ${sharePort}:`, error.message);
            });
            shareServer.listen(sharePort, SHARE_HOST, () => {
                console.log(`[share-server] Listening for share traffic on http://${SHARE_HOST || 'localhost'}:${sharePort}`);
            });
        }

        const embeddedMailConfig = config.auth?.methods?.email?.embeddedServer;
        if (embeddedMailConfig?.enabled) {
            embeddedMailServer = getEmbeddedMailServer(embeddedMailConfig);
            await embeddedMailServer.start().catch((err) => {
                console.error('[mail-server] Failed to start embedded mail server:', err.message);
            });
        }

        console.log('[server] Ready. DB Adapter initialized.');
        try {
            const dataDir = path.resolve(__dirname, '../data');
            if (!fs.existsSync(dataDir)) fs.mkdirSync(dataDir, { recursive: true });
            fs.writeFileSync(path.join(dataDir, 'server.pid'), String(process.pid), 'utf8');
        } catch (_) {
            // PID ファイルを書き込めない環境でも起動は継続する。
        }
    });
}

startServer().catch((err) => {
    console.error('Failed to start server:', err);
    process.exit(1);
});

// ── Graceful Shutdown ──────────────────────────────────────────────────────────
let isShuttingDown = false;

// 新規の接続を止め、処理中の要求の完了を待つ。猶予を過ぎたら残りを切る。
async function closeHttpServers() {
    const servers = [httpServer, userFilesServer, shareServer].filter(Boolean);
    if (servers.length === 0) return;
    const closes = servers.map((server) => new Promise((resolve) => {
        server.close(() => resolve());
    }));
    await Promise.race([
        Promise.all(closes),
        new Promise((resolve) => setTimeout(resolve, 8000)),
    ]);
    for (const server of servers) server.closeAllConnections?.();
}

async function shutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;

    console.log(`\n[server] ${signal} received. Starting graceful shutdown...`);

    const forceExitTimeout = setTimeout(() => {
        console.error('[server] Graceful shutdown timed out. Forcing exit.');
        process.exit(1);
    }, 10000);
    forceExitTimeout.unref();

    try {
        clearInterval(contributorBadgeTimer);
        moderationScheduler?.stop();
        moderationScheduler = null;
        pollExpirationScheduler?.stop();
        pollExpirationScheduler = null;
        scheduledPostPublisher?.stop();
        scheduledPostPublisher = null;
        dbAdapter.attachmentCleanup?.stop();
        dailyRankings?.stop();
        retentionSweeper?.stop();
        retentionSweeper = null;
        idleIdReclamation?.stop();
        idleIdReclamation = null;
        postArchiveSweeper?.stop();
        postArchiveSweeper = null;
        trustFactorArchiveSweeper?.stop();
        trustFactorArchiveSweeper = null;
        accountRecoveryScheduler?.stop();
        accountRecoveryScheduler = null;
        autoModerationService.stop();
        postKeywordBackfillService.stop();
        postKeywordBackfillQueue.stop();
        postActionQueue.stop();
        readOnlyRequestQueue.stop();
        postEventOutbox?.stop();
        await dbAdapter.flushPendingAffinityWrites?.().catch(() => {});
        try {
            await require('./services/ReputationService').flushPostTrust(dbAdapter);
            await flushImpressions(dbAdapter);
        } catch (_) {
            // 残りの書き込みを待てない場合は終了を優先する。
        }
        realtimeConnections.closeAll();
        await closeHttpServers();
        if (operatorControl) {
            await operatorControl.close().catch(() => {});
            operatorControl = null;
        }
        if (embeddedMailServer) {
            await embeddedMailServer.close().catch(() => {});
            embeddedMailServer = null;
        }
        console.log('[server] Graceful shutdown complete. Exiting.');
        try {
            const pidFile = path.resolve(__dirname, '../data/server.pid');
            if (fs.existsSync(pidFile)) fs.unlinkSync(pidFile);
        } catch (_) {
            // PID ファイル削除の失敗は終了処理を妨げない。
        }
        process.exit(0);
    } catch (err) {
        console.error('[server] Error during shutdown:', err);
        process.exit(1);
    }
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

process.on('uncaughtException', (err) => {
    if (err && (err.code === 'EPIPE' || err.code === 'EIO' || err.code === 'EBADF')) {
        return;
    }
    console.error('[server] Uncaught Exception:', err);
    shutdown('uncaughtException');
});

process.on('unhandledRejection', (reason) => {
    console.error('[server] Unhandled Rejection:', reason);
});
