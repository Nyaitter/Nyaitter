const webpush = require('web-push');
const config = require('../config');
const { isAllowedPushEndpoint, resolvePushEndpointAgent } = require('../utils/pushEndpoint');
const { signPushHandoff } = require('../utils/pushHandoff');
const { getApiPublicUrl } = require('../utils/nyaitterAddress');
const { getNotificationText, getNotificationActionText, getNotificationBodyText, getNotificationTargetHash } = require('../utils/notification');
const { isDmKeyProved } = require('../utils/dmKeyProof');

function getPushNotificationUrl(notification, userId = null) {
  const isCall = notification?.type === 'dm_call' || notification?.type === 'group_call';
  if (isCall && notification?.target?.kind === 'dm') {
    const id = encodeURIComponent(String(notification.target.id));
    const handoff = signPushHandoff({
      userId,
      notificationId: notification?.id ?? null,
      dmId: String(notification.target.id),
      type: notification.type,
    });
    const handoffParams = handoff
      ? `&push_handoff_signature=${encodeURIComponent(handoff.signature)}&push_handoff_exp=${encodeURIComponent(String(handoff.exp))}`
      : '';
    return `/?push_open_type=dm_call&push_open_target=${id}${handoffParams}#dm/${id}`;
  }
  return getNotificationTargetHash(notification?.target, notification?.from?.id);
}

function getPushIconUrl(notification, publicUrl = null) {
  const fromUserId = Number(notification?.from?.id);
  if (!Number.isInteger(fromUserId) || fromUserId < 1) return null;

  const origin = getApiPublicUrl();
  const apiEndpoint = config.server?.apiEndpoint === '/'
    ? ''
    : String(config.server?.apiEndpoint || '/server').replace(/\/+$/, '');
  return `${origin}${apiEndpoint}/api/users/${encodeURIComponent(String(fromUserId))}/icon`;
}

class PushNotificationService {
  constructor({ dbAdapter, pushConfig = {}, realtime = null, resolveEndpointAgent = null }) {
    this.dbAdapter = dbAdapter;
    this.config = pushConfig;
    this.realtime = realtime;
    this.resolveEndpointAgent = resolveEndpointAgent || resolvePushEndpointAgent;
    this.enabled = Boolean(
      pushConfig.vapidSubject
      && pushConfig.vapidPublicKey
      && pushConfig.vapidPrivateKey,
    );

    if (this.enabled) {
      try {
        webpush.setVapidDetails(
          pushConfig.vapidSubject,
          pushConfig.vapidPublicKey,
          pushConfig.vapidPrivateKey,
        );
      } catch (error) {
        this.enabled = false;
        console.warn('[push] Web Push configuration is invalid:', error.message);
      }
    } else {
      console.warn('[push] Web Push is disabled: VAPID_SUBJECT, VAPID_PUBLIC_KEY, and VAPID_PRIVATE_KEY are required.');
    }
  }

  getPublicConfiguration() {
    return {
      enabled: this.enabled,
      vapid_public_key: this.enabled ? this.config.vapidPublicKey : null,
    };
  }

  async sendNotificationToUser(userId, notification, { publicUrl = null } = {}) {
    if (!this.enabled) return { attempted: 0, delivered: 0, removed: 0 };

    const actionText = getNotificationActionText(notification);
    const bodyText = getNotificationBodyText(notification);
    const payload = JSON.stringify({
      title: actionText.slice(0, 100),
      body: bodyText.slice(0, 200),
      tag: notification?.id ? `notification-${notification.id}` : 'notification',
      url: getPushNotificationUrl(notification, userId),
      user_id: userId,
      notification_id: notification?.id || null,
      icon: getPushIconUrl(notification, publicUrl),
      target_post: notification?.target_post ? {
        id: notification.target_post.id,
        content: typeof notification.target_post.content === 'string'
          ? notification.target_post.content.slice(0, 200)
          : null,
      } : null,
    });
    const topic = notification?.id ? `nyaitter-${notification.id}`.slice(0, 32) : 'nyaitter-notification';
    return this._deliverPayload(userId, payload, topic);
  }

  async sendDmMessageToUser(userId, { dmId, sender = null, message = null } = {}) {
    if (!this.enabled) return { attempted: 0, delivered: 0, removed: 0 };

    const senderId = Number(sender?.id ?? message?.userid);
    const title = String(sender?.name || 'Nyaitter').slice(0, 100);
    const plainText = !message?.e2e && typeof message?.content === 'string'
      ? message.content.replace(/\s+/g, ' ').trim()
      : '';
    // 暗号化メッセージは封筒を端末へ渡し、Service Worker が復号して本文を出す。
    const envelope = message?.e2e && typeof message.e2e === 'object'
      && message.e2e.v === 2
      && Number.isInteger(message.e2e.kv)
      && typeof message.e2e.iv === 'string' && message.e2e.iv.length <= 64
      && typeof message.e2e.data === 'string' && message.e2e.data.length <= 8192
      ? {
        dm_id: String(dmId),
        v: message.e2e.v,
        kv: message.e2e.kv,
        iv: message.e2e.iv,
        data: message.e2e.data,
      }
      : null;
    const buildPayload = (body, dmE2e = null) => JSON.stringify({
      title,
      body: body.slice(0, 200),
      tag: `dm-${dmId}`,
      url: `#dm/${encodeURIComponent(String(dmId))}`,
      user_id: userId,
      notification_id: null,
      icon: Number.isInteger(senderId) && senderId > 0 ? getPushIconUrl({ from: { id: senderId } }) : null,
      target_post: null,
      ...(dmE2e ? { dm_e2e: dmE2e } : {}),
    });
    const topic = `nyaitter-dm-${dmId}`.slice(0, 32);
    if (!config.dm.e2eEnabled) {
      return this._deliverPayload(userId, buildPayload(plainText || '新しいメッセージが届きました'), topic);
    }
    if (!plainText && !envelope) {
      return this._deliverPayload(userId, buildPayload('新しいメッセージが届きました'), topic);
    }
    // 購読はセッションに紐付く。証明済みセッションの購読にだけ本文と封筒を入れ、
    // 未設定・未確認の購読には到着通知だけを送る。
    const provedPayload = buildPayload(plainText || '新しいメッセージが届きました', envelope);
    const unprovedPayload = buildPayload('新しいメッセージが届きました');
    return this._deliverPayload(userId, unprovedPayload, topic, async (subscription) => {
      try {
        return await isDmKeyProved(this.dbAdapter, userId, subscription.sessionToken)
          ? provedPayload
          : unprovedPayload;
      } catch (error) {
        console.warn('[push] Key proof check failed:', error.message);
        return unprovedPayload;
      }
    });
  }

  async _deliverPayload(userId, payload, topic, payloadForSubscription = null) {
    let subscriptions;
    try {
      subscriptions = await this.dbAdapter.getPushSubscriptions(userId);
    } catch (error) {
      console.warn('[push] Failed to load subscriptions:', error.message);
      return { attempted: 0, delivered: 0, removed: 0 };
    }

    const result = { attempted: subscriptions.length, delivered: 0, removed: 0, skipped: 0 };
    const sessionChecks = new Map();
    const sendSubscription = async (subscription) => {
      if (!isAllowedPushEndpoint(subscription.endpoint)) {
        result.skipped += 1;
        return;
      }
      if (!sessionChecks.has(subscription.sessionToken)) {
        sessionChecks.set(subscription.sessionToken,
          this._getSessionStatus(userId, subscription.sessionToken));
      }
      const sessionStatus = await sessionChecks.get(subscription.sessionToken);
      if (sessionStatus !== 'valid') {
        result.skipped += 1;
        if (sessionStatus === 'invalid') {
          try {
            await this.dbAdapter.deletePushSubscription(userId, subscription.endpoint);
            result.removed += 1;
          } catch (deleteError) {
            console.warn('[push] Failed to remove stale subscription:', deleteError.message);
          }
        }
        return;
      }

      // 本人のセッションがWebSocketで接続中なら、画面内のリアルタイム通知で
      // 受信できるため、Web Pushは送らない。購読に残るセッションは再ログインで
      // 変わるため、購読ごとの照合ではなく接続中のセッションで判定する。
      if (this._hasActiveSessionConnection(userId)) {
        console.debug('[push] suppressed: active realtime session userId=' + userId);
        result.skipped += 1;
        return;
      }

      // 送信先ホストの解決先が公開アドレスでない購読には送らない。
      const agent = await this.resolveEndpointAgent(subscription.endpoint).catch(() => null);
      if (!agent) {
        console.debug('[push] no agent for endpoint, skipping send userId=' + userId);
        result.skipped += 1;
        return;
      }

      try {
        const subscriptionPayload = payloadForSubscription
          ? await payloadForSubscription(subscription)
          : payload;
        await webpush.sendNotification(subscription, subscriptionPayload, {
          TTL: 300,
          urgency: 'normal',
          timeout: 10000,
          topic,
          agent,
        });
        result.delivered += 1;
      } catch (error) {
        const statusCode = Number(error?.statusCode || 0);
        if (statusCode === 404 || statusCode === 410) {
          try {
            await this.dbAdapter.deletePushSubscription(userId, subscription.endpoint);
            result.removed += 1;
          } catch (deleteError) {
            console.warn('[push] Failed to remove expired subscription:', deleteError.message);
          }
          return;
        }
        console.warn('[push] Delivery failed:', error.message || error);
      }
    };
    let nextIndex = 0;
    await Promise.all(Array.from({ length: Math.min(4, subscriptions.length) }, async () => {
      while (nextIndex < subscriptions.length) {
        const subscription = subscriptions[nextIndex++];
        await sendSubscription(subscription);
      }
    }));

    return result;
  }

  // 本人のセッションが接続中かどうか。連携アプリや Bot の接続は含めない。
  _hasActiveSessionConnection(userId) {
    const realtime = this.realtime;
    if (!realtime) return false;
    if (typeof realtime.hasActiveSessionConnection === 'function') {
      return realtime.hasActiveSessionConnection(userId);
    }
    return realtime.hasActiveConnection?.(userId) ?? false;
  }

  async _getSessionStatus(userId, sessionToken) {
    // 旧形式など、セッションに紐付かない購読には送信しない。
    if (!sessionToken) return 'invalid';
    if (typeof this.dbAdapter.getSessionByToken !== 'function') {
      console.warn('[push] Session validation is not supported by the active database adapter.');
      return 'unknown';
    }

    try {
      const session = await this.dbAdapter.getSessionByToken(sessionToken);
      if (!session || Number(session.userId) !== Number(userId)) return 'invalid';
      return 'valid';
    } catch (error) {
      // DBの一時障害時に誤送信しない。購読自体は回復後に利用できるよう削除しない。
      console.warn('[push] Session validation failed:', error.message);
      return 'unknown';
    }
  }
}

module.exports = PushNotificationService;
