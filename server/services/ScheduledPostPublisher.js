const timelineCacheManager = require('../utils/TimelineCacheManager');
const config = require('../config');
const { trustRank } = require('../utils/reputationPolicy');
const { hasFeatureAccess } = require('../utils/featureAccess');
const { assertPostingUserWritable } = require('./auth/PostAsUserService');
const { requireGroupPermission, hasPermission } = require('./GroupService');
const { createNotificationIfAllowed } = require('./NotificationDeliveryService');
const { publishNewTimelinePost, publishNewPostReply } = require('./PostActionProcessor');
const { canViewPost } = require('../utils/postVisibility');
const { isMentionedInText } = require('../utils/mentionText');

// 予約作成後に権限が失効していることがあるため、発行直前に作成時と同等の
// 投稿可否を再検証する。失効していたら公開せず、予約はそのまま残す
// （権限が戻れば次の巡回で公開される）。
// 予約作成時の委譲（連携アプリ・Bot）が今も有効かを確認する。
// 出所の記録がない予約は、変更前の予約として従来どおり扱う。
// post_as_user の委譲は別経路で再検証する。
async function assertScheduledOriginValid(db, post) {
  const origin = post.scheduledOrigin ?? post.scheduled_origin ?? null;
  if (!origin || typeof origin !== 'object') return;
  if (origin.kind === 'app') {
    const userId = Number(post.userId ?? post.user_id);
    const record = typeof db.getAuthorizedAppByUserAndAppToken === 'function'
      ? await db.getAuthorizedAppByUserAndAppToken(
        userId,
        String(origin.appId ?? ''),
        String(origin.appTokenHash ?? origin.app_token_hash ?? ''),
      )
      : null;
    const scopes = Array.isArray(record?.scopes) ? record.scopes : [];
    if (!record || !(scopes.includes('posts:write') || scopes.includes('write:posts'))) {
      const error = new Error('連携アプリの許可が取り消されたため公開できません');
      error.statusCode = 403;
      throw error;
    }
    return;
  }
  if (origin.kind === 'bot') {
    const userId = Number(post.userId ?? post.user_id);
    const record = typeof db.getBotTokenById === 'function'
      ? await db.getBotTokenById(String(origin.botTokenId ?? origin.bot_token_id ?? ''))
      : null;
    if (!record || Number(record.userId) !== userId) {
      const error = new Error('Botトークンが失効したため公開できません');
      error.statusCode = 403;
      throw error;
    }
    return;
  }
  if (origin.kind === 'post_as_user') return;
  const error = new Error('予約の出所が不明なため公開できません');
  error.statusCode = 403;
  throw error;
}

async function assertScheduledPostPublishable(db, post) {
  const userId = Number(post.userId ?? post.user_id);
  const author = typeof db.getUserById === 'function'
    ? await db.getUserById(userId, { fresh: true })
    : null;
  assertPostingUserWritable(author);
  await assertScheduledOriginValid(db, post);

  const attachments = Array.isArray(post.attachments) ? post.attachments : [];
  const features = ['write', 'posts'];
  if (attachments.some((attachment) => attachment && attachment.type === 'poll')) features.push('polls');
  if (attachments.some((attachment) => attachment && attachment.type !== 'poll')) features.push('uploads');
  if (author.admin !== true && typeof db.getReputationProfile === 'function') {
    const profile = await db.getReputationProfile(author.id);
    if (!hasFeatureAccess(config.reputation, trustRank(profile, config.reputation), features)) {
      const error = new Error('現在のアカウント状態ではこの機能を利用できません');
      error.statusCode = 403;
      throw error;
    }
  }
  if (post.announcement === true && author.admin !== true) {
    throw new Error('Only administrators can create announcements');
  }

  // 返信先と引用先も発行時点の状態で判定する。見られなくなった投稿への
  // 返信や引用を、予約作成時の判定のまま公開しない。
  const replyTo = Number(post.replyTo ?? post.reply_to ?? post.reply_id) || null;
  const repostTo = Number(post.repostTo ?? post.repost_to ?? post.repost_id) || null;
  const targetIds = [...new Set([replyTo, repostTo].filter(Boolean))];
  if (targetIds.length > 0) {
    const targets = typeof db.getPostsByIds === 'function'
      ? await db.getPostsByIds(targetIds)
      : await Promise.all(targetIds.map((id) => db.getPostById(id)));
    const targetsById = new Map((targets || []).filter(Boolean).map((target) => [Number(target.id), target]));
    for (const targetId of targetIds) {
      const target = targetsById.get(targetId);
      if (!target || target.scheduledAt || target.scheduled_at
        || !(await canViewPost(db, target, userId, null, null, author))) {
        throw new Error('Post not found');
      }
    }
    if (replyTo) {
      const replyTarget = targetsById.get(replyTo);
      let rootPost = replyTarget;
      if (typeof db.getPostAncestors === 'function') {
        const ancestors = await db.getPostAncestors(replyTo);
        for (const ancestor of ancestors || []) rootPost = ancestor;
      } else {
        const visited = new Set([Number(replyTarget.id)]);
        let current = replyTarget;
        while (current && visited.size <= 20 && (current.replyTo || current.reply_to)) {
          const parentId = Number(current.replyTo || current.reply_to);
          if (!Number.isInteger(parentId) || visited.has(parentId)) break;
          visited.add(parentId);
          const parent = await db.getPostById(parentId);
          if (!parent) break;
          rootPost = parent;
          current = parent;
        }
      }
      const rootReplyControl = rootPost.replyControl || rootPost.reply_control || 'everyone';
      if (rootReplyControl !== 'everyone'
        && Number(rootPost.userId ?? rootPost.user_id) !== userId
        && Number(replyTarget.userId ?? replyTarget.user_id) !== userId) {
        const isMentioned = isMentionedInText(rootPost.content, userId)
          || isMentionedInText(replyTarget.content, userId);
        let permitted = isMentioned;
        if (!permitted && (rootReplyControl === 'following' || rootReplyControl === 'following_or_mentioned')
          && typeof db.isFollowing === 'function') {
          permitted = await db.isFollowing(Number(rootPost.userId ?? rootPost.user_id), userId)
            || await db.isFollowing(Number(replyTarget.userId ?? replyTarget.user_id), userId);
        }
        if (!permitted) {
          throw new Error('このポストに返信できるユーザーが制限されています');
        }
      }
    }
  }

  const groupId = post.groupId ?? post.group_id ?? null;
  if (groupId) {
    const group = await db.getGroupById(groupId);
    if (!group) throw new Error('Group not found');
    const membershipState = await requireGroupPermission(db, group, userId, 'post');
    const groupAnnouncement = post.groupAnnouncement === true || post.group_announcement === true;
    if (groupAnnouncement
      && !hasPermission(group, membershipState.membership, membershipState.role, 'announce')) {
      const error = new Error('グループ操作の権限がありません。');
      error.statusCode = 403;
      throw error;
    }
  }
}

const BASE_SCAN_LIMIT = 100;
const MAX_SCAN_LIMIT = 1000;
const RETRY_DELAY_MS = 60 * 60 * 1000;

function startScheduledPostPublisher(
  dbAdapter,
  realtimeConnections,
  { intervalMs = 15 * 1000, logger = console, autoStart = true, retryDelayMs = RETRY_DELAY_MS } = {},
) {
  let running = false;
  // 投稿単位の失敗記録。繰り返し失敗する投稿は retryAfter まで再試行せず、
  // その分だけ走査窓を広げて後続の予約投稿を先に公開する。
  const failuresByPostId = new Map();

  const run = async () => {
    if (
      running
      || typeof dbAdapter?.getDueScheduledPosts !== 'function'
      || typeof dbAdapter?.publishScheduledPost !== 'function'
    ) return;

    running = true;
    try {
      const nowMs = Date.now();
      const now = new Date(nowMs).toISOString();
      let deferredCount = 0;
      for (const entry of failuresByPostId.values()) {
        if (entry.retryAfter > nowMs) deferredCount += 1;
      }
      const limit = Math.min(MAX_SCAN_LIMIT, BASE_SCAN_LIMIT + deferredCount);
      const duePosts = await dbAdapter.getDueScheduledPosts(now, limit);
      for (const duePost of Array.isArray(duePosts) ? duePosts : []) {
        const postId = Number(duePost?.id);
        if (!Number.isSafeInteger(postId) || postId <= 0) continue;
        const failure = failuresByPostId.get(postId);
        if (failure && failure.retryAfter > Date.now()) continue;

        let publishedPost = null;
        try {
          // 期限到来の取得が検証に要る項目まで含む場合は、同じ投稿を取り直さない。
          const hasValidationFields = (duePost.userId ?? duePost.user_id) != null
            && Object.prototype.hasOwnProperty.call(duePost, 'attachments')
            && Object.prototype.hasOwnProperty.call(duePost, 'scheduledOrigin');
          const scheduledPost = hasValidationFields
            ? duePost
            : (typeof dbAdapter.getPostById === 'function'
              ? await dbAdapter.getPostById(postId)
              : duePost);
          if (scheduledPost) await assertScheduledPostPublishable(dbAdapter, scheduledPost);

          const published = await dbAdapter.publishScheduledPost(postId, now);
          if (!published) {
            failuresByPostId.delete(postId);
            continue;
          }
          publishedPost = published;
          failuresByPostId.delete(postId);

          const publishedAuthor = typeof dbAdapter.getUserById === 'function'
            ? await dbAdapter.getUserById(Number(published.userId ?? published.user_id)).catch(() => null)
            : null;
          timelineCacheManager.onPostCreated(published, publishedAuthor);
          await publishNewTimelinePost({
            db: dbAdapter,
            realtime: realtimeConnections,
          }, published);
          publishNewPostReply({
            db: dbAdapter,
            realtime: realtimeConnections,
          }, published);

          const userId = Number(published.userId ?? published.user_id);
          if (!Number.isSafeInteger(userId)) continue;
          await createNotificationIfAllowed(dbAdapter, {
            userId,
            type: 'scheduled_post',
            fromUserId: null,
            postId,
            target: { kind: 'post', id: postId },
            message: '予約投稿を公開しました。',
          });
        } catch (error) {
          if (!publishedPost) {
            const count = (failuresByPostId.get(postId)?.count || 0) + 1;
            failuresByPostId.set(postId, {
              count,
              retryAfter: count >= 2 ? Date.now() + retryDelayMs : 0,
            });
          }
          logger.warn?.(`[scheduled-posts] failed to publish post #${postId}:`, error.message);
        }
      }
    } catch (error) {
      logger.error?.('[scheduled-posts] publish sweep failed:', error.message);
    } finally {
      running = false;
    }
  };

  if (autoStart) void run();
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();

  return {
    run,
    stop: () => clearInterval(timer),
  };
}

module.exports = { startScheduledPostPublisher };
