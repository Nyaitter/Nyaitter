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

function startScheduledPostPublisher(
  dbAdapter,
  realtimeConnections,
  { intervalMs = 15 * 1000, logger = console, autoStart = true } = {},
) {
  let running = false;

  const run = async () => {
    if (
      running
      || typeof dbAdapter?.getDueScheduledPosts !== 'function'
      || typeof dbAdapter?.publishScheduledPost !== 'function'
    ) return;

    running = true;
    try {
      const now = new Date().toISOString();
      const duePosts = await dbAdapter.getDueScheduledPosts(now, 100);
      for (const duePost of Array.isArray(duePosts) ? duePosts : []) {
        const postId = Number(duePost?.id);
        if (!Number.isSafeInteger(postId) || postId <= 0) continue;

        try {
          const scheduledPost = typeof dbAdapter.getPostById === 'function'
            ? await dbAdapter.getPostById(postId)
            : duePost;
          if (scheduledPost) await assertScheduledPostPublishable(dbAdapter, scheduledPost);

          const published = await dbAdapter.publishScheduledPost(postId, now);
          if (!published) continue;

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
