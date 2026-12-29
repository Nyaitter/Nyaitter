const NOTIFICATION_TYPES = new Set([
  'post',
  'reply',
  'repost',
  'mention',
  'like',
  'star',
  'follow',
  'dm_invite',
  'dm_removed',
  'dm_host_transfer',
  'dm_call',
  'group_call',
  'stage_invite',
  'group_invite',
  'group_join_request',
  'group_announcement',
  'admin_notice',
  'scheduled_post',
  'auto_moderation',
  'login_approval',
  'dm_key_code_setup',
  'dm_key_code_reset',
  'account_recovery',
  'moderation_assignment',
  'moderation_action_taken',
  'moderation_no_action',
  'moderation_action',
  'appeal_approved',
  'appeal_rejected',
  'verification_approved',
  'verification_rejected',
  'poll_ended',
  'badge_earned',
  'community_note',
  'note_rate',
]);

const TARGET_KINDS = new Set(['post', 'dm', 'user', 'route', 'stage']);
const STAGE_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function normalizeTarget(target, { postId = null, open = '' } = {}) {
  if (target && typeof target === 'object' && TARGET_KINDS.has(target.kind)) {
    if (target.kind === 'stage') {
      return typeof target.id === 'string' && STAGE_ID_PATTERN.test(target.id)
        ? { kind: 'stage', id: target.id }
        : null;
    }
    if (target.kind === 'route') {
      return typeof target.value === 'string' && target.value.startsWith('#')
        ? { kind: 'route', value: target.value }
        : null;
    }
    const id = Number(target.id);
    return Number.isInteger(id) && id >= 0 ? { kind: target.kind, id } : null;
  }

  const normalizedPostId = Number(postId);
  if (Number.isInteger(normalizedPostId) && normalizedPostId > 0) {
    return { kind: 'post', id: normalizedPostId };
  }
  if (typeof open === 'string' && open.startsWith('#')) {
    return { kind: 'route', value: open };
  }
  return null;
}

function getNotificationTargetHash(target, fallbackFromId = null) {
  if (!target) return fallbackFromId != null ? `#profile/${fallbackFromId}` : '#notifications';
  if (target.kind === 'post') return `#post/${target.id}`;
  if (target.kind === 'dm') return `#dm/${target.id}`;
  if (target.kind === 'user') return `#profile/${target.id}`;
  if (target.kind === 'stage') return `#stage/${target.id}`;
  if (target.kind === 'route' && typeof target.value === 'string' && target.value.startsWith('#')) {
    return target.value;
  }
  return fallbackFromId != null ? `#profile/${fallbackFromId}` : '#notifications';
}

function getNotificationActorLabel(notification) {
  const actor = notification?.from;
  if (actor?.name) return `@${actor.name}`;
  const actorId = actor?.id ?? notification?.fromUserId ?? notification?.from_user_id;
  return Number.isInteger(Number(actorId)) ? `@#${String(actorId).padStart(4, '0')}` : '誰か';
}

const MAX_NOTIFICATION_ACTORS = 100;

function normalizeNotificationActors(value) {
  let list = value;
  if (typeof list === 'string') {
    try {
      list = JSON.parse(list);
    } catch (_) {
      list = null;
    }
  }
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  const actors = [];
  for (const entry of list) {
    const id = Number(entry);
    if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    actors.push(id);
    if (actors.length >= MAX_NOTIFICATION_ACTORS) break;
  }
  return actors;
}

// いいねした人を集約行の先頭へ移し、新しい人なら総数を増やす。
function mergeNotificationActors(existingActors, existingCount, fromUserId) {
  const actors = normalizeNotificationActors(existingActors);
  const actorId = Number(fromUserId);
  let count = Number.isInteger(Number(existingCount)) && Number(existingCount) >= actors.length
    ? Number(existingCount)
    : actors.length;
  if (Number.isInteger(actorId) && actorId > 0) {
    const index = actors.indexOf(actorId);
    if (index === -1) {
      count += 1;
    } else {
      actors.splice(index, 1);
    }
    actors.unshift(actorId);
  }
  return { actors: actors.slice(0, MAX_NOTIFICATION_ACTORS), actorCount: count };
}

function getNotificationActionText(notification) {
  if (typeof notification?.message === 'string' && notification.message.trim()) {
    return notification.message.trim().split('\n')[0];
  }
  const actor = getNotificationActorLabel(notification);
  switch (notification?.type) {
    case 'post': return `${actor} さんが新しいポストを投稿しました。`;
    case 'reply': return `${actor} さんがあなたのポストに返信しました。`;
    case 'repost': return `${actor} さんがあなたのポストをリポストしました。`;
    case 'mention': return `${actor} さんがあなたをメンションしました。`;
    case 'like': {
      const actors = Array.isArray(notification?.actors) ? notification.actors : [];
      const count = Number(notification?.actor_count ?? notification?.actorCount) || actors.length;
      if (count >= 2 && actors.length >= 2) {
        const first = getNotificationActorLabel({ from: actors[0] });
        const second = getNotificationActorLabel({ from: actors[1] });
        return count === 2
          ? `${first} さん、${second} さんがあなたのポストにいいねしました。`
          : `${first} さん、${second} さん、他${count - 2}人があなたのポストにいいねしました。`;
      }
      return `${actor} さんがあなたのポストにいいねしました。`;
    }
    case 'star': return `${actor} さんがあなたのポストをお気に入りに追加しました。`;
    case 'follow': return `${actor} さんがあなたをフォローしました。`;
    case 'dm_invite': return `${actor} さんがあなたをDMに招待しました。`;
    case 'dm_removed': return `${actor} さんによってDMから削除されました。`;
    case 'dm_host_transfer': return `${actor} さんからDMの管理者権限を受け取りました。`;
    case 'dm_call': return `${actor} さんからコールされました。`;
    case 'group_call': return `${actor} さんがグループコールを開始しました。`;
    case 'stage_invite': return `${actor} さんがあなたをステージに招待しました。`;
    case 'group_invite': return `${actor} さんからグループ招待が届いています。`;
    case 'group_join_request': return `${actor} さんからグループへの参加申請が届いています。`;
    case 'group_announcement': return `${actor} さんがグループアナウンスを投稿しました。`;
    case 'admin_notice': return `${actor} さんからお知らせがあります。`;
    case 'scheduled_post': return '予約投稿を公開しました。';
    case 'auto_moderation': return '自動モデレーションによりポストの公開範囲が変更されました。';
    case 'login_approval': return '不明な場所からのログイン承認が必要です。';
    case 'dm_key_code_setup': return 'キーコードが設定されました。';
    case 'dm_key_code_reset': return 'キーコードがリセットされました。';
    case 'account_recovery': return '不明な場所からアカウントアクセスの復旧依頼が届いています。';
    case 'moderation_assignment': return '新しい報告があなたに割り当てられました。';
    case 'moderation_action_taken': return 'あなたが報告したコンテンツは、審査により不適切であると判定されました。';
    case 'moderation_no_action': return 'あなたが報告したコンテンツは、審査により適切だと判定されたため対応されません。';
    case 'moderation_action': return '運営による審査の結果、あなたのポストの公開範囲が変更されました。';
    case 'appeal_approved': return '異議申し立てが承認され、アカウントの凍結が解除されました。';
    case 'appeal_rejected': return '異議申し立ては審査の結果、承認されませんでした。';
    case 'verification_approved': return '認証申請が承認されました。プロフィールに認証バッジが表示されます。';
    case 'verification_rejected': return '認証申請は審査の結果、承認されませんでした。';
    case 'poll_ended': return '投票が終了しました。';
    default: return '新しい通知があります。';
  }
}

function getNotificationBodyText(notification) {
  const targetContent = notification?.target_post?.content;
  if (typeof targetContent === 'string' && targetContent.trim()) {
    const snippet = targetContent.trim().slice(0, 60);
    return `${snippet}${targetContent.trim().length > 60 ? '…' : ''}`;
  }
  return '';
}

function getNotificationText(notification) {
  const actionText = getNotificationActionText(notification);
  const bodyText = getNotificationBodyText(notification);
  if (bodyText) {
    return `${actionText}\n${bodyText}`;
  }
  return actionText;
}

function normalizeNotificationRecord(notification) {
  if (!notification || typeof notification !== 'object') return null;
  const type = NOTIFICATION_TYPES.has(notification.type) ? notification.type : 'admin_notice';
  const fromUserId = notification.fromUserId ?? notification.from_user_id ?? null;
  const normalizedFromUserId = fromUserId != null && Number.isInteger(Number(fromUserId)) ? Number(fromUserId) : null;
  let actors = normalizeNotificationActors(notification.actors);
  let actorCount = Number(notification.actorCount ?? notification.actor_count);
  if (type === 'like' || notification.group) {
    if (actors.length === 0 && normalizedFromUserId != null) actors = [normalizedFromUserId];
    if (!Number.isInteger(actorCount) || actorCount < actors.length) actorCount = actors.length;
  } else {
    actorCount = actors.length;
  }
  const userId = notification.userId ?? notification.user_id ?? null;
  const award = type === 'badge_earned' ? notification.target?.badge : null;
  return {
    ...(typeof award?.id === 'string' && typeof award?.name === 'string' ? {
      badge_id: award.id,
      badge_name: award.name,
      ...(Number.isSafeInteger(award.months) && award.months > 0 ? { badge_months: award.months, ...(award.months >= 12 ? { badge_years: Math.floor(award.months / 12) } : {}) } : {}),
    } : {}),
    group: notification.group,
    id: Number(notification.id),
    userId: Number.isInteger(Number(userId)) && userId != null ? Number(userId) : null,
    type,
    fromUserId: normalizedFromUserId,
    fromUser: notification.fromUser,
    actorUsers: notification.actorUsers,
    targetPost: notification.targetPost,
    actors,
    actorCount,
    target: normalizeTarget(notification.target, {
      postId: notification.postId ?? notification.post_id,
      open: notification.open,
    }),
    read: Boolean(notification.read),
    clicked: Boolean(notification.clicked),
    message: typeof notification.message === 'string' ? notification.message : null,
    createdAt: notification.createdAt ?? notification.created_at ?? null,
  };
}

const NOTIFICATION_GROUP_WINDOW_MS = 60 * 60 * 1000;
const GROUPABLE_NOTIFICATION_TYPES = new Set(['like', 'repost', 'follow', 'star', 'reply', 'mention']);

function groupNotifications(notifications, recipientId) {
  const groups = [];
  const latestByTarget = new Map();
  for (const raw of notifications) {
    const notification = normalizeNotificationRecord(raw);
    if (!notification) continue;
    const { type, target, createdAt, fromUserId, actors, actorCount } = notification;
    const groupTarget = target ?? (type === 'follow' ? { kind: 'user', id: recipientId } : null);
    const time = createdAt == null ? NaN : new Date(createdAt).getTime();
    const key = groupTarget && Number.isFinite(time) && GROUPABLE_NOTIFICATION_TYPES.has(type)
      ? JSON.stringify([type, groupTarget])
      : null;
    let group = key ? latestByTarget.get(key) : null;
    if (!group || time > group.time || group.time - time > NOTIFICATION_GROUP_WINDOW_MS) {
      group = { raw, time, ids: [], actorIds: new Set(), actorUsers: [], unlistedActors: 0, unreadCount: 0, clicked: true };
      groups.push(group);
      if (key) latestByTarget.set(key, group);
    } else if (notification.fromUser) {
      group.actorUsers.push(notification.fromUser);
    }
    group.targetPost ??= notification.targetPost;
    group.ids.push(notification.id);
    for (const actor of actors.length ? actors : (fromUserId == null ? [] : [fromUserId])) {
      group.actorIds.add(actor);
    }
    group.unlistedActors += Math.max(0, actorCount - actors.length);
    group.unreadCount += Number(!notification.read);
    group.clicked &&= notification.clicked;
  }
  return groups.map(({ raw, ids, actorIds, actorUsers, targetPost, unlistedActors, unreadCount, clicked }) => ({
    ...raw,
    actorUsers,
    targetPost,
    actors: [...actorIds].slice(0, MAX_NOTIFICATION_ACTORS),
    actorCount: actorIds.size + unlistedActors,
    read: unreadCount === 0,
    clicked,
    group: { notification_ids: ids, unread_count: unreadCount },
  }));
}

module.exports = {
  NOTIFICATION_TYPES,
  TARGET_KINDS,
  MAX_NOTIFICATION_ACTORS,
  normalizeTarget,
  getNotificationTargetHash,
  getNotificationText,
  getNotificationActionText,
  getNotificationBodyText,
  normalizeNotificationActors,
  mergeNotificationActors,
  normalizeNotificationRecord,
  groupNotifications,
};
