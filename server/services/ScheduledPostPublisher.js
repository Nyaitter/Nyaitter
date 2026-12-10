const timelineCacheManager = require('../utils/TimelineCacheManager');
const config = require('../config');
const { trustRank } = require('../utils/reputationPolicy');
const { hasFeatureAccess } = require('../utils/featureAccess');
const { assertPostingUserWritable } = require('./auth/PostAsUserService');
const { requireGroupPermission, hasPermission } = require('./GroupService');
const { createNotificationIfAllowed } = require('./NotificationDeliveryService');
const { publishNewTimelinePost, publishNewPostReply } = require('./PostActionProcessor');

// 予約作成後に権限が失効していることがあるため、発行直前に作成時と同等の
// 投稿可否を再検証する。失効していたら公開せず、予約はそのまま残す
// （権限が戻れば次の巡回で公開される）。
async function assertScheduledPostPublishable(db, post) {
  const userId = Number(post.userId ?? post.user_id);
  const author = typeof db.getUserById === 'function'
    ? await db.getUserById(userId, { fresh: true })
    : null;
  assertPostingUserWritable(author);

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
            && Object.prototype.hasOwnProperty.call(duePost, 'attachments');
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

          timelineCacheManager.onPostCreated(published);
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
