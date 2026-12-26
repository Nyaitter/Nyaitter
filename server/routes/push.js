const api = require('../utils/ApiRegistry');
const config = require('../config');
const { isAllowedPushEndpoint } = require('../utils/pushEndpoint');
const { verifyPushHandoff } = require('../utils/pushHandoff');
const {
  requireAuth,
  extractToken,
  isSameOriginRequest,
} = require('../middleware/auth');
const SessionManager = require('../services/auth/SessionManager');
const { createKeyedLock } = require('../utils/keyedLock');

const runPushSubscriptionSerialized = createKeyedLock();

const router = api.createRouter({
  tag: 'push',
  basePath: '/push',
  description: 'Web Push 通知 API',
});

function getPushService(req) {
  return req.app.locals.pushNotificationService;
}

function requireSessionPrincipal(req, res, next) {
  if (req.user?.tokenType !== 'session') {
    return res.status(403).json({ error: 'Browser session authentication is required' });
  }
  return next();
}

function validateEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint.length < 16 || endpoint.length > 4096) return false;
  try {
    const url = new URL(endpoint);
    return isAllowedPushEndpoint(url.href);
  } catch (_) {
    return false;
  }
}

function validateKey(value, minLength, maxLength) {
  return typeof value === 'string'
    && value.length >= minLength
    && value.length <= maxLength
    && /^[A-Za-z0-9_-]+$/.test(value);
}

function normalizeSubscription(value) {
  if (!value || typeof value !== 'object') return null;
  const endpoint = value.endpoint;
  const keys = value.keys;
  if (!validateEndpoint(endpoint) || !keys || typeof keys !== 'object') return null;
  if (!validateKey(keys.p256dh, 32, 256) || !validateKey(keys.auth, 16, 128)) return null;

  const expirationTime = value.expirationTime == null ? null : Number(value.expirationTime);
  if (expirationTime != null && (!Number.isFinite(expirationTime) || expirationTime < 0)) return null;

  return {
    endpoint,
    expirationTime,
    keys: {
      p256dh: keys.p256dh,
      auth: keys.auth,
    },
  };
}

router.get({
  path: '/config',
  summary: 'Web Push 設定の取得',
  auth: 'session',
}, requireAuth, requireSessionPrincipal, async (req, res) => {
  const pushService = getPushService(req);
  const publicConfig = pushService?.getPublicConfiguration?.() || {
    enabled: false,
    vapid_public_key: null,
  };

  let subscriptionCount = 0;
  try {
    subscriptionCount = await req.app.locals.dbAdapter.countPushSubscriptions(req.user.id);
  } catch (error) {
    console.warn('[push] Failed to count subscriptions:', error.message);
  }

  res.json({
    ...publicConfig,
    subscription_count: subscriptionCount,
  });
});

router.post({
  path: '/handoff/verify',
  summary: 'プッシュ引き継ぎの署名確認',
  auth: 'session',
}, requireAuth, requireSessionPrincipal, async (req, res) => {
  if (!isSameOriginRequest(req)) {
    return res.status(403).json({ error: 'Cross-origin handoff verification requests are not allowed' });
  }

  // 引き継ぎは通知作成時に署名したものだけを受け付ける。
  // 署名・期限・本人のいずれかが合わなければ参加前画面へ進めない。
  const handoff = verifyPushHandoff({
    userId: req.body?.user_id,
    notificationId: req.body?.notification_id ?? null,
    dmId: req.body?.target_id,
    type: req.body?.type,
    exp: req.body?.exp,
    signature: req.body?.signature,
  });
  if (!handoff || handoff.userId !== Number(req.user.id)) {
    return res.status(403).json({ error: 'Invalid push handoff' });
  }
  res.json({ valid: true });
});

router.post({
  path: '/subscriptions',
  summary: 'Web Push 購読情報の登録',
  auth: 'session',
}, requireAuth, requireSessionPrincipal, async (req, res) => {
  if (!isSameOriginRequest(req)) {
    return res.status(403).json({ error: 'Cross-origin subscription requests are not allowed' });
  }

  const pushService = getPushService(req);
  if (!pushService?.enabled) {
    return res.status(503).json({ error: 'Web Push is not configured on this server' });
  }

  const subscription = normalizeSubscription(req.body?.subscription);
  if (!subscription) {
    let endpointHost = null;
    try {
      const rawEndpoint = req.body?.subscription?.endpoint;
      if (typeof rawEndpoint === 'string') endpointHost = new URL(rawEndpoint).hostname || null;
    } catch (_) {}
    console.warn('[push] Rejected subscription:', endpointHost ? `endpoint host ${endpointHost}` : 'malformed subscription');
    return res.status(400).json({ error: 'Invalid PushSubscription' });
  }

  const sessionToken = extractToken(req);
  if (!sessionToken) {
    return res.status(401).json({ error: 'セッショントークンが見つかりません' });
  }

  try {
    const db = req.app.locals.dbAdapter;
    const result = await runPushSubscriptionSerialized(String(req.user.id), async () => {
      const count = await db.countPushSubscriptions(req.user.id);
      if (count >= config.limits.pushSubscriptionsPerUser) {
        const exists = typeof db.hasPushSubscription === 'function'
          ? await db.hasPushSubscription(req.user.id, subscription.endpoint)
          : false;
        if (!exists) return { limitReached: true };
      }
      const stored = await db.upsertPushSubscription(req.user.id, {
        ...subscription,
        sessionToken: SessionManager.hashToken(sessionToken),
      });
      return { stored };
    });
    if (result.limitReached) {
      return res.status(409).json({ error: '通知を受け取る端末の上限に達しました' });
    }
    if (!result.stored) return res.status(404).json({ error: 'User not found' });
    return res.status(201).json({ success: true });
  } catch (error) {
    console.error('[push] Subscription save error:', error);
    return res.status(500).json({ error: 'Push subscription could not be saved' });
  }
});

router.delete({
  path: '/subscriptions',
  summary: 'Web Push 購読情報の削除',
  auth: 'session',
}, requireAuth, requireSessionPrincipal, async (req, res) => {
  if (!isSameOriginRequest(req)) {
    return res.status(403).json({ error: 'Cross-origin subscription requests are not allowed' });
  }

  const endpoint = req.body?.endpoint;
  if (!validateEndpoint(endpoint)) {
    return res.status(400).json({ error: 'Invalid subscription endpoint' });
  }

  try {
    await req.app.locals.dbAdapter.deletePushSubscription(req.user.id, endpoint);
    return res.json({ success: true });
  } catch (error) {
    console.error('[push] Subscription delete error:', error);
    return res.status(500).json({ error: 'Push subscription could not be removed' });
  }
});

module.exports = router;
