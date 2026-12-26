const { parseDuration, parseIntegerRange } = require('./utils/settingFormats');
const { normalizeProviders } = require('./utils/aiSettings');
const { resolveListenTarget, resolveOptionalHost } = require('./utils/listenAddress');
const { normalizeAdvertisingSources, normalizeAdvertisingOrigins } = require('./utils/advertisingCsp');
const { resolveAutoModMode } = require('./services/AgeEstimateService');

const isProduction = (process.env.NODE_ENV || 'development') === 'production';

let rawConfig;
try {
  rawConfig = require('./config.json');
} catch (e) {
  console.error('[config] Failed to load server/config.json. Using minimal defaults.');
  rawConfig = {};
}

function get(path, defaultValue) {
  return path.split('.').reduce((o, k) => (o && o[k] !== undefined ? o[k] : defaultValue), rawConfig);
}

function envBoolean(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === '') return Boolean(fallback);
  if (['true', '1', 'yes', 'on'].includes(String(value).toLowerCase())) return true;
  if (['false', '0', 'no', 'off'].includes(String(value).toLowerCase())) return false;
  console.warn(`[config] ${name} must be a boolean; using configured default.`);
  return Boolean(fallback);
}

/**
 * 信頼するプロキシのホップ数・サブネット指定。
 * 未設定なら null。数値はホップ数、それ以外は Express が解釈する文字列。
 */
function parseTrustProxyHops(value) {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  const hops = Number(raw);
  if (Number.isInteger(hops) && hops >= 0) return hops;
  // 'loopback' や '10.0.0.0/8' など。
  return raw;
}

function envNonNegativeInteger(name, fallback) {
  const value = process.env[name];
  const candidate = value === undefined || value === '' ? fallback : value;
  const parsed = Number(candidate);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  console.warn(`[config] ${name} must be a non-negative integer; using configured default.`);
  const normalizedFallback = Number(fallback);
  return Number.isInteger(normalizedFallback) && normalizedFallback >= 0 ? normalizedFallback : 0;
}

/**
 * 複数の環境変数名・設定パスを優先順に解決して非負整数にする。
 * 新名を先に、旧名を後に並べて後方互換を保つ。
 */
function readNonNegativeInteger(envNames, configPaths, fallback) {
  const value = readSetting(envNames, configPaths, undefined);
  const candidate = value === undefined || value === '' ? fallback : value;
  const parsed = Number(candidate);
  if (Number.isInteger(parsed) && parsed >= 0) return parsed;
  console.warn(`[config] ${envNames[0]} must be a non-negative integer; using configured default.`);
  const normalizedFallback = Number(fallback);
  return Number.isInteger(normalizedFallback) && normalizedFallback >= 0 ? normalizedFallback : 0;
}

function readSetting(envNames, configPaths, fallback) {
  for (const name of envNames) {
    const value = process.env[name];
    if (value !== undefined && value !== '') return value;
  }
  for (const path of configPaths) {
    const value = get(path, undefined);
    if (value !== undefined && value !== null && value !== '') return value;
  }
  return fallback;
}

function aiProviderSettings() {
  const providers = [];
  const configured = readSetting(['AI_PROVIDERS', 'MODEL_PROVIDERS'], ['ai.providers', 'modelProviders', 'AI_PROVIDERS'], undefined);
  if (configured !== undefined) {
    let extra = configured;
    if (typeof extra === 'string') {
      try { extra = JSON.parse(extra); } catch { return normalizeProviders(configured); }
    }
    if (Array.isArray(extra)) providers.push(...extra);
    else return normalizeProviders(configured);
  }
  // 環境変数側の従来プロバイダは、設定側より後ろへ足す。
  const legacyKey = readSetting(['AUTOMOD_API_KEY'], ['autoMod.apiKey', 'automod.apiKey', 'geminiModeration.apiKey'], '');
  const legacyEndpoint = readSetting(['AUTOMOD_ENDPOINT', 'AUTOMOD_BASE_URL', 'OPENAI_BASE_URL'], ['autoMod.endpoint', 'autoMod.baseUrl', 'automod.endpoint'], '');
  const inferredType = legacyEndpoint || process.env.OPENAI_API_KEY ? 'openai' : 'gemini';
  const legacySelection = String(readSetting(['AUTOMOD_PROVIDER'], ['autoMod.provider', 'automod.provider'], inferredType)).trim().toLowerCase();
  const legacyType = legacySelection === 'auto' ? inferredType : legacySelection;
  if (legacyKey && !providers.some(provider => provider.type === legacyType && provider.apikey === legacyKey)) {
    providers.push({ type: legacyType, apikey: legacyKey, url: legacyEndpoint,
      defmodel: readSetting(['AUTOMOD_MODEL', 'GEMINI_MODEL', 'OPENAI_MODEL'], ['autoMod.model', 'automod.model', 'geminiModeration.model'], '') });
  }
  for (const type of ['openai', 'gemini']) {
    const apikey = process.env[`${type.toUpperCase()}_API_KEY`];
    if (apikey && !providers.some(provider => provider.type === type && provider.apikey === apikey)) {
      providers.push({ type, apikey, defmodel: process.env[`${type.toUpperCase()}_MODEL`] || '', url: type === 'openai' ? process.env.OPENAI_BASE_URL || '' : '' });
    }
  }
  return normalizeProviders(providers);
}

function rangeSetting(label, envNames, configPaths, fallback, minimum = 0) {
  const value = readSetting(envNames, configPaths, fallback);
  const parsed = parseIntegerRange(value, { minimum });
  if (parsed) return parsed;

  console.warn(
    `[config] ${label} must use an integer range such as 10, 10.., ..10, or 10..15; using configured default.`,
  );
  return parseIntegerRange(fallback, { minimum });
}

function durationSetting(label, envNames, configPaths, fallback) {
  const value = readSetting(envNames, configPaths, fallback);
  const parsed = parseDuration(value);
  if (parsed !== null) return parsed;

  console.warn(
    `[config] ${label} must use milliseconds or a duration such as 10min, 15m10s, or 1000ms; using configured default.`,
  );
  return parseDuration(fallback);
}

function maximumRangeSetting(label, envNames, configPaths, legacyConfigPaths, fallback, minimum = 0) {
  const configured = readSetting(envNames, configPaths, undefined);
  if (configured !== undefined) {
    return rangeSetting(label, envNames, configPaths, fallback, minimum);
  }

  for (const path of legacyConfigPaths) {
    const legacyValue = get(path, undefined);
    if (legacyValue !== undefined && legacyValue !== null && legacyValue !== '') {
      return rangeSetting(label, [], [], `..${legacyValue}`, minimum);
    }
  }
  return rangeSetting(label, [], [], fallback, minimum);
}

function stringSetting(label, envNames, configPaths, fallback, allowed) {
  const value = readSetting(envNames, configPaths, fallback);
  const normalized = String(value ?? '').trim().toLowerCase();
  if (allowed.includes(normalized)) return normalized;

  console.warn(`[config] ${label} must be one of ${allowed.join(', ')}; using configured default.`);
  return fallback;
}

function exactIntegerSetting(label, envNames, configPaths, fallback, minimum = 0) {
  const value = readSetting(envNames, configPaths, fallback);
  const parsed = parseIntegerRange(value, { minimum });
  if (parsed && parsed.min !== null && parsed.min === parsed.max) return parsed.min;

  console.warn(`[config] ${label} must be a non-negative integer; using configured default.`);
  const fallbackRange = parseIntegerRange(fallback, { minimum });
  return fallbackRange?.min ?? minimum;
}

function rateLimitSetting({ label, envPrefix, configPath, defaultWindow, defaultMax, legacyWindowPaths = [], legacyMaxPaths = [], legacyWindowEnv = [], legacyMaxEnv = [] }) {
  return {
    windowMs: durationSetting(
      `${label} window`,
      [`${envPrefix}_WINDOW`, ...legacyWindowEnv],
      [`${configPath}.window`, `${configPath}.windowMs`, ...legacyWindowPaths],
      defaultWindow,
    ),
    max: exactIntegerSetting(
      `${label} max`,
      [`${envPrefix}_MAX`, ...legacyMaxEnv],
      [`${configPath}.max`, ...legacyMaxPaths],
      defaultMax,
      1,
    ),
  };
}

function normalizeApiEndpoint(value, fallback = '/server') {
  const candidate = String(value === undefined || value === null ? fallback : value).trim();
  if (!candidate) return fallback;
  if (!candidate.startsWith('/')) {
    console.warn('[config] API endpoint must start with "/"; using configured default.');
    return normalizeApiEndpoint(fallback, '/server');
  }
  if (candidate === '/') return '/';
  return `/${candidate.replace(/^\/+|\/+$/g, '')}`;
}

function normalizeUserFilesEndpoint(value) {
  const candidate = String(value === undefined || value === null ? '' : value).trim();
  if (!candidate) return null;
  // 外部URLも許可
  if (candidate.startsWith('http://') || candidate.startsWith('https://')) {
    return candidate.replace(/\/+$/, '');
  }
  if (!candidate.startsWith('/')) {
    console.warn('[config] User-files endpoint must start with "/" or be a full HTTP(S) URL; file serving is disabled.');
    return null;
  }
  if (candidate === '/') return '/';
  return `/${candidate.replace(/^\/+|\/+$/g, '')}`;
}

function optionalPort(name, value) {
  if (value === undefined || value === null || String(value).trim() === '') return null;
  const parsed = Number(value);
  if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 65535) return parsed;
  console.warn(`[config] ${name} must be an integer between 1 and 65535; file serving is disabled.`);
  return null;
}

const defaultCorsAllowedOrigins = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];

function normalizeCorsAllowedOrigins(value) {
  const candidates = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(',')
      : [];
  const origins = new Set();

  for (const value of candidates) {
    const candidate = String(value || '').trim();
    if (!candidate) continue;
    // `*` はCORSの全オリジン許可を明示する設定値として扱う。
    if (candidate === '*') {
      origins.add('*');
      continue;
    }

    try {
      const url = new URL(candidate);
      const isHttp = url.protocol === 'http:' || url.protocol === 'https:';
      const hasOnlyOrigin =
        url.username === '' &&
        url.password === '' &&
        (url.pathname === '/' || url.pathname === '') &&
        url.search === '' &&
        url.hash === '';
      if (!isHttp || !hasOnlyOrigin) throw new Error('invalid origin');
      origins.add(url.origin);
    } catch (_) {
      console.warn(
        `[config] Ignoring invalid CORS origin: ${candidate}. Use an http(s) origin without a path.`,
      );
    }
  }

  return [...origins];
}

function corsAllowedOriginsSetting() {
  if (process.env.NYAITTER_CORS_ALLOWED_ORIGINS !== undefined) {
    return process.env.NYAITTER_CORS_ALLOWED_ORIGINS;
  }
  // ALLOWED_ORIGINS でも同じ設定を指定できる。
  if (process.env.ALLOWED_ORIGINS !== undefined) return process.env.ALLOWED_ORIGINS;
  return get('cors.allowedOrigins', defaultCorsAllowedOrigins);
}

const turnstileSecretKey = process.env.TURNSTILE_SECRET_KEY || get('turnstile.secret', '');

const apiEndpoint = normalizeApiEndpoint(
  process.env.NYAITTER_API_ENDPOINT || get('server.apiEndpoint', '/server'),
);
const configuredUserFilesPort = optionalPort(
  'NYAITTER_USER_FILES_PORT',
  process.env.NYAITTER_USER_FILES_PORT !== undefined
    ? process.env.NYAITTER_USER_FILES_PORT
    : get('userFiles.port', null),
);
const defaultUserFilesEndpoint = configuredUserFilesPort
  ? '/uploads'
  : (`${apiEndpoint === '/' ? '' : apiEndpoint}/uploads` || '/uploads');
const configuredUserFilesEndpoint = process.env.NYAITTER_USER_FILES_ENDPOINT !== undefined
  ? process.env.NYAITTER_USER_FILES_ENDPOINT
  : get('userFiles.endpoint', undefined);

// 待ち受けアドレス。`NYAITTER_BIND=0.0.0.0:3000` のような host:port 指定に対応する。
// 未指定なら従来どおり全インターフェースで待ち受ける。
const serverHostSetting = readSetting(['NYAITTER_HOST'], ['server.host'], '');
const serverBindSetting = readSetting(['NYAITTER_BIND'], ['server.bind'], '');
const serverListen = resolveListenTarget({
  host: serverHostSetting,
  bind: serverBindSetting,
  port: parseInt(process.env.PORT, 10) || get('server.port', 3000),
});

// 個別サーバーのホスト。未設定ならメインサーバーと同じホストで待ち受ける。
const userFilesHostSetting = readSetting(['NYAITTER_USER_FILES_HOST'], ['userFiles.host'], '');
// 共有サーバーのホスト。新名 NYAITTER_SHARE_HOST / share.host を優先し、
// 旧名 NYAITTER_POST_SHARE_HOST / postShare.host / posts.shareHost も受け付ける。
const shareHostSetting = readSetting(
  ['NYAITTER_SHARE_HOST', 'NYAITTER_POST_SHARE_HOST'],
  ['share.host', 'postShare.host', 'posts.shareHost'],
  '',
);
const userFilesListenHost = resolveOptionalHost(userFilesHostSetting, serverListen.host);
const shareListenHost = resolveOptionalHost(shareHostSetting, serverListen.host);

// 共有サーバー（OGP/埋め込み）の公開URL。新名 SHARE_URL / share.url を優先し、
// 旧名 POST_SHARE_URL / postShareUrl も受け付ける。
const shareUrlSetting = String(
  readSetting(['SHARE_URL', 'POST_SHARE_URL'], ['share.url', 'shareUrl', 'postShareUrl'], '') || '',
).trim();
// 共有サーバーの待ち受けポート。0/未設定ならメインサーバーが配信する。
const sharePortSetting = readNonNegativeInteger(
  ['SHARE_PORT', 'POST_SHARE_PORT'],
  ['share.port', 'sharePort', 'postSharePort', 'posts.sharePort'],
  0,
) || null;

// 再起動中の待ち受けを担うゲート。既定は無効で、従来どおり公開ポートで直接待つ。
// 有効にするとアプリは内部ポートで待ち、ゲートが公開ポートを受け持つ。
// 内部ポートの未指定分は公開ポート + 100。
const restartGateEnabled = envBoolean('NYAITTER_RESTART_GATE', get('restartGate.enabled', false));
const restartGateInternalPortSetting = readNonNegativeInteger(
  ['NYAITTER_RESTART_GATE_INTERNAL_PORT'],
  ['restartGate.internalPort'],
  0,
) || null;
const restartGateUserFilesInternalPortSetting = readNonNegativeInteger(
  ['NYAITTER_RESTART_GATE_USER_FILES_INTERNAL_PORT'],
  ['restartGate.userFilesInternalPort'],
  0,
) || null;
const restartGateShareInternalPortSetting = readNonNegativeInteger(
  ['NYAITTER_RESTART_GATE_SHARE_INTERNAL_PORT'],
  ['restartGate.shareInternalPort'],
  0,
) || null;
const restartGateSettings = {
  enabled: restartGateEnabled,
  internalPort: restartGateInternalPortSetting || serverListen.port + 100,
  userFilesInternalPort: configuredUserFilesPort
    ? (restartGateUserFilesInternalPortSetting || configuredUserFilesPort + 100)
    : null,
  shareInternalPort: sharePortSetting
    ? (restartGateShareInternalPortSetting || sharePortSetting + 100)
    : null,
  maxQueued: readNonNegativeInteger(
    ['NYAITTER_RESTART_GATE_MAX_QUEUED'],
    ['restartGate.maxQueued'],
    200,
  ),
  maxWaitMs: readNonNegativeInteger(
    ['NYAITTER_RESTART_GATE_MAX_WAIT_MS'],
    ['restartGate.maxWaitMs'],
    30000,
  ),
  maxHeldBodyBytes: readNonNegativeInteger(
    ['NYAITTER_RESTART_GATE_MAX_HELD_BODY_BYTES'],
    ['restartGate.maxHeldBodyBytes'],
    8 * 1024 * 1024,
  ),
  maxTotalHeldBodyBytes: readNonNegativeInteger(
    ['NYAITTER_RESTART_GATE_MAX_TOTAL_HELD_BODY_BYTES'],
    ['restartGate.maxTotalHeldBodyBytes'],
    32 * 1024 * 1024,
  ),
};

// PostgreSQL のプール上限。max_connections が小さい環境でも migration や
// 管理用接続の枠を残すため、明示指定がなければ控えめな値に抑える。
const POSTGRES_POOL_SAFE_MAX = 10;
const postgresPoolSize = Math.min(100, Math.max(1, Math.floor(Number(
  process.env.POSTGRES_POOL_SIZE || get('database.postgres.poolSize', 10),
) || 10)));
const postgresPoolMaxSetting = readSetting(
  ['POSTGRES_POOL_MAX'],
  ['database.postgres.poolMax'],
  '',
);
const postgresPoolMax = (() => {
  if (postgresPoolMaxSetting === '' || postgresPoolMaxSetting === undefined || postgresPoolMaxSetting === null) {
    return Math.min(postgresPoolSize, POSTGRES_POOL_SAFE_MAX);
  }
  const parsed = Number(postgresPoolMaxSetting);
  if (!Number.isFinite(parsed) || parsed < 1) {
    console.warn(`[config] POSTGRES_POOL_MAX must be a positive integer; using ${Math.min(postgresPoolSize, POSTGRES_POOL_SAFE_MAX)}.`);
    return Math.min(postgresPoolSize, POSTGRES_POOL_SAFE_MAX);
  }
  return Math.min(100, Math.max(1, Math.floor(parsed)));
})();

const config = {
  ai: {
    providers: aiProviderSettings(),
    modelDbPath: require('path').resolve(__dirname, readSetting(['AI_MODEL_DB_PATH'], ['ai.modelDbPath'], 'data/models.json')),
    workDir: require('path').resolve(__dirname, readSetting(['AI_WORK_DIR'], ['ai.workDir'], 'data/ai/requests')),
  },
  server: {
    port: serverListen.port,
    // 待ち受け先。host 未設定なら全インターフェース。bind は host:port 形式の上書き。
    host: String(serverHostSetting || '').trim(),
    bind: String(serverBindSetting || '').trim(),
    listenHost: serverListen.host,
    jsonBodyLimit: process.env.JSON_BODY_LIMIT || get('server.jsonBodyLimit', '2mb'),
    // 後方互換: TRUST_PROXY は文字列 'true' または config.json の真偽値のみ。
    // ホップ数・サブネットは NYAITTER_TRUST_PROXY_HOPS で指定する。
    trustProxy: (() => {
      const hops = parseTrustProxyHops(
        process.env.NYAITTER_TRUST_PROXY_HOPS !== undefined
          ? process.env.NYAITTER_TRUST_PROXY_HOPS
          : get('server.trustProxyHops', null),
      );
      if (hops !== null) return hops;
      // 旧実装と同じく真偽値として扱う（非ブール値でも truthy なら有効）。
      return process.env.TRUST_PROXY === 'true' || Boolean(get('server.trustProxy', false));
    })(),
    apiEndpoint,
    publicUrl: readSetting(
      ['NYAITTER_API_PUBLIC_URL', 'NYAITTER_API_URL', 'API_PUBLIC_URL'],
      ['server.publicUrl', 'server.publicApiUrl'],
      '',
    ),
    guestBrowsingDisabled: envBoolean('GUEST_BROWSING_DISABLED', get('server.guestBrowsingDisabled', false)),
    maintenanceMode: envBoolean('NYAITTER_MAINTENANCE_MODE', get('server.maintenanceMode', false)),
  },

  badges: {
    nyaxUserEnabled: envBoolean('NYAITTER_NYAX_USER_BADGE_ENABLED', get('badges.nyaxUserEnabled', false)),
  },

  userFiles: {
    // 未指定時はAPIエンドポイント配下で配信する。空文字の明示指定だけが配信無効化を表す。
    endpoint: normalizeUserFilesEndpoint(
      configuredUserFilesEndpoint === undefined
        ? defaultUserFilesEndpoint
        : configuredUserFilesEndpoint,
    ),
    port: configuredUserFilesPort,
    // 専用ポートで配信するときの待ち受けホスト。未設定ならメインと同じ。
    host: String(userFilesHostSetting || '').trim(),
    listenHost: userFilesListenHost,
  },

  static: {
    jsCssCacheMaxAge: get('static.jsCssCacheMaxAge', 3600),
    assetCacheMaxAge: get('static.assetCacheMaxAge', 86400),
  },

  client: {
    repository:
      process.env.NYAITTER_CLIENT_REPOSITORY ||
      get('client.repository', 'Nyaitter/Client'),
    publicUrl: readSetting(
      ['NYAITTER_CLIENT_PUBLIC_URL', 'NYAITTER_CLIENT_URL', 'NYAITTER_PUBLIC_URL', 'PUBLIC_URL', 'CLIENT_PUBLIC_URL'],
      ['client.publicUrl', 'federation.publicUrl'],
      '',
    ),
    resourceLinks: get('client.resourceLinks', [
      { name: 'ドキュメント', url: '#docs' },
      { name: 'Nyaitter(Github)', url: 'https://github.com/Nyaitter' },
      { name: 'サーバー(Github)', url: 'https://github.com/Nyaitter/Server' },
      { name: 'クライアント(Github)', url: 'https://github.com/Nyaitter/Client' },
      { name: 'Nyaitter.js(Github)', url: 'https://github.com/Nyaitter/Nyaitter.js' },
    ]),
    widgetLinks: get('client.widgetLinks', [
      { name: 'ルール', url: '#rule' },
      { name: 'ドキュメント', url: '#docs' },
      { name: 'GitHub', url: 'https://github.com/Nyaitter' },
    ]),
    // 公開UI設定。未設定でも空オブジェクトでクライアントは既定表示のまま動く。
    ui: get('client.ui', {}),
    cdnBase: readSetting(['CLIENT_CDN_BASE'], ['client.cdnBase'], ''),
  },

  cors: {
    // NYAITTER_CORS_ALLOWED_ORIGINS takes a comma-separated list of origins.
    // `*` を含めると全オリジンを許可する。config.json uses an array at cors.allowedOrigins.
    allowedOrigins: normalizeCorsAllowedOrigins(corsAllowedOriginsSetting()),
    allowUnknownClient: envBoolean(
      'ARROW_UNKNOWN_CLIENT',
      get('cors.allowUnknownClient', get('ARROW_UNKNOWN_CLIENT', get('arrowUnknownClient', false))),
    ),
    credentials: envBoolean(
      'NYAITTER_CORS_CREDENTIALS',
      get('cors.credentials', false),
    ),
    preflightMaxAge: get('cors.preflightMaxAge', 600),
  },

  limits: {
    postContentLength: maximumRangeSetting(
      'post content length',
      ['NYAITTER_LIMIT_POST_CONTENT_LENGTH'],
      ['limits.postContentLength'],
      ['limits.postContentMax'],
      '..1000',
    ),
    dmContentLength: maximumRangeSetting(
      'DM content length',
      ['NYAITTER_LIMIT_DM_CONTENT_LENGTH'],
      ['limits.dmContentLength'],
      ['limits.dmContentMax'],
      '..2000',
    ),
    dmE2eEphemeralKeyLength: rangeSetting(
      'DM E2E ephemeral key length',
      ['NYAITTER_LIMIT_DM_E2E_EPHEMERAL_KEY_LENGTH'],
      ['limits.dmE2eEphemeralKeyLength'],
      '1..1024',
      1,
    ),
    dmE2eCiphertextLength: rangeSetting(
      'DM E2E ciphertext length',
      ['NYAITTER_LIMIT_DM_E2E_CIPHERTEXT_LENGTH'],
      ['limits.dmE2eCiphertextLength'],
      '1..16384',
      1,
    ),
    dmE2ePayloadLength: rangeSetting(
      'DM E2E payload length',
      ['NYAITTER_LIMIT_DM_E2E_PAYLOAD_LENGTH'],
      ['limits.dmE2ePayloadLength'],
      '..65536',
    ),
    userNameLength: rangeSetting(
      'user name length',
      ['NYAITTER_LIMIT_USER_NAME_LENGTH'],
      ['limits.userNameLength'],
      '1..50',
    ),
    profileBioLength: rangeSetting(
      'profile bio length',
      ['NYAITTER_LIMIT_PROFILE_BIO_LENGTH'],
      ['limits.profileBioLength'],
      '..500',
    ),
    presenceTextLength: rangeSetting(
      'presence text length',
      ['NYAITTER_LIMIT_PRESENCE_TEXT_LENGTH'],
      ['limits.presenceTextLength'],
      '..100',
    ),
    scratchUsernameLength: rangeSetting(
      'Scratch username length',
      ['NYAITTER_LIMIT_SCRATCH_USERNAME_LENGTH'],
      ['limits.scratchUsernameLength'],
      '3..20',
    ),
    timelinePageSize: exactIntegerSetting(
      'timeline page size',
      ['NYAITTER_LIMIT_TIMELINE_PAGE_SIZE'],
      ['limits.timelinePageSize', 'limits.timelineDefaultLimit'],
      30,
      1,
    ),
    impostersPerParent: exactIntegerSetting(
      'imposters per parent',
      ['NYAITTER_LIMIT_IMPOSTERS_PER_PARENT'],
      ['limits.impostersPerParent'],
      5,
      0,
    ),
    imposterMembersPerImposter: exactIntegerSetting(
      'imposter members per imposter',
      ['NYAITTER_LIMIT_IMPOSTER_MEMBERS_PER_IMPOSTER'],
      ['limits.imposterMembersPerImposter'],
      100,
      0,
    ),
    groupMaxCreatedPerUser: exactIntegerSetting(
      'groups created per user',
      ['NYAITTER_GROUP_MAX_CREATED_PER_USER'],
      ['limits.groupMaxCreatedPerUser'],
      0,
      0,
    ),
    spaceMaxCreatedPerUser: exactIntegerSetting(
      'spaces created per user',
      ['NYAITTER_SPACE_MAX_CREATED_PER_USER'],
      ['limits.spaceMaxCreatedPerUser'],
      20,
      0,
    ),
    spaceMaxMembers: exactIntegerSetting(
      'space members per space',
      ['NYAITTER_SPACE_MAX_MEMBERS'],
      ['limits.spaceMaxMembers'],
      1000,
      1,
    ),
    connectMaxInstancesPerHost: exactIntegerSetting(
      'connect instances created per user',
      ['NYAITTER_CONNECT_MAX_INSTANCES_PER_HOST'],
      ['limits.connectMaxInstancesPerHost'],
      20,
      0,
    ),
    connectEmptyInstanceTtlMs: exactIntegerSetting(
      'connect empty instance ttl ms',
      ['NYAITTER_CONNECT_EMPTY_INSTANCE_TTL_MS'],
      ['limits.connectEmptyInstanceTtlMs'],
      60 * 60 * 1000,
      0,
    ),
    connectSweepIntervalMs: exactIntegerSetting(
      'connect sweep interval ms',
      ['NYAITTER_CONNECT_SWEEP_INTERVAL_MS'],
      ['limits.connectSweepIntervalMs'],
      60 * 1000,
      1000,
    ),
    groupMaxMembershipsPerUser: exactIntegerSetting(
      'group memberships per user',
      ['NYAITTER_GROUP_MAX_MEMBERSHIPS_PER_USER'],
      ['limits.groupMaxMembershipsPerUser'],
      0,
      0,
    ),
    groupMaxHomeTabs: exactIntegerSetting(
      'group home tabs',
      ['NYAITTER_GROUP_MAX_HOME_TABS'],
      ['limits.groupMaxHomeTabs'],
      0,
      0,
    ),
    groupMaxMembersPerGroup: exactIntegerSetting(
      'group members per group',
      ['NYAITTER_GROUP_MAX_MEMBERS_PER_GROUP'],
      ['limits.groupMaxMembersPerGroup'],
      0,
      0,
    ),
    groupMaxRolesPerGroup: exactIntegerSetting(
      'group roles per group',
      ['NYAITTER_GROUP_MAX_ROLES_PER_GROUP'],
      ['limits.groupMaxRolesPerGroup'],
      100,
      2,
    ),
    groupMaxPendingInvites: exactIntegerSetting(
      'group pending invites per group',
      ['NYAITTER_GROUP_MAX_PENDING_INVITES'],
      ['limits.groupMaxPendingInvites'],
      1000,
      1,
    ),
    groupMaxPendingJoinRequests: exactIntegerSetting(
      'group pending join requests per group',
      ['NYAITTER_GROUP_MAX_PENDING_JOIN_REQUESTS'],
      ['limits.groupMaxPendingJoinRequests'],
      1000,
      1,
    ),
    userSearchPageSize: rangeSetting(
      'user search page size',
      ['NYAITTER_LIMIT_USER_SEARCH_PAGE_SIZE'],
      ['limits.userSearchPageSize'],
      `1..${get('limits.userSearchMaxLimit', 100)}`,
      1,
    ),
    userSearchDefaultLimit: exactIntegerSetting(
      'user search default page size',
      ['NYAITTER_LIMIT_USER_SEARCH_DEFAULT_PAGE_SIZE'],
      ['limits.userSearchDefaultLimit'],
      20,
      1,
    ),
    dmMessagesPageSize: rangeSetting(
      'DM messages page size',
      ['NYAITTER_LIMIT_DM_MESSAGES_PAGE_SIZE'],
      ['limits.dmMessagesPageSize'],
      `1..${get('limits.dmMessagesMaxLimit', 100)}`,
      1,
    ),
    dmMessagesDefaultLimit: exactIntegerSetting(
      'DM messages default page size',
      ['NYAITTER_LIMIT_DM_MESSAGES_DEFAULT_PAGE_SIZE'],
      ['limits.dmMessagesDefaultLimit'],
      50,
      1,
    ),
    followingPageSize: exactIntegerSetting(
      'following page size',
      ['NYAITTER_LIMIT_FOLLOWING_PAGE_SIZE'],
      ['limits.followingPageSize', 'limits.followingDefaultLimit'],
      100,
      1,
    ),
    parentPostPreviewLength: exactIntegerSetting(
      'parent post preview length',
      ['NYAITTER_LIMIT_PARENT_POST_PREVIEW_LENGTH'],
      ['limits.parentPostPreviewLength'],
      100,
      0,
    ),
    maxFileUploadSizeMB: exactIntegerSetting(
      'maximum file upload size',
      ['NYAITTER_LIMIT_MAX_FILE_UPLOAD_SIZE_MB'],
      ['limits.maxFileUploadSizeMB'],
      5,
      1,
    ),
    fileDeleteBatchSize: exactIntegerSetting(
      'file delete batch size',
      ['NYAITTER_LIMIT_FILE_DELETE_BATCH_SIZE'],
      ['limits.fileDeleteBatchSize'],
      1000,
      1,
    ),
    postBatchSize: exactIntegerSetting(
      'post batch size',
      ['NYAITTER_LIMIT_POST_BATCH_SIZE'],
      ['limits.postBatchSize'],
      100,
      1,
    ),
    storageListPageSize: exactIntegerSetting(
      'storage list page size',
      ['NYAITTER_LIMIT_STORAGE_LIST_PAGE_SIZE'],
      ['limits.storageListPageSize'],
      500,
      1,
    ),
    handleIdLength: exactIntegerSetting(
      'HandleID length',
      ['NYAITTER_LIMIT_HANDLE_ID_LENGTH'],
      ['limits.handleIdLength'],
      32,
      1,
    ),
    groupNameLength: exactIntegerSetting(
      'group name length',
      ['NYAITTER_LIMIT_GROUP_NAME_LENGTH'],
      ['limits.groupNameLength'],
      100,
      1,
    ),
    groupDescriptionLength: exactIntegerSetting(
      'group description length',
      ['NYAITTER_LIMIT_GROUP_DESCRIPTION_LENGTH'],
      ['limits.groupDescriptionLength'],
      2000,
      1,
    ),
    groupCategoryLength: exactIntegerSetting(
      'group category length',
      ['NYAITTER_LIMIT_GROUP_CATEGORY_LENGTH'],
      ['limits.groupCategoryLength'],
      50,
      1,
    ),
    groupRoleNameLength: exactIntegerSetting(
      'group role name length',
      ['NYAITTER_LIMIT_GROUP_ROLE_NAME_LENGTH'],
      ['limits.groupRoleNameLength'],
      50,
      1,
    ),
    spaceNameLength: exactIntegerSetting(
      'space name length',
      ['NYAITTER_LIMIT_SPACE_NAME_LENGTH'],
      ['limits.spaceNameLength'],
      50,
      1,
    ),
    spaceChannelNameLength: exactIntegerSetting(
      'space channel name length',
      ['NYAITTER_LIMIT_SPACE_CHANNEL_NAME_LENGTH'],
      ['limits.spaceChannelNameLength'],
      50,
      1,
    ),
    spaceMessageLength: exactIntegerSetting(
      'space message length',
      ['NYAITTER_LIMIT_SPACE_MESSAGE_LENGTH'],
      ['limits.spaceMessageLength'],
      2000,
      1,
    ),
    connectInstanceNameLength: exactIntegerSetting(
      'connect instance name length',
      ['NYAITTER_LIMIT_CONNECT_INSTANCE_NAME_LENGTH'],
      ['limits.connectInstanceNameLength'],
      50,
      1,
    ),
    connectMaxParticipants: exactIntegerSetting(
      'connect instance max participants',
      ['NYAITTER_LIMIT_CONNECT_MAX_PARTICIPANTS'],
      ['limits.connectMaxParticipants'],
      100,
      2,
    ),
    connectMaxParticipantsTotal: exactIntegerSetting(
      'connect instance max participant records including invitees',
      ['NYAITTER_LIMIT_CONNECT_MAX_PARTICIPANTS_TOTAL'],
      ['limits.connectMaxParticipantsTotal'],
      1000,
      2,
    ),
    connectTagLength: exactIntegerSetting(
      'connect instance tag length',
      ['NYAITTER_LIMIT_CONNECT_TAG_LENGTH'],
      ['limits.connectTagLength'],
      30,
      1,
    ),
    connectMaxTags: exactIntegerSetting(
      'connect instance max tags',
      ['NYAITTER_LIMIT_CONNECT_MAX_TAGS'],
      ['limits.connectMaxTags'],
      10,
      0,
    ),
    connectMemoryLength: exactIntegerSetting(
      'connect instance memory length',
      ['NYAITTER_LIMIT_CONNECT_MEMORY_LENGTH'],
      ['limits.connectMemoryLength'],
      2000,
      1,
    ),
    callDescriptionLength: exactIntegerSetting(
      'call description length',
      ['NYAITTER_LIMIT_CALL_DESCRIPTION_LENGTH'],
      ['limits.callDescriptionLength'],
      2000,
      1,
    ),
    callInviteMaxUsers: exactIntegerSetting(
      'call invite max users',
      ['NYAITTER_LIMIT_CALL_INVITE_MAX_USERS'],
      ['limits.callInviteMaxUsers'],
      1000,
      1,
    ),
    dmAttachmentsPerMessage: exactIntegerSetting(
      'DM attachments per message',
      ['NYAITTER_LIMIT_DM_ATTACHMENTS_PER_MESSAGE'],
      ['limits.dmAttachmentsPerMessage'],
      50,
      1,
    ),
    dmReplyToLength: exactIntegerSetting(
      'DM reply-to length',
      ['NYAITTER_LIMIT_DM_REPLY_TO_LENGTH'],
      ['limits.dmReplyToLength'],
      256,
      1,
    ),
    dmTitleLength: exactIntegerSetting(
      'DM title length',
      ['NYAITTER_LIMIT_DM_TITLE_LENGTH'],
      ['limits.dmTitleLength'],
      100,
      1,
    ),
    dmMaxMembers: exactIntegerSetting(
      'DM max members',
      ['NYAITTER_LIMIT_DM_MAX_MEMBERS'],
      ['limits.dmMaxMembers'],
      100,
      2,
    ),
    postAttachmentsPerPost: exactIntegerSetting(
      'post attachments per post',
      ['NYAITTER_LIMIT_POST_ATTACHMENTS_PER_POST'],
      ['limits.postAttachmentsPerPost'],
      50,
      1,
    ),
    pollMaxOptions: exactIntegerSetting(
      'poll max options',
      ['NYAITTER_LIMIT_POLL_MAX_OPTIONS'],
      ['limits.pollMaxOptions'],
      50,
      2,
    ),
    pushSubscriptionsPerUser: exactIntegerSetting(
      'push subscriptions per user',
      ['NYAITTER_LIMIT_PUSH_SUBSCRIPTIONS_PER_USER'],
      ['limits.pushSubscriptionsPerUser'],
      20,
      1,
    ),
    dmE2ePublicKeyLength: rangeSetting(
      'DM E2E public key length',
      ['NYAITTER_LIMIT_DM_E2E_PUBLIC_KEY_LENGTH'],
      ['limits.dmE2ePublicKeyLength'],
      '10..2048',
      1,
    ),
    noteMaxSources: exactIntegerSetting(
      'community note max sources',
      ['NYAITTER_LIMIT_NOTE_MAX_SOURCES'],
      ['limits.noteMaxSources'],
      10,
      1,
    ),
    noteSourceUrlLength: exactIntegerSetting(
      'community note source URL length',
      ['NYAITTER_LIMIT_NOTE_SOURCE_URL_LENGTH'],
      ['limits.noteSourceUrlLength'],
      2048,
      1,
    ),
    noteSourceTitleLength: exactIntegerSetting(
      'community note source title length',
      ['NYAITTER_LIMIT_NOTE_SOURCE_TITLE_LENGTH'],
      ['limits.noteSourceTitleLength'],
      300,
      1,
    ),
    noteMaxBulkPostIds: exactIntegerSetting(
      'community note bulk post IDs',
      ['NYAITTER_LIMIT_NOTE_MAX_BULK_POST_IDS'],
      ['limits.noteMaxBulkPostIds'],
      50,
      1,
    ),
    noteMaxReasonCodes: exactIntegerSetting(
      'community note max reason codes',
      ['NYAITTER_LIMIT_NOTE_MAX_REASON_CODES'],
      ['limits.noteMaxReasonCodes'],
      3,
      1,
    ),
    translateMaxBatch: exactIntegerSetting(
      'translate max batch',
      ['NYAITTER_LIMIT_TRANSLATE_MAX_BATCH'],
      ['limits.translateMaxBatch'],
      50,
      1,
    ),
    decorationsTextLength: maximumRangeSetting(
      'decorations text length',
      ['NYAITTER_LIMIT_DECORATIONS_TEXT_LENGTH'],
      ['limits.decorationsTextLength'],
      [],
      '..1000',
    ),
    decorationsListLength: exactIntegerSetting(
      'decorations list length',
      ['NYAITTER_LIMIT_DECORATIONS_LIST_LENGTH'],
      ['limits.decorationsListLength'],
      100,
      1,
    ),
    decorationsRatePerMinute: exactIntegerSetting(
      'decorations rate per minute',
      ['NYAITTER_LIMIT_DECORATIONS_RATE_PER_MINUTE'],
      ['limits.decorationsRatePerMinute'],
      10,
      1,
    ),
    postMaxTags: exactIntegerSetting(
      'post max tags',
      ['NYAITTER_LIMIT_POST_MAX_TAGS'],
      ['limits.postMaxTags'],
      10,
      1,
    ),
    postTagMaxLength: exactIntegerSetting(
      'post tag max length',
      ['NYAITTER_LIMIT_POST_TAG_MAX_LENGTH'],
      ['limits.postTagMaxLength'],
      48,
      1,
    ),
    iconMaxDimension: exactIntegerSetting(
      'icon max dimension',
      ['NYAITTER_LIMIT_ICON_MAX_DIMENSION'],
      ['limits.iconMaxDimension'],
      512,
      1,
    ),
    guestCallSessionTtlMs: durationSetting(
      'guest call session TTL',
      ['NYAITTER_LIMIT_GUEST_CALL_SESSION_TTL'],
      ['limits.guestCallSessionTtlMs'],
      '720min',
    ),
    userSettingsBytes: exactIntegerSetting(
      'user settings bytes',
      ['NYAITTER_LIMIT_USER_SETTINGS_BYTES'],
      ['limits.userSettingsBytes'],
      262144,
      1024,
    ),
  },

  cache: {
    postCacheEnabled: envBoolean('POST_CACHE_ENABLED', get('cache.postCacheEnabled', true)),
    userCacheEnabled: envBoolean('USER_CACHE_ENABLED', get('cache.userCacheEnabled', true)),
    userCacheMaxSize: exactIntegerSetting(
      'user cache max size',
      ['USER_CACHE_MAX_SIZE'],
      ['cache.userCacheMaxSize'],
      3000,
      1,
    ),
    userCacheTtlMs: durationSetting(
      'user cache TTL',
      ['USER_CACHE_TTL_MS'],
      ['cache.userCacheTtlMs'],
      '60min',
    ),
    postCacheMaxSize: exactIntegerSetting(
      'post cache max size',
      ['POST_CACHE_MAX_SIZE'],
      ['cache.postCacheMaxSize'],
      5000,
      1,
    ),
    postCacheTtlMs: durationSetting(
      'post cache TTL',
      ['POST_CACHE_TTL_MS'],
      ['cache.postCacheTtlMs'],
      '86400000ms',
    ),
    memoryCacheMaxHeapMb: envNonNegativeInteger(
      'MEMORY_CACHE_MAX_HEAP_MB',
      get('cache.memoryCacheMaxHeapMb', 256),
    ),
  },

  postArchive: {
    enabled: envBoolean('POST_ARCHIVE_ENABLED', get('postArchive.enabled', false)),
    readMode: stringSetting(
      'post archive read mode',
      ['POST_ARCHIVE_READ_MODE'],
      ['postArchive.readMode'],
      'off',
      ['off', 'shadow', 'archive'],
    ),
    coldAfterDays: exactIntegerSetting(
      'post archive cold after days',
      ['POST_ARCHIVE_COLD_AFTER_DAYS'],
      ['postArchive.coldAfterDays'],
      30,
      1,
    ),
    batchSize: exactIntegerSetting(
      'post archive batch size',
      ['POST_ARCHIVE_BATCH_SIZE'],
      ['postArchive.batchSize'],
      500,
      1,
    ),
    sweepIntervalMs: durationSetting(
      'post archive sweep interval',
      ['POST_ARCHIVE_SWEEP_INTERVAL_MS'],
      ['postArchive.sweepIntervalMs'],
      '360min',
    ),
  },

  idleIdReclamation: {
    enabled: envBoolean('IDLE_ID_RECLAMATION_ENABLED', get('idleIdReclamation.enabled', false)),
    inactiveDays: exactIntegerSetting(
      'idle id reclamation inactive days',
      ['IDLE_ID_RECLAMATION_INACTIVE_DAYS'],
      ['idleIdReclamation.inactiveDays'],
      30,
      1,
    ),
    noEngagementDays: exactIntegerSetting(
      'idle id reclamation no engagement days',
      ['IDLE_ID_RECLAMATION_NO_ENGAGEMENT_DAYS'],
      ['idleIdReclamation.noEngagementDays'],
      15,
      1,
    ),
    batchSize: exactIntegerSetting(
      'idle id reclamation batch size',
      ['IDLE_ID_RECLAMATION_BATCH_SIZE'],
      ['idleIdReclamation.batchSize'],
      20,
      1,
    ),
    sweepIntervalMs: durationSetting(
      'idle id reclamation sweep interval',
      ['IDLE_ID_RECLAMATION_SWEEP_INTERVAL_MS'],
      ['idleIdReclamation.sweepIntervalMs'],
      '1440min',
    ),
  },

  dm: {
    e2eEnabled: envBoolean('DM_E2E_ENABLED', get('dm.e2eEnabled', true)),
  },

  imageUpload: get('imageUpload', {}),

	  auth: {
	    sessionExpiryDays: get('auth.sessionExpiryDays', 30),
	    signupInvites: {
	      required: envBoolean('NYAITTER_SIGNUP_INVITE_REQUIRED', get('auth.signupInvites.required', false)),
	      expiresInSeconds: exactIntegerSetting('signup invite TTL in seconds',
	        ['NYAITTER_SIGNUP_INVITE_TTL_SECONDS'], ['auth.signupInvites.expiresInSeconds'], 604800, 60),
	      verifiedLimit: exactIntegerSetting('verified user signup invites per 24 hours',
	        ['NYAITTER_SIGNUP_INVITE_VERIFIED_LIMIT'], ['auth.signupInvites.verifiedLimit'], 3, 1),
	    },
	    verificationCodeExpiryMinutes: get('auth.verificationCodeExpiryMinutes', 15),
	    botTokenPrefix: get('auth.botTokenPrefix', 'bot_'),
	    sessionTokenBytes: get('auth.sessionTokenBytes', 32),
	    botTokenIdBytes: get('auth.botTokenIdBytes', 16),
	    verificationCodeBytes: get('auth.verificationCodeBytes', 4),
	    maxPendingVerificationCodes: exactIntegerSetting(
	      'maximum pending Scratch verification codes',
	      ['NYAITTER_AUTH_MAX_PENDING_VERIFICATION_CODES'],
	      ['auth.maxPendingVerificationCodes'],
	      1000,
	      1,
	    ),
	    maxRememberedAccounts: exactIntegerSetting(
	      'maximum remembered accounts',
	      ['NYAITTER_AUTH_MAX_REMEMBERED_ACCOUNTS'],
	      ['auth.maxRememberedAccounts'],
	      8,
	      1,
	    ),
	    nyaitterAuth: {
	      registeredClients: get('auth.nyaitterAuth.registeredClients', []),
	      redirectAllowlist: get('auth.nyaitterAuth.redirectAllowlist', []),
	      requireRegisteredClients: envBoolean(
	        'AUTH_NYAITTER_REQUIRE_REGISTERED_CLIENTS',
	        get('auth.nyaitterAuth.requireRegisteredClients', false),
	      ),
	    },
	    methods: {
	      scratch: {
	        enabled: envBoolean(
	          'AUTH_METHOD_SCRATCH_ENABLED',
	          envBoolean('AUTH_SCRATCH_ENABLED', get('auth.methods.scratch.enabled', true)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_SCRATCH_ALLOW_SIGNUP',
	          envBoolean('AUTH_SCRATCH_ALLOW_SIGNUP', get('auth.methods.scratch.allowSignup', true)),
	        ),
	        verificationProjectId: String(
	          process.env.AUTH_SCRATCH_VERIFICATION_PROJECT_ID
	          || process.env.SCRATCH_VERIFICATION_PROJECT_ID
	          || get('auth.methods.scratch.verificationProjectId', '1239738451'),
	        ).trim(),
	        verificationProjectOwner: String(
	          process.env.AUTH_SCRATCH_VERIFICATION_PROJECT_OWNER
	          || process.env.SCRATCH_VERIFICATION_PROJECT_OWNER
	          || get('auth.methods.scratch.verificationProjectOwner', 'NyaitterTeam'),
	        ).trim(),
	        ipRestrictionEnabled: envBoolean(
	          'SCRATCH_IP_RESTRICTION_ENABLED',
	          get('auth.methods.scratch.ipRestrictionEnabled', get('auth.scratchVerification.ipRestrictionEnabled', true)),
	        ),
	        rejectNewScratcher: envBoolean(
	          'SCRATCH_REJECT_NEW_SCRATCHER',
	          get('auth.methods.scratch.rejectNewScratcher', get('auth.scratchVerification.rejectNewScratcher', true)),
	        ),
	        rejectStudentAccounts: envBoolean(
	          'SCRATCH_REJECT_STUDENT_ACCOUNTS',
	          get('auth.methods.scratch.rejectStudentAccounts', get('auth.scratchVerification.rejectStudentAccounts', true)),
	        ),
	        minQualifiedFollowers: envNonNegativeInteger(
	          'SCRATCH_MIN_QUALIFIED_FOLLOWERS',
	          get('auth.methods.scratch.minQualifiedFollowers', get('auth.scratchVerification.minQualifiedFollowers', 25)),
	        ),
	      },
	      passkey: {
	        enabled: envBoolean(
	          'AUTH_METHOD_PASSKEY_ENABLED',
	          envBoolean('AUTH_PASSKEY_ENABLED', get('auth.methods.passkey.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_PASSKEY_ALLOW_SIGNUP',
	          envBoolean('AUTH_PASSKEY_ALLOW_SIGNUP', get('auth.methods.passkey.allowSignup', true)),
	        ),
	        rpName: String(
	          process.env.AUTH_PASSKEY_RP_NAME || get('auth.methods.passkey.rpName', 'Nyaitter'),
	        ).trim(),
	        rpId: String(
	          process.env.AUTH_PASSKEY_RP_ID || get('auth.methods.passkey.rpId', 'localhost'),
	        ).trim(),
	        origin: String(
	          process.env.AUTH_PASSKEY_ORIGIN || get('auth.methods.passkey.origin', ''),
	        ).trim(),
	      },
	      email: {
	        enabled: envBoolean(
	          'AUTH_METHOD_EMAIL_ENABLED',
	          envBoolean('AUTH_EMAIL_ENABLED', get('auth.methods.email.enabled', true)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_EMAIL_ALLOW_SIGNUP',
	          envBoolean('AUTH_EMAIL_ALLOW_SIGNUP', get('auth.methods.email.allowSignup', true)),
	        ),
	        codeExpiryMinutes: envNonNegativeInteger(
	          'AUTH_EMAIL_CODE_EXPIRY_MINUTES',
	          get('auth.methods.email.codeExpiryMinutes', 10),
	        ),
	        codeLength: envNonNegativeInteger(
	          'AUTH_EMAIL_CODE_LENGTH',
	          get('auth.methods.email.codeLength', 6),
	        ),
	        smtp: {
	          host: String(process.env.SMTP_HOST || get('auth.methods.email.smtp.host', '')).trim(),
	          port: envNonNegativeInteger('SMTP_PORT', get('auth.methods.email.smtp.port', 587)),
	          secure: envBoolean('SMTP_SECURE', get('auth.methods.email.smtp.secure', false)),
	          user: String(process.env.SMTP_USER || get('auth.methods.email.smtp.user', '')).trim(),
	          pass: String(process.env.SMTP_PASS || get('auth.methods.email.smtp.pass', '')),
	          from: String(
	            process.env.SMTP_FROM
	            || process.env.EMAIL_FROM
	            || get('auth.methods.email.smtp.from', 'noreply@localhost')
	          ).trim(),
	        },
	        embeddedServer: {
	          enabled: envBoolean(
	            'AUTH_EMAIL_EMBEDDED_SERVER_ENABLED',
	            envBoolean('EMBEDDED_MAIL_SERVER_ENABLED', get('auth.methods.email.embeddedServer.enabled', false)),
	          ),
	          port: envNonNegativeInteger(
	            'EMBEDDED_MAIL_SERVER_PORT',
	            envNonNegativeInteger('SMTP_SERVER_PORT', get('auth.methods.email.embeddedServer.port', 2525)),
	          ),
	          host: String(
	            process.env.EMBEDDED_MAIL_SERVER_HOST
	            || process.env.SMTP_SERVER_HOST
	            || get('auth.methods.email.embeddedServer.host', '0.0.0.0')
	          ).trim(),
	          directDelivery: envBoolean(
	            'EMBEDDED_MAIL_DIRECT_DELIVERY_ENABLED',
	            envBoolean('SMTP_DIRECT_DELIVERY_ENABLED', get('auth.methods.email.embeddedServer.directDelivery', false)),
	          ),
	          hostname: String(
	            process.env.EMBEDDED_MAIL_HOSTNAME
	            || get('auth.methods.email.embeddedServer.hostname', 'localhost')
	          ).trim(),
	        },
	      },
	      nyaitter: {
	        enabled: envBoolean(
	          'AUTH_METHOD_NYAITTER_AUTH_ENABLED',
	          envBoolean('AUTH_NYAITTER_ENABLED', get('auth.methods.nyaitter.enabled', get('auth.nyaitterAuth.enabled', true))),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_NYAITTER_AUTH_ALLOW_SIGNUP',
	          envBoolean('AUTH_NYAITTER_ALLOW_SIGNUP', get('auth.methods.nyaitter.allowSignup', get('auth.nyaitterAuth.allowSignup', true))),
	        ),
	      },
	      google: {
	        enabled: envBoolean(
	          'AUTH_METHOD_GOOGLE_ENABLED',
	          envBoolean('AUTH_GOOGLE_ENABLED', get('auth.methods.google.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_GOOGLE_ALLOW_SIGNUP',
	          envBoolean('AUTH_GOOGLE_ALLOW_SIGNUP', get('auth.methods.google.allowSignup', true)),
	        ),
	        clientId: String(
	          process.env.GOOGLE_CLIENT_ID || get('auth.methods.google.clientId', ''),
	        ).trim(),
	        clientSecret: String(
	          process.env.GOOGLE_CLIENT_SECRET || get('auth.methods.google.clientSecret', ''),
	        ).trim(),
	        redirectUri: String(
	          process.env.GOOGLE_REDIRECT_URI || get('auth.methods.google.redirectUri', ''),
	        ).trim(),
	      },
	      microsoft: {
	        enabled: envBoolean(
	          'AUTH_METHOD_MICROSOFT_ENABLED',
	          envBoolean('AUTH_MICROSOFT_ENABLED', get('auth.methods.microsoft.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_MICROSOFT_ALLOW_SIGNUP',
	          envBoolean('AUTH_MICROSOFT_ALLOW_SIGNUP', get('auth.methods.microsoft.allowSignup', true)),
	        ),
	        clientId: String(
	          process.env.MICROSOFT_CLIENT_ID || get('auth.methods.microsoft.clientId', ''),
	        ).trim(),
	        clientSecret: String(
	          process.env.MICROSOFT_CLIENT_SECRET || get('auth.methods.microsoft.clientSecret', ''),
	        ).trim(),
	        redirectUri: String(
	          process.env.MICROSOFT_REDIRECT_URI || get('auth.methods.microsoft.redirectUri', ''),
	        ).trim(),
	        tenant: String(
	          process.env.MICROSOFT_TENANT || get('auth.methods.microsoft.tenant', 'common'),
	        ).trim() || 'common',
	      },
	      github: {
	        contributorBadge: envBoolean('NYAITTER_CONTRIBUTOR_BADGE_ENABLED', get('auth.methods.github.contributorBadge', true)),
	        enabled: envBoolean(
	          'AUTH_METHOD_GITHUB_ENABLED',
	          envBoolean('AUTH_GITHUB_ENABLED', get('auth.methods.github.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_GITHUB_ALLOW_SIGNUP',
	          envBoolean('AUTH_GITHUB_ALLOW_SIGNUP', get('auth.methods.github.allowSignup', true)),
	        ),
	        clientId: String(
	          process.env.GITHUB_CLIENT_ID || get('auth.methods.github.clientId', ''),
	        ).trim(),
	        clientSecret: String(
	          process.env.GITHUB_CLIENT_SECRET || get('auth.methods.github.clientSecret', ''),
	        ).trim(),
	        redirectUri: String(
	          process.env.GITHUB_REDIRECT_URI || get('auth.methods.github.redirectUri', ''),
	        ).trim(),
	      },
	      telegram: {
	        enabled: envBoolean(
	          'AUTH_METHOD_TELEGRAM_ENABLED',
	          envBoolean('AUTH_TELEGRAM_ENABLED', get('auth.methods.telegram.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_TELEGRAM_ALLOW_SIGNUP',
	          envBoolean('AUTH_TELEGRAM_ALLOW_SIGNUP', get('auth.methods.telegram.allowSignup', true)),
	        ),
	        botToken: String(
	          process.env.TELEGRAM_BOT_TOKEN || get('auth.methods.telegram.botToken', ''),
	        ).trim(),
	        botUsername: String(
	          process.env.TELEGRAM_BOT_USERNAME || get('auth.methods.telegram.botUsername', ''),
	        ).trim().replace(/^@/, ''),
	      },
	      whatsapp: {
	        enabled: envBoolean(
	          'AUTH_METHOD_WHATSAPP_ENABLED',
	          envBoolean('AUTH_WHATSAPP_ENABLED', get('auth.methods.whatsapp.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_WHATSAPP_ALLOW_SIGNUP',
	          envBoolean('AUTH_WHATSAPP_ALLOW_SIGNUP', get('auth.methods.whatsapp.allowSignup', true)),
	        ),
	        phoneNumberId: String(
	          process.env.WHATSAPP_PHONE_NUMBER_ID || get('auth.methods.whatsapp.phoneNumberId', ''),
	        ).trim(),
	        accessToken: String(
	          process.env.WHATSAPP_ACCESS_TOKEN || get('auth.methods.whatsapp.accessToken', ''),
	        ).trim(),
	        templateName: String(
	          process.env.WHATSAPP_AUTH_TEMPLATE_NAME || get('auth.methods.whatsapp.templateName', ''),
	        ).trim(),
	        templateLanguage: String(
	          process.env.WHATSAPP_AUTH_TEMPLATE_LANGUAGE || get('auth.methods.whatsapp.templateLanguage', 'ja'),
	        ).trim() || 'ja',
	      },
	      atten: {
	        enabled: envBoolean(
	          'AUTH_METHOD_ATTEN_ENABLED',
	          envBoolean('AUTH_ATTEN_ENABLED', get('auth.methods.atten.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_ATTEN_ALLOW_SIGNUP',
	          envBoolean('AUTH_ATTEN_ALLOW_SIGNUP', get('auth.methods.atten.allowSignup', true)),
	        ),
	        apiBaseUrl: String(
	          process.env.AUTH_METHOD_ATTEN_API_BASE_URL || get('auth.methods.atten.apiBaseUrl', 'https://api.atten.win'),
	        ).trim(),
	        accessToken: String(
	          process.env.AUTH_METHOD_ATTEN_ACCESS_TOKEN || get('auth.methods.atten.accessToken', ''),
	        ).trim(),
	        refreshToken: String(
	          process.env.AUTH_METHOD_ATTEN_REFRESH_TOKEN || get('auth.methods.atten.refreshToken', ''),
	        ).trim(),
	        serviceUsername: String(
	          process.env.AUTH_METHOD_ATTEN_SERVICE_USERNAME || get('auth.methods.atten.serviceUsername', ''),
	        ).trim(),
	        actingUserId: String(
	          process.env.AUTH_METHOD_ATTEN_ACTING_USER_ID || get('auth.methods.atten.actingUserId', ''),
	        ).trim(),
	        codeExpiryMinutes: envNonNegativeInteger(
	          'AUTH_METHOD_ATTEN_CODE_EXPIRY_MINUTES',
	          get('auth.methods.atten.codeExpiryMinutes', 10),
	        ),
	        codeLength: envNonNegativeInteger(
	          'AUTH_METHOD_ATTEN_CODE_LENGTH',
	          get('auth.methods.atten.codeLength', 6),
	        ),
	      },
	      device: {
	        enabled: envBoolean(
	          'AUTH_METHOD_DEVICE_ENABLED',
	          envBoolean('AUTH_DEVICE_ENABLED', get('auth.methods.device.enabled', false)),
	        ),
	      },
	      oauth: {
	        enabled: envBoolean(
	          'AUTH_METHOD_OAUTH_ENABLED',
	          envBoolean('AUTH_OAUTH_ENABLED', get('auth.methods.oauth.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_OAUTH_ALLOW_SIGNUP',
	          envBoolean('AUTH_OAUTH_ALLOW_SIGNUP', get('auth.methods.oauth.allowSignup', true)),
	        ),
	        providers: get('auth.methods.oauth.providers', {}),
	      },
	      password: {
	        enabled: envBoolean(
	          'AUTH_METHOD_PASSWORD_ENABLED',
	          envBoolean('AUTH_PASSWORD_ENABLED', get('auth.methods.password.enabled', false)),
	        ),
	        allowSignup: envBoolean(
	          'AUTH_METHOD_PASSWORD_ALLOW_SIGNUP',
	          envBoolean('AUTH_PASSWORD_ALLOW_SIGNUP', get('auth.methods.password.allowSignup', true)),
	        ),
	      },
	    },
	    scratchVerification: {
	      ipRestrictionEnabled: envBoolean(
	        'SCRATCH_IP_RESTRICTION_ENABLED',
	        get('auth.methods.scratch.ipRestrictionEnabled', get('auth.scratchVerification.ipRestrictionEnabled', true)),
	      ),
	      rejectNewScratcher: envBoolean(
	        'SCRATCH_REJECT_NEW_SCRATCHER',
	        get('auth.methods.scratch.rejectNewScratcher', get('auth.scratchVerification.rejectNewScratcher', true)),
	      ),
	      rejectStudentAccounts: envBoolean(
	        'SCRATCH_REJECT_STUDENT_ACCOUNTS',
	        get('auth.methods.scratch.rejectStudentAccounts', get('auth.scratchVerification.rejectStudentAccounts', true)),
	      ),
	      minQualifiedFollowers: envNonNegativeInteger(
	        'SCRATCH_MIN_QUALIFIED_FOLLOWERS',
	        get('auth.methods.scratch.minQualifiedFollowers', get('auth.scratchVerification.minQualifiedFollowers', 25)),
	      ),
	    },
	    // 不明な場所からのログインで締め出された利用者が、待機期間を経てアクセスを復旧する機能。
	    // 信頼度が高いほど待機期間を短くし、期間中はブロックの機会を毎日通知する。
	    accountRecovery: {
	      enabled: envBoolean(
	        'AUTH_ACCOUNT_RECOVERY_ENABLED',
	        get('auth.accountRecovery.enabled', true),
	      ),
	      minWaitHours: envNonNegativeInteger(
	        'AUTH_ACCOUNT_RECOVERY_MIN_WAIT_HOURS',
	        get('auth.accountRecovery.minWaitHours', 24),
	      ),
	      maxWaitHours: envNonNegativeInteger(
	        'AUTH_ACCOUNT_RECOVERY_MAX_WAIT_HOURS',
	        get('auth.accountRecovery.maxWaitHours', 168),
	      ),
	      notificationIntervalHours: envNonNegativeInteger(
	        'AUTH_ACCOUNT_RECOVERY_NOTIFICATION_INTERVAL_HOURS',
	        get('auth.accountRecovery.notificationIntervalHours', 24),
	      ),
	      maxNotifications: envNonNegativeInteger(
	        'AUTH_ACCOUNT_RECOVERY_MAX_NOTIFICATIONS',
	        get('auth.accountRecovery.maxNotifications', 3),
	      ),
	      approvalValidityHours: envNonNegativeInteger(
	        'AUTH_ACCOUNT_RECOVERY_APPROVAL_VALIDITY_HOURS',
	        get('auth.accountRecovery.approvalValidityHours', 24),
	      ),
	    },
	  },

  autoMod: (() => {
    const provider = String(readSetting(['AUTOMOD_AI_PROVIDER', 'AUTOMOD_PROVIDER'], ['autoMod.aiProvider', 'autoMod.provider', 'automod.provider'], 'auto')).trim().toLowerCase();
    const model = readSetting(['AUTOMOD_AI_MODEL', 'AUTOMOD_MODEL'], ['autoMod.aiModel', 'autoMod.model', 'automod.model', 'geminiModeration.model'], 'logfare/auto');
    const prompt = readSetting(['AUTOMOD_PROMPT', 'AUTOMOD_MOD_PROMPT', 'GEMINI_MOD_PROMPT'], ['autoMod.prompt', 'automod.prompt', 'geminiModeration.prompt'], '');
    const reasoningEffort = String(readSetting(['AUTOMOD_REASONING_EFFORT'], ['autoMod.reasoningEffort', 'automod.reasoningEffort'], ''));
    const modeRaw = String(readSetting(['AUTOMOD_MODE'], ['autoMod.mode', 'automod.mode'], 'v2')).trim().toLowerCase();
    const mode = resolveAutoModMode({ mode: modeRaw });
    if (mode !== modeRaw) console.warn(`[config] AUTOMOD_MODE must be off, legacy, or v2; using off.`);
    const authorAgeRaw = String(readSetting(['AUTOMOD_AUTHOR_AGE'], ['autoMod.authorAge', 'automod.authorAge'], 'on')).trim().toLowerCase();
    if (!['on', 'off'].includes(authorAgeRaw)) console.warn(`[config] AUTOMOD_AUTHOR_AGE must be on or off; using on.`);
    const toolCallRaw = String(readSetting(['AUTOMOD_TOOL_CALL'], ['autoMod.toolCall', 'automod.toolCall'], 'on')).trim().toLowerCase();
    if (!['on', 'off'].includes(toolCallRaw)) console.warn(`[config] AUTOMOD_TOOL_CALL must be on or off; using on.`);
    const actionsRaw = String(readSetting(['AUTOMOD_ACTIONS'], ['autoMod.actions', 'automod.actions'], 'on')).trim().toLowerCase();
    if (!['on', 'off'].includes(actionsRaw)) console.warn(`[config] AUTOMOD_ACTIONS must be on or off; using on.`);
    const ageRatingActionsRaw = String(readSetting(['AUTOMOD_AGE_RATING_ACTIONS'], ['autoMod.ageRatingActions', 'automod.ageRatingActions'], 'off')).trim().toLowerCase();
    if (!['on', 'off'].includes(ageRatingActionsRaw)) console.warn(`[config] AUTOMOD_AGE_RATING_ACTIONS must be on or off; using off.`);
    const providers = aiProviderSettings();
    return {
      provider, model, prompt, reasoningEffort, mode,
      authorAge: authorAgeRaw !== 'off',
      toolCall: toolCallRaw !== 'off',
      actions: actionsRaw !== 'off',
      ageRatingActions: ageRatingActionsRaw === 'on',
      toolMaxTurns: exactIntegerSetting(
        'AutoMod tool max turns',
        ['AUTOMOD_TOOL_MAX_TURNS'],
        ['autoMod.toolMaxTurns', 'automod.toolMaxTurns'],
        0,
        0,
      ),
		      maxImages: exactIntegerSetting(
		        'AutoMod max images',
		        ['AUTOMOD_MAX_IMAGES', 'AUTOMOD_MOD_MAX_IMAGES', 'GEMINI_MOD_MAX_IMAGES'],
		        ['autoMod.maxImages', 'automod.maxImages', 'geminiModeration.maxImages'],
		        0,
		        0,
		      ),
		      maxPendingJobs: exactIntegerSetting(
		        'AutoMod max pending jobs',
		        ['AUTOMOD_MAX_PENDING_JOBS', 'AUTOMOD_MOD_MAX_PENDING_JOBS', 'GEMINI_MOD_MAX_PENDING_JOBS'],
		        ['autoMod.maxPendingJobs', 'automod.maxPendingJobs', 'geminiModeration.maxPendingJobs'],
		        500,
		        1,
		      ),
		      maxConcurrent: exactIntegerSetting(
		        'AutoMod max concurrent',
		        ['AUTOMOD_MAX_CONCURRENT'],
		        ['autoMod.maxConcurrent', 'automod.maxConcurrent'],
		        1,
		        1,
		      ),
      enabled: providers.some(item => provider === 'auto' || item.type === provider || item.id.toLowerCase() === provider),
    };
  })(),

  translation: (() => {
    const provider = String(readSetting(['TRANSLATION_AI_PROVIDER', 'TRANSLATION_PROVIDER'], ['translation.aiProvider', 'translation.provider'], 'auto')).trim().toLowerCase();
    const model = readSetting(['TRANSLATION_AI_MODEL', 'TRANSLATION_MODEL'], ['translation.aiModel', 'translation.model'], 'logfare/auto');
    const reasoningEffort = String(readSetting(['TRANSLATION_REASONING_EFFORT'], ['translation.reasoningEffort'], ''));
    const similarityRaw = Number(readSetting(['TRANSLATION_SIMILARITY_THRESHOLD'], ['translation.similarityThreshold'], 0.9));
    return {
      provider, model, reasoningEffort,
      maxConcurrent: exactIntegerSetting(
        'Translation max concurrent',
        ['TRANSLATION_MAX_CONCURRENT'],
        ['translation.maxConcurrent'],
        5,
        1,
      ),
      maxTextLength: exactIntegerSetting(
        'Translation max text length',
        ['TRANSLATION_MAX_TEXT_LENGTH'],
        ['translation.maxTextLength'],
        5000,
        1,
      ),
      queueTimeoutMs: exactIntegerSetting(
        'Translation queue timeout ms',
        ['TRANSLATION_QUEUE_TIMEOUT_MS'],
        ['translation.queueTimeoutMs'],
        30000,
        1,
      ),
      maxQueueLength: exactIntegerSetting(
        'Translation max queue length',
        ['TRANSLATION_MAX_QUEUE_LENGTH'],
        ['translation.maxQueueLength'],
        50,
        1,
      ),
      similarityThreshold: Number.isFinite(similarityRaw) && similarityRaw >= 0 && similarityRaw <= 1 ? similarityRaw : 0.9,
    };
  })(),

  decorations: (() => {
    const provider = String(readSetting(['DECORATIONS_AI_PROVIDER'], ['decorations.aiProvider', 'decorations.provider'], 'auto')).trim().toLowerCase();
    const model = readSetting(['DECORATIONS_AI_MODEL'], ['decorations.aiModel', 'decorations.model'], 'logfare/auto');
    const reasoningEffort = String(readSetting(['DECORATIONS_REASONING_EFFORT'], ['decorations.reasoningEffort'], ''));
    return {
      provider, model, reasoningEffort,
      maxConcurrent: exactIntegerSetting(
        'Decorations max concurrent',
        ['NYAITTER_LIMIT_DECORATIONS_CONCURRENCY'],
        ['decorations.maxConcurrent'],
        2,
        1,
      ),
      queueTimeoutMs: exactIntegerSetting(
        'Decorations queue timeout ms',
        ['NYAITTER_LIMIT_DECORATIONS_QUEUE_TIMEOUT_MS'],
        ['decorations.queueTimeoutMs'],
        30000,
        1,
      ),
      maxQueueLength: exactIntegerSetting(
        'Decorations max queue length',
        ['NYAITTER_LIMIT_DECORATIONS_QUEUE_LENGTH'],
        ['decorations.maxQueueLength'],
        50,
        1,
      ),
    };
  })(),

  ageVerify: (() => {
    const unknownRaw = String(readSetting(['AGE_VERIFY_UNKNOWN'], ['ageVerify.unknown'], 'mask')).trim().toLowerCase();
    if (!['mask', 'none', 'warn'].includes(unknownRaw)) console.warn(`[config] AGE_VERIFY_UNKNOWN must be mask or none; using mask.`);
    return {
      margin: exactIntegerSetting(
        'Age verify margin',
        ['AGE_VERIFY_MARGIN'],
        ['ageVerify.margin'],
        5,
        0,
      ),
      unknown: unknownRaw === 'none' ? 'none' : 'mask',
      postMinSamples: exactIntegerSetting(
        'Age post min samples',
        ['AGE_POST_MIN_SAMPLES'],
        ['ageVerify.postMinSamples'],
        5,
        1,
      ),
    };
  })(),

		  get geminiModeration() {
		    return this.autoMod;
		  },

		  moderation: {
		    descriptionMaxLength: exactIntegerSetting(
		      'moderation description max length',
		      ['REPORT_DESCRIPTION_MAX_LENGTH', 'MODERATION_DESCRIPTION_MAX_LENGTH'],
		      ['moderation.descriptionMaxLength', 'limits.reportDescriptionLength'],
		      2000,
		      1,
		    ),
		    reassignAfterMs: exactIntegerSetting(
		      'moderation reassign after ms',
		      ['REPORT_REASSIGN_AFTER_MS', 'MODERATION_REASSIGN_AFTER_MS'],
		      ['moderation.reassignAfterMs'],
		      24 * 60 * 60 * 1000,
		      1000,
		    ),
		  },

		  // VAPID private keys must only be supplied through environment variables
		  // in production. The public key is exposed only to authenticated clients.
		  push: {

	    vapidSubject: process.env.VAPID_SUBJECT || get('push.vapidSubject', ''),
	    vapidPublicKey: process.env.VAPID_PUBLIC_KEY || get('push.vapidPublicKey', ''),
	    vapidPrivateKey: process.env.VAPID_PRIVATE_KEY || get('push.vapidPrivateKey', ''),
	  },

	  inMemory: {
    initialUserId: get('inMemory.initialUserId', 0),
  },

  database: {
    adapter: process.env.DB_ADAPTER || get('database.adapter', 'memory'),
    postgres: {
      ...get('database.postgres', {}),
      connectionString: process.env.DATABASE_URL || process.env.POSTGRES_URL || get('database.postgres.connectionString', ''),
      sslCa: process.env.POSTGRES_SSL_CA || get('database.postgres.sslCa', ''),
      poolSize: postgresPoolSize,
      poolMax: postgresPoolMax,
      poolMin: Math.min(20, Math.max(1, Math.floor(Number(process.env.POSTGRES_POOL_MIN || get('database.postgres.poolMin', 2)) || 2))),
      poolIdleTimeoutMs: Math.min(86400000, Math.max(1000, Math.floor(Number(process.env.POSTGRES_POOL_IDLE_TIMEOUT_MS || get('database.postgres.poolIdleTimeoutMs', 60000)) || 60000))),
      poolMaxLifetimeSeconds: Math.min(86400, Math.max(60, Math.floor(Number(process.env.POSTGRES_POOL_MAX_LIFETIME_SECONDS || get('database.postgres.poolMaxLifetimeSeconds', 1800)) || 1800))),
      connectionTimeoutMs: Math.min(60000, Math.max(1000, Math.floor(Number(process.env.POSTGRES_CONNECTION_TIMEOUT_MS || get('database.postgres.connectionTimeoutMs', 15000)) || 15000))),
      transactionRetries: Math.min(10, Math.max(0, Math.floor(Number(process.env.POSTGRES_TRANSACTION_RETRIES || get('database.postgres.transactionRetries', 5)) || 0))),
      retryBaseDelayMs: Math.min(5000, Math.max(10, Math.floor(Number(process.env.POSTGRES_RETRY_BASE_DELAY_MS || get('database.postgres.retryBaseDelayMs', 50)) || 10))),
    },
    d1: {
      ...get('database.d1', {}),
      workerUrl: process.env.D1_WORKER_URL || get('database.d1.workerUrl', ''),
      // 認証トークンは本番では必ず環境変数から注入する。
      authToken: process.env.D1_WORKER_TOKEN || get('database.d1.authToken', ''),
      requestTimeoutMs: Math.min(60000, Math.max(100, Math.floor(Number(process.env.D1_REQUEST_TIMEOUT_MS || get('database.d1.requestTimeoutMs', 10000)) || 10000))),
      retryAttempts: Math.min(4, Math.max(0, Math.floor(Number(process.env.D1_RETRY_ATTEMPTS || get('database.d1.retryAttempts', 1)) || 0))),
      retryBaseDelayMs: Math.min(5000, Math.max(0, Math.floor(Number(process.env.D1_RETRY_BASE_DELAY_MS || get('database.d1.retryBaseDelayMs', 120)) || 0))),
      readCacheSeconds: Math.min(60, Math.max(0, Math.floor(Number(process.env.D1_READ_CACHE_SECONDS || get('database.d1.readCacheSeconds', 0)) || 0))),
      maxReadCacheEntries: Math.min(5000, Math.max(1, Math.floor(Number(process.env.D1_READ_CACHE_MAX_ENTRIES || get('database.d1.maxReadCacheEntries', 500)) || 500))),
      batchMaxItems: Math.min(500, Math.max(1, Math.floor(Number(process.env.D1_BATCH_MAX_ITEMS || get('database.d1.batchMaxItems', 100)) || 100))),
    },
  },

		storage: {
			adapter: process.env.STORAGE_ADAPTER || get('storage.adapter', 'local'),
			userQuotaMB: Math.min(102400, Math.max(1, Math.floor(Number(
				process.env.STORAGE_USER_QUOTA_MB || get('storage.userQuotaMB', 1024),
			) || 1024))),
			local: get('storage.local', { uploadDir: './uploads' }),
		r2: {
			...get('storage.r2', {}),
			cacheControl: process.env.R2_CACHE_CONTROL || get('storage.r2.cacheControl', 'public, max-age=31536000, immutable'),
			signedUrlCacheSeconds: Math.max(0, Number(process.env.R2_SIGNED_URL_CACHE_SECONDS || get('storage.r2.signedUrlCacheSeconds', 300)) || 0),
			signedUrlCacheMaxEntries: Math.min(10000, Math.max(1, Math.floor(Number(process.env.R2_SIGNED_URL_CACHE_MAX_ENTRIES || get('storage.r2.signedUrlCacheMaxEntries', 2000)) || 2000))),
			retryAttempts: Math.max(0, Number(process.env.R2_RETRY_ATTEMPTS || get('storage.r2.retryAttempts', 2)) || 0),
				retryBaseDelayMs: Math.max(0, Number(process.env.R2_RETRY_BASE_DELAY_MS || get('storage.r2.retryBaseDelayMs', 120)) || 0),
				deleteConcurrency: Math.min(32, Math.max(1, Math.floor(Number(process.env.R2_DELETE_CONCURRENCY || get('storage.r2.deleteConcurrency', 8)) || 8))),
			},
	},

  logging: {
    level: process.env.LOG_LEVEL || get('logging.level', 'info'),
    pretty: get('logging.pretty', true),
    requestIdHeader: get('logging.requestIdHeader', 'x-request-id'),
  },

  rateLimit: {
    enabled: envBoolean('NYAITTER_RATE_LIMIT_ENABLED', get('rateLimit.enabled', true)),
    maxTrackedKeys: exactIntegerSetting(
      'rate limit max tracked keys',
      ['NYAITTER_RATE_LIMIT_MAX_TRACKED_KEYS'],
      ['rateLimit.maxTrackedKeys'],
      10000,
      100,
    ),
    general: rateLimitSetting({
      label: 'general rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_GENERAL',
      configPath: 'rateLimit.general',
      defaultWindow: '1min',
      defaultMax: 600,
      legacyWindowPaths: ['rateLimit.windowMs'],
      legacyMaxPaths: ['rateLimit.max'],
    }),
    auth: rateLimitSetting({
      label: 'auth rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_AUTH',
      configPath: 'rateLimit.auth',
      defaultWindow: '1min',
      defaultMax: 60,
      legacyWindowEnv: ['RATE_LIMIT_AUTH_WINDOW_MS'],
      legacyMaxEnv: ['RATE_LIMIT_AUTH_MAX'],
    }),
    authAttempt: rateLimitSetting({
      label: 'auth attempt rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_AUTH_ATTEMPT',
      configPath: 'rateLimit.authAttempt',
      defaultWindow: '1min',
      defaultMax: 10,
    }),
    postWrite: rateLimitSetting({
      label: 'post write rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_POST_WRITE',
      configPath: 'rateLimit.postWrite',
      defaultWindow: '1min',
      defaultMax: 24,
    }),
    profileUpdate: rateLimitSetting({
      label: 'profile update rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_PROFILE_UPDATE',
      configPath: 'rateLimit.profileUpdate',
      defaultWindow: '1min',
      defaultMax: 16,
    }),
    dmSend: rateLimitSetting({
      label: 'DM send rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_DM_SEND',
      configPath: 'rateLimit.dmSend',
      defaultWindow: '1min',
      defaultMax: 30,
    }),
    upload: rateLimitSetting({
      label: 'upload rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_UPLOAD',
      configPath: 'rateLimit.upload',
      defaultWindow: '1min',
      defaultMax: 24,
    }),
    notification: rateLimitSetting({
      label: 'notification rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_NOTIFICATION',
      configPath: 'rateLimit.notification',
      defaultWindow: '1min',
      defaultMax: 48,
    }),
    reportCreate: rateLimitSetting({
      label: 'report create rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_REPORT_CREATE',
      configPath: 'rateLimit.reportCreate',
      defaultWindow: '1min',
      defaultMax: 10,
    }),
    reportAction: rateLimitSetting({
      label: 'report action rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_REPORT_ACTION',
      configPath: 'rateLimit.reportAction',
      defaultWindow: '1min',
      defaultMax: 30,
    }),
    verificationApplication: rateLimitSetting({
      label: 'verification application rate limit',
      envPrefix: 'NYAITTER_RATE_LIMIT_VERIFICATION_APPLICATION',
      configPath: 'rateLimit.verificationApplication',
      defaultWindow: '1min',
      defaultMax: 5,
    }),
  },

  security: {
    clientAssetOrigins: normalizeAdvertisingOrigins(
      process.env.NYAITTER_CLIENT_ASSET_CSP_ORIGINS ?? get('security.clientAssetOrigins', []),
      'security.clientAssetOrigins',
    ),
    advertisingOrigins: (() => {
      let origins = get('security.advertisingOrigins', {});
      const envValue = process.env.NYAITTER_ADVERTISING_CSP_ORIGINS;
      if (envValue !== undefined) {
        try { origins = JSON.parse(envValue); }
        catch (_) { console.warn('[config] NYAITTER_ADVERTISING_CSP_ORIGINS must be a JSON object; ignoring it.'); origins = {}; }
      }
      return normalizeAdvertisingSources(origins);
    })(),
    hsts: {
      // HTTPS終端を前提とする本番ではHSTSを既定で有効化する。
      enabled: get('security.hsts.enabled', isProduction),
      maxAge: get('security.hsts.maxAge', 31536000),
      includeSubDomains: get('security.hsts.includeSubDomains', true),
    },
    helmet: {
      enabled: get('security.helmet.enabled', false),
    },
  },

  health: {
    detailed: get('health.detailed', false),
  },

  apiDocs: {
    enabled: envBoolean('NYAITTER_API_DOCS_ENABLED', get('apiDocs.enabled', false)),
  },

  presence: {
    afkThresholdMs: Math.min(3600000, Math.max(1000, Math.floor(Number(process.env.NYAITTER_PRESENCE_AFK_MS || get('presence.afkThresholdMs', 300000)) || 300000))),
  },

  rules: {
    filePath: String(
      process.env.RULES_FILE_PATH
      || process.env.RULE_FILE_PATH
      || get('rules.filePath', get('rulesFilePath', 'rule.nd')),
    ).trim(),
  },

  federation: {
    // PUBLIC_URL is optional. When absent, public URLs are derived from each
    // request's protocol and host (with proxy headers honored only if trustProxy is enabled).
    publicUrl: process.env.PUBLIC_URL || get('federation.publicUrl', ''),
    domain: process.env.SERVER_DOMAIN || get('federation.domain', 'example.com'),
    allow_external_login: get('federation.allow_external_login', true),
    trusted_servers: get('federation.trusted_servers', []),
  },

  turnstile: {
    // Cloudflare Turnstile. secret は /server/auth/scratch/generate を保護するための
    // サーバー側の鍵です。siteKey はクライアントが widget を描画する際に使えますが、
    // 通常は page/config.js の turnstileSiteKey をクライアント側で指定します。
    secret: turnstileSecretKey,
    siteKey: process.env.TURNSTILE_SITE_KEY || get('turnstile.siteKey', ''),
    enabled: Boolean(turnstileSecretKey),
  },

  // 共有サーバー（OGP/埋め込み）の公開URL。新名 SHARE_URL / share.url を優先し、
  // 旧名 POST_SHARE_URL / postShareUrl も受け付ける。両プロパティに同じ値を入れる。
  shareUrl: shareUrlSetting,
  postShareUrl: shareUrlSetting,

  // 共有サーバーの待ち受けポート。新名 SHARE_PORT / share.port を優先し、
  // 旧名 POST_SHARE_PORT / postSharePort / posts.sharePort も受け付ける。
  sharePort: sharePortSetting,
  postSharePort: sharePortSetting,

  // 共有サーバーの待ち受けホスト。未設定ならメインと同じ。
  shareHost: String(shareHostSetting || '').trim(),
  postShareHost: String(shareHostSetting || '').trim(),
  shareListenHost: shareListenHost,
  postShareListenHost: shareListenHost,

  // 再起動中の待ち受けを担うゲートの設定。
  restartGate: restartGateSettings,

  // スペースの音声通話（WebRTC）。
  // ICE サーバーは TURN 認証情報付きのものを推奨。未指定の場合は公開 STUN のみを使う。
  spaces: {
    iceServers: (() => {
      // SPACES_ICE_SERVERS に JSON を渡すと config.json より優先される（TURN 追加用）。
      let raw = get('spaces.iceServers', [
        { urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] },
      ]);
      if (process.env.SPACES_ICE_SERVERS) {
        try { raw = JSON.parse(process.env.SPACES_ICE_SERVERS); }
        catch (error) { console.warn('[config] SPACES_ICE_SERVERS must be valid JSON; using configured default.'); }
      }
      if (!Array.isArray(raw)) return [];
      return raw
        .map((entry) => {
          if (typeof entry === 'string') return { urls: entry };
          if (!entry || !entry.urls) return null;
          return {
            urls: entry.urls,
            username: entry.username || undefined,
            credential: entry.credential || undefined,
          };
        })
        .filter(Boolean)
        .slice(0, 8);
    })(),
    iceTransportPolicy: process.env.SPACES_ICE_TRANSPORT_POLICY || get('spaces.iceTransportPolicy', 'all'),
    // 通話の RTP を単一トランスポートへ集約し、ICE candidate 数・SDP サイズを削減する。
    bundlePolicy: (() => {
      const value = process.env.SPACES_BUNDLE_POLICY || get('spaces.bundlePolicy', 'max-bundle');
      return ['balanced', 'max-compat', 'max-bundle'].includes(value) ? value : 'max-bundle';
    })(),
    rtcpMuxPolicy: (() => {
      const value = process.env.SPACES_RTCP_MUX_POLICY || get('spaces.rtcpMuxPolicy', 'require');
      return ['negotiate', 'require'].includes(value) ? value : 'require';
    })(),
  },

  frontendUrl: process.env.FRONTEND_URL || get('frontendUrl', get('client.url', '')),

  raw: rawConfig,
};

function validateConfig() {
  const errors = [];
  const isProd = isProduction;

  if (isProd) {
    if (!config.turnstile?.secret) {
      console.warn('[config] WARNING: TURNSTILE_SECRET_KEY is not set in production');
    }

    if (config.server.trustProxy === false) {
      console.warn('[config] WARNING: server.trustProxy should be true when running behind a reverse proxy in production');
    }

    if (config.database.adapter === 'memory') {
      console.warn('[config] WARNING: Using in-memory database in production is not recommended');
    }

    if (!process.env.PUBLIC_URL && !config.federation.publicUrl) {
      errors.push('PUBLIC_URL or federation.publicUrl must be configured in production');
    }

    if (config.federation.allow_external_login && (config.federation.trusted_servers || []).length === 0) {
      console.warn('[config] External login is configured but no trusted_servers are defined; it will remain disabled');
    }
  }

  if (config.autoMod.prompt && !config.autoMod.enabled) {
    console.warn('[config] AutoMod is disabled; configure AI_PROVIDERS and select a matching AUTOMOD_AI_PROVIDER');
  }

  if (config.server.port < 1 || config.server.port > 65535) {
    errors.push('server.port must be between 1 and 65535');
  }
  if (config.userFiles.port && config.userFiles.port === config.server.port) {
    errors.push('userFiles.port must differ from server.port');
  }
  if (config.restartGate?.enabled) {
    const publicPorts = new Set(
      [config.server.port, config.userFiles.port, config.sharePort].filter(Boolean),
    );
    const internalPorts = [
      config.restartGate.internalPort,
      config.restartGate.userFilesInternalPort,
      config.restartGate.shareInternalPort,
    ].filter(Boolean);
    for (const port of internalPorts) {
      if (port < 1 || port > 65535) {
        errors.push('restartGate internal ports must be between 1 and 65535');
      } else if (publicPorts.has(port)) {
        errors.push('restartGate internal ports must differ from public ports');
      }
    }
    if (new Set(internalPorts).size !== internalPorts.length) {
      errors.push('restartGate internal ports must differ from each other');
    }
  }

  if (errors.length > 0) {
    console.error('[config] Configuration validation failed:');
    errors.forEach(e => console.error('  - ' + e));
    if (isProd) {
      process.exit(1);
    }
  }
}

validateConfig();

config.reputation = require('./utils/reputationPolicy').buildPolicy(rawConfig.reputation);
module.exports = config;
