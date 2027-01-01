'use strict';

const { ARTICLE_LIMIT, validatePostOptions, visibilityDependencies, hasRestrictedVisibility } = require('../utils/postOptions');
const { forEachWithConcurrency } = require('../utils/boundedAsync');
const PostService = require('./PostService');
const { normalizeMaskReason } = require('../utils/maskReason');
const { extractPostKeywords } = require('./PostKeywordService');
const { classifyPostGenres } = require('./PostGenreService');
const { extractViewContent, EXTRACTION_VERSION } = require('../utils/viewContent');
const {
  invalidateImmutablePostCache,
} = require('../utils/serialize');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const { getRecommendationService } = require('./recommendations/AiRecommendationService');
const {
  normalizeContentType,
} = require('../adapters/storage/safeStoragePath');
const {
  decodeBase64File,
  generateAttachmentId,
  normalizeLegacyAttachmentReferences,
  rewriteLegacyAttachReferences,
  validateAttachmentReferences,
} = require('../utils/attachments');
const { resolveAttachmentOwnerIds } = require('../utils/attachmentOwnership');
const {
  createPostVisibilityContext,
  canViewPost,
  canViewPostWithContext,
} = require('../utils/postVisibility');
const {
  createNotificationIfAllowed,
  createNotificationsIfAllowed,
} = require('./NotificationDeliveryService');
const {
  getImpressionMetrics,
  recordPostImpressions,
  withoutRawImpressionCount,
} = require('./ImpressionService');
const {
  resolvePostingUserWithOrigin,
  assertPostingUserAccess,
  assertAuthenticatedUserAccess,
} = require('./auth/PostAsUserService');
const { normalizeScheduledOrigin } = require('../utils/scheduledPostOrigin');
const {
  normalizeGroupId,
  requireGroupPermission,
  listActiveGroupMemberIds,
  forEachActiveGroupMemberPage,
  hasPermission,
} = require('./GroupService');
const {
  extractNumericHashtagUserIds,
  extractMentionedUserIds,
  isMentionedInText,
} = require('../utils/mentionText');

const idempotencyCache = new Map();
const recentUserPostSignatures = new Map();
// 同時に投入された完全同一の編集アクションを1回の実行へ集約する (二重送信対策)。
const inFlightEditActions = new Map();

/**
 * キーワード抽出は投稿保存を妨げてはならない。辞書が未構築の間は null を返し、
 * 保存後に後追いの補完へ回す。抽出器の失敗時はタグ無しで保存を継続する。
 */
async function extractPostKeywordsSafely(viewContent) {
  try {
    return await extractPostKeywords(viewContent, { deferIfTokenizerNotReady: true });
  } catch (error) {
    console.warn('[post-actions] keyword extraction failed; saving without tags:', error.message);
    return [];
  }
}

function enqueueKeywordBackfill(context, postId) {
  try {
    context.db?.postKeywordBackfillService?.enqueueById(context.db, postId);
  } catch (error) {
    console.warn('[post-actions] keyword backfill enqueue failed:', error.message);
  }
}

// ジャンル分類も投稿保存を妨げない。失敗時はジャンル無しで保存を継続する。
function classifyPostGenresSafely(tags) {
  try {
    return classifyPostGenres(tags);
  } catch (error) {
    console.warn('[post-actions] genre classification failed; saving without genres:', error.message);
    return [];
  }
}

function pruneIdempotencyCache(now = Date.now()) {
  for (const [key, entry] of idempotencyCache) {
    if (!entry || now - entry.createdAt > 60000) idempotencyCache.delete(key);
  }
  for (const [userId, entry] of recentUserPostSignatures) {
    if (!entry || now - entry.createdAt > 5000) recentUserPostSignatures.delete(userId);
  }
}

const idempotencyPruner = setInterval(pruneIdempotencyCache, 30000);
idempotencyPruner.unref();

async function notifyPostAction(context, { userId, type, fromUserId, postId }) {
  if (Number(userId) === Number(fromUserId)) return;
  await createNotificationIfAllowed(context.db, {
    userId: Number(userId),
    type,
    fromUserId: Number(fromUserId),
    target: { kind: 'post', id: Number(postId) },
  });
}

async function fetchExistingUserIds(db, ids) {
  const unique = [...new Set((ids || []).map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (unique.length === 0) return new Set();
  let users = [];
  let batchFailed = typeof db.getUsersByIds !== 'function';
  if (!batchFailed) {
    try {
      users = (await db.getUsersByIds(unique)) || [];
    } catch (_) {
      users = [];
      batchFailed = true;
    }
  }
  const found = new Set((users || [])
    .map((user) => Number(user?.id))
    .filter((id) => Number.isSafeInteger(id) && id > 0));
  const missing = unique.filter((id) => !found.has(id));
  if (missing.length > 0 && batchFailed && typeof db.getUserById === 'function') {
    await forEachWithConcurrency(missing, 8, async (id) => {
      const user = await db.getUserById(id).catch(() => null);
      if (user && Number.isSafeInteger(Number(user.id))) found.add(Number(user.id));
    });
  }
  return found;
}

// 結果は操作した本人の接続だけに返し、公開カウンタに含めない。
function publishRepostState(context, userId, event) {
  try {
    context.realtime?.sendToUser?.(userId, { type: 'post_repost_state', ...event });
  } catch (error) {
    console.warn('[post-actions] repost state delivery failed:', error.message);
  }
}

function withRepostActionResult(context, run, requestedTargetId = null) {
  return async actionId => {
    context.repostActionId = actionId;
    context.repostActionTargetId = normalizeTargetPostId(requestedTargetId);
    const actorId = Number(context.authRequest?.user?.id);
    try {
      const result = await run();
      if (actionId && !context.repostActionResultSent) {
        publishRepostState(context, actorId, {
          action_id: actionId, success: true,
          ...(context.repostActionTargetId ? { post_id: context.repostActionTargetId } : {}),
        });
      }
      return result;
    } catch (error) {
      if (actionId && !context.repostActionResultSent) {
        publishRepostState(context, actorId, {
          action_id: actionId, success: false,
          ...(context.repostActionTargetId ? { post_id: context.repostActionTargetId } : {}),
        });
      }
      throw error;
    }
  };
}

// Create completion is for the exact authenticated browser session that
// initiated the accepted queue job, not its timeline/repost subscribers.
function withPostCreateResult(context, run, requestedSchedule = null) {
  const principal = context.authRequest?.user;
  const actorId = Number(principal?.id);
  const credential = principal?.sessionTokenHash;
  if (principal?.tokenType !== 'session' || !Number.isSafeInteger(actorId) || actorId <= 0
      || typeof credential !== 'string' || !credential
      || typeof context.realtime?.sendToUserSessions !== 'function') return null;
  const sessions = new Set([credential]);
  const deliver = (actionId, event) => {
    try {
      context.realtime.sendToUserSessions(actorId, sessions, {
        type: 'post_create_result', action_id: actionId, ...event,
      });
    } catch (error) {
      console.warn('[post-actions] create result delivery failed:', error?.code || error?.name);
    }
  };
  const confirmed = async (post) => {
    const id = normalizeTargetPostId(post?.id);
    if (!id) return { success: false, unconfirmed: true };
    const result = { success: true, scheduled: Boolean(requestedSchedule || post.scheduledAt || post.scheduled_at) };
    if (result.scheduled) return result;
    try {
      // A deduplicated result may have been deleted or changed since its
      // original commit. The same visibility rule as detail guards the link.
      const stored = await context.db.getPostById(id);
      if (stored?.scheduledAt || stored?.scheduled_at) result.scheduled = true;
      else if (stored && Number(stored.id) === id && await canViewPost(context.db, stored, actorId)) {
        result.post_id = id;
      }
    } catch (error) {
      // Creation is known, but a failed visibility lookup cannot authorize a link.
      console.warn('[post-actions] create result visibility lookup failed:', error?.code || error?.name);
    }
    return result;
  };
  return async (actionId) => {
    try {
      const post = await run(actionId);
      deliver(actionId, await confirmed(post));
      return post;
    } catch (error) {
      // Later notification/cache work can fail after the actual post was saved.
      // Do not claim it was not created, or invite duplicate submission.
      const result = context.createdPost
        ? await confirmed(context.createdPost)
        : { success: false, ...(context.createStorageAttempted ? { unconfirmed: true } : {}) };
      deliver(actionId, result);
      throw error;
    }
  };
}

async function syncParentPostMetrics(context, post) {
  const replyTo = normalizeTargetPostId(post?.replyTo ?? post?.reply_to);
  const repostTo = normalizeTargetPostId(post?.repostTo ?? post?.repost_to);
  const ownerId = Number(post?.userId ?? post?.user_id);
  const isActor = ownerId === Number(context.authRequest?.user?.id);
  if (repostTo && isActor) context.repostActionTargetId = repostTo;
  const targets = [];
  if (replyTo) targets.push({ targetId: replyTo, key: 'reply_count', camelKey: 'replyCount' });
  if (repostTo) targets.push({ targetId: repostTo, key: 'repost_count', camelKey: 'repostCount' });
  if (targets.length === 0) return;
  // カウンタ列の現在値をまとめて読み、全件数え直しをしない。
  // 返信数とリポスト数は投稿本体の表示と同じカウンタに揃える。
  try {
    if (typeof context.db.getPostMetricsBatch === 'function') {
      const viewerId = repostTo && Number.isSafeInteger(ownerId) && ownerId > 0 && context.realtime?.sendToUser
        ? ownerId : null;
      const metrics = await context.db.getPostMetricsBatch([...new Set(targets.map((t) => t.targetId))], viewerId);
      const byId = new Map((metrics || []).map((metric) => [Number(metric?.post_id ?? metric?.postId), metric]));
      const repostState = byId.get(repostTo)?.reposted_by_me;
      if (viewerId != null && typeof repostState === 'boolean') {
        const actionId = isActor ? context.repostActionId : null;
        publishRepostState(context, viewerId, {
          post_id: repostTo, reposted_by_me: repostState,
          ...(actionId ? { action_id: actionId, success: true } : {}),
        });
        if (actionId) context.repostActionResultSent = true;
      }
      for (const { targetId, key, camelKey } of targets) {
        const metric = byId.get(targetId);
        if (!metric || metric[key] == null) continue;
        const count = Math.max(0, Number(metric[key]) || 0);
        const impressions = await getImpressionMetrics(context.db, targetId);
        timelineCacheManager.updatePostMetrics(targetId, {
          [key]: count,
          [camelKey]: count,
          ...(impressions.impression_count !== undefined
            ? { impression_count: impressions.impression_count }
            : {}),
          ...(impressions.impression_raw_count !== undefined
            ? { impression_raw_count: impressions.impression_raw_count }
            : {}),
        });
        context.realtime?.publishPostMetrics?.(targetId, { [key]: count, ...withoutRawImpressionCount(impressions) });
      }
      return;
    }
    throw new Error('getPostMetricsBatch is unavailable');
  } catch (error) {
    console.warn('[post-actions] parent metrics sync failed:', error.message);
  }
}

async function publishNewPostReply(context, post) {
  const replyTo = normalizeTargetPostId(post?.replyTo ?? post?.reply_to);
  if (!replyTo || !context.realtime?.publishPostReply) return;
  try {
    await context.realtime.publishPostReply(replyTo, post, context.db);
  } catch (error) {
    console.warn('[post-actions] reply realtime delivery failed:', error.message);
  }
}

async function publishNewTimelinePost(context, post) {
  if (!post || post.replyTo != null || post.reply_to != null) return;
  if (!context.realtime) return;
  const groupId = post.groupId ?? post.group_id;
  try {
    if (groupId) {
      if (context.realtime.publishPostToGroupStream) {
        await context.realtime.publishPostToGroupStream(groupId, post.userId, post, context.db);
      }
    } else {
      // タイムライン配信とおすすめ合図は独立しているため重ねる。
      const deliveries = [];
      if (context.realtime.publishPostToFollowers) {
        deliveries.push(context.realtime.publishPostToFollowers(post.userId, context.db, post));
      }
      if (context.realtime.publishPostToForyouStream) {
        deliveries.push(context.realtime.publishPostToForyouStream(post.userId, context.db, post));
      }
      await Promise.all(deliveries);
    }
  } catch (error) {
    console.warn('[post-actions] timeline realtime delivery failed:', error.message);
  }
}

function enqueueGeminiModeration(context, post) {
  const service = context.autoModerationService;
  if (!service?.enabled || !post || post.groupId || post.group_id) return;
  try {
    service.enqueue(post);
  } catch (error) {
    console.warn('[post-actions] Gemini moderation enqueue failed:', error.message);
  }
}

function normalizeTargetPostId(value) {
  const postId = Number(value);
  return Number.isInteger(postId) && postId > 0 ? postId : null;
}

async function notifyGroupAnnouncement(context, group, post, knownMemberIds = null) {
  const notifyPage = async (memberIds) => {
    const recipients = memberIds.filter((memberId) => Number(memberId) !== Number(post.userId));
    const visible = hasRestrictedVisibility(post)
      ? await Promise.all(recipients.map((memberId) => canViewPost(context.db, post, memberId).catch(() => false)))
      : null;
    await createNotificationsIfAllowed(context.db, recipients
      .filter((_, index) => !visible || visible[index])
      .map((memberId) => ({
        userId: memberId,
        type: 'group_announcement',
        fromUserId: post.userId,
        target: { kind: 'post', id: Number(post.id) },
        message: `「${group.name}」のグループアナウンスが投稿されました。`,
      })));
  };
  if (knownMemberIds) {
    await notifyPage(knownMemberIds);
    return;
  }
  // 宛先チェックと共有しない場合は、全IDを貯めずページ単位で通知する。
  await forEachActiveGroupMemberPage(context.db, group.id, notifyPage);
}

// 予約投稿の出所を残す。発行時に委譲が今も有効かを確認するため。
// 連携アプリ・Bot の委譲と post_as_user の委譲は両方記録する。
// post_as_user 分はアプリ等の委譲の中へ入れ、発行時に両方を検証する。
function scheduledOriginFor(principal, payload) {
  if (principal?.tokenType === 'app' && principal.appId && principal.appTokenHash) {
    // 連携レコードは解除・再承認で作り直されるため、識別は
    // レコードIDでなくアプリの識別子で行う。
    return { kind: 'app', appId: String(principal.appId), appTokenHash: String(principal.appTokenHash) };
  }
  if (principal?.tokenType === 'bot' && principal.botTokenId != null) {
    return { kind: 'bot', botTokenId: String(principal.botTokenId) };
  }
  return null;
}

function combineScheduledOrigins(appOrigin, postAsOrigin) {
  if (!appOrigin) return postAsOrigin ?? null;
  if (!postAsOrigin) return appOrigin;
  return { ...appOrigin, postAsUser: postAsOrigin };
}

async function processCreatePostAction(context, payload) {
  const attachments = Array.isArray(payload.attachments) ? payload.attachments : [];
  const pollAttachments = attachments.filter((a) => a && a.type === 'poll');
  const fileAttachments = attachments.filter((a) => a && a.type !== 'poll');
  const features = ['write', 'posts'];
  if (pollAttachments.length > 0) features.push('polls');
  if (fileAttachments.length > 0) features.push('uploads');
  const resolvedPostingUser = await resolvePostingUserWithOrigin(context.authRequest, context.db, payload.postAsUserId);
  const postingUser = await assertPostingUserAccess(
    context.authRequest,
    context.db,
    resolvedPostingUser.user,
    features,
  );
  const userId = Number(postingUser.id);
  const rawSchedule = payload.scheduledAt ?? payload.scheduled_at;
  const scheduleTime = rawSchedule ? new Date(rawSchedule).getTime() : null;
  if (rawSchedule && !Number.isFinite(scheduleTime)) {
    const error = new Error('予約日時が正しくありません');
    error.statusCode = 400;
    throw error;
  }
  const scheduledAt = rawSchedule ? new Date(scheduleTime).toISOString() : null;
  if (scheduledAt && scheduleTime <= Date.now()) {
    const error = new Error('予約日時は現在より後を指定してください');
    error.statusCode = 400;
    throw error;
  }
  const postOptions = validatePostOptions(payload);
  let content = typeof payload.content === 'string' ? payload.content.trim() : '';
  if (postOptions.isArticle && (!content || [...content].length > ARTICLE_LIMIT)) {
    throw Object.assign(new Error(`記事本文は1〜${ARTICLE_LIMIT}文字で入力してください`), { statusCode: 400 });
  }
  const replyTo = normalizeTargetPostId(payload.replyTo);
  const repostTo = normalizeTargetPostId(payload.repostTo);
  const isAnnouncement = payload.announcement === true;
  let groupId = normalizeGroupId(payload.groupId ?? payload.group_id);
  let groupAnnouncement = payload.groupAnnouncement === true || payload.group_announcement === true;
  let group = null;
  const isSimpleRepost = content.length === 0 && repostTo != null;

  const clientNonce = typeof payload.clientNonce === 'string' ? payload.clientNonce.trim() : (
    typeof payload.client_nonce === 'string' ? payload.client_nonce.trim() : null
  );
  const idempotencyKey = clientNonce ? `${userId}:${clientNonce}` : null;
  if (idempotencyKey && idempotencyCache.has(idempotencyKey)) {
    return idempotencyCache.get(idempotencyKey).post;
  }

  // 短時間の完全同一ポスト連投検知 (Flood Protection)
  const now = Date.now();
  const signature = `${userId}:${replyTo || 0}:${repostTo || 0}:${groupId || 0}:${JSON.stringify(postOptions)}:${content}`;
  const recentSignature = recentUserPostSignatures.get(userId);
  if (recentSignature && recentSignature.signature === signature && (now - recentSignature.createdAt) < 2500 && attachments.length === 0) {
    return recentSignature.post;
  }

  if (!content && attachments.length === 0 && !isSimpleRepost) {
    throw new Error('content, attachments, or repost_to is required');
  }
  if (isAnnouncement && postingUser.admin !== true) {
    throw new Error('Only administrators can create announcements');
  }
  if (isAnnouncement && (replyTo || repostTo)) {
    throw new Error('Announcements cannot be replies or reposts');
  }
  if (isAnnouncement && groupId) throw new Error('Global announcements cannot be group posts');
  if (groupAnnouncement && !groupId) throw new Error('Group announcements require a group');
  if (groupAnnouncement && replyTo) throw new Error('Group announcements cannot be replies');

  if (isSimpleRepost) {
    groupAnnouncement = false;
  }

  const attachmentOwnerIds = attachments.length ? await resolveAttachmentOwnerIds(context.db, userId) : [];
  const renamedAttachmentIds = normalizeLegacyAttachmentReferences(attachments, attachmentOwnerIds);
  content = rewriteLegacyAttachReferences(content, renamedAttachmentIds);
  validateAttachmentReferences(attachments, attachmentOwnerIds);
  if (pollAttachments.some((attachment) => attachment.poll_id !== undefined)) {
    throw new Error('Invalid attachment');
  }
  const relatedPosts = new Map();
  const targetIds = [...new Set([replyTo, repostTo].filter(Boolean))];
  let targetPosts = [];
  if (targetIds.length > 0 && typeof context.db.getPostsByIds === 'function') {
    try {
      targetPosts = await context.db.getPostsByIds(targetIds);
    } catch (_) {
      // 一括取得に失敗したら、続く単件取得へ後退する。
    }
  }
  if (targetPosts.length === 0 && targetIds.length > 0 && typeof context.db.getPostById === 'function') {
    targetPosts = await Promise.all(targetIds.map((targetId) => context.db.getPostById(targetId)));
  }
  const targetPostsById = new Map((targetPosts || []).filter(Boolean).map((post) => [Number(post.id), post]));
  // 返信先/リポスト先は高々2件。可視性コンテキストを1回だけ構築し、
  // 各対象の判定に使い回す (従来は対象ごとに個別に構築していた)。
  const resolvedTargets = targetIds.map((targetId) => targetPostsById.get(Number(targetId)) || null);
  if (resolvedTargets.some((target) => !target)) {
    throw new Error('Post not found');
  }
  let targetVisibilityContext = null;
  if (resolvedTargets.length > 0) {
    targetVisibilityContext = await createPostVisibilityContext(
      context.db,
      resolvedTargets,
      userId,
      null,
      postingUser,
    );
    for (let index = 0; index < targetIds.length; index += 1) {
      const target = resolvedTargets[index];
      if (!canViewPostWithContext(target, targetVisibilityContext)) {
        throw new Error('Post not found');
      }
      relatedPosts.set(targetIds[index], target);
    }
  }

  postOptions.visibilityTargets = visibilityDependencies(resolvedTargets);

  // リポストと引用は、元ポストの公開範囲を引き継ぐ。
  let inheritedLock = false;
  if (repostTo) {
    const repostTarget = relatedPosts.get(repostTo);
    const targetGroupId = normalizeGroupId(repostTarget?.groupId ?? repostTarget?.group_id);
    if (targetGroupId) groupId = targetGroupId;
    else if (isSimpleRepost) groupId = null;
    const targetAuthorId = Number(repostTarget?.userId ?? repostTarget?.user_id);
    const targetAuthor = targetVisibilityContext?.authorsById?.get(targetAuthorId) || null;
    inheritedLock = Boolean(repostTarget.lock || targetAuthor?.settings?.lock);
  }

  const rawReplyControl = payload.replyControl ?? payload.reply_control ?? 'everyone';
  let replyControl = ['everyone', 'following', 'mentioned', 'following_or_mentioned', 'mentioned_only'].includes(rawReplyControl)
    ? (rawReplyControl === 'following_or_mentioned' ? 'following' : (rawReplyControl === 'mentioned_only' ? 'mentioned' : rawReplyControl))
    : 'everyone';

  // 返信は強制的に返信先と同一グループに統一し、返信権限を検証
  if (replyTo) {
    let replyTarget = relatedPosts.get(replyTo);
    if (!replyTarget && typeof context.db.getPostById === 'function') {
      replyTarget = await context.db.getPostById(replyTo);
    }
    if (replyTarget) {
      let rootPost = replyTarget;

      // WITH RECURSIVE で祖先を 1 クエリで取得
      if (typeof context.db.getPostAncestors === 'function') {
        const ancestors = await context.db.getPostAncestors(replyTo);
        for (const ancestor of ancestors) {
          relatedPosts.set(Number(ancestor.id), ancestor);
          rootPost = ancestor; // 最後が最も深い祖先
        }
      } else {
        // getPostAncestors 非対応時は、返信先を1つずつ辿って祖先を求める。
        let currentAncestor = replyTarget;
        const visited = new Set([Number(replyTarget.id)]);
        while (currentAncestor && visited.size <= 20 && (currentAncestor.replyTo || currentAncestor.reply_to)) {
          const nextParentId = Number(currentAncestor.replyTo || currentAncestor.reply_to);
          if (!Number.isInteger(nextParentId) || visited.has(nextParentId)) break;
          visited.add(nextParentId);
          let nextParent = relatedPosts.get(nextParentId);
          if (!nextParent && typeof context.db.getPostById === 'function') {
            nextParent = await context.db.getPostById(nextParentId);
          }
          if (nextParent) {
            rootPost = nextParent;
            currentAncestor = nextParent;
          } else {
            break;
          }
        }
      }

      const rootReplyControl = rootPost.replyControl || rootPost.reply_control || 'everyone';
      replyControl = rootReplyControl; // 返信には親/ルートポストの返信制限が伝播する

      if (rootReplyControl !== 'everyone') {
        const isRootAuthor = Number(rootPost.userId) === Number(userId);
        const isParentAuthor = Number(replyTarget.userId) === Number(userId);
        if (!isRootAuthor && !isParentAuthor) {
          const isMentionedInRoot = isMentionedInText(rootPost.content, userId);
          const isMentionedInParent = isMentionedInText(replyTarget.content, userId);
          const isMentioned = isMentionedInRoot || isMentionedInParent;
          let permitted = false;
          if (rootReplyControl === 'following' || rootReplyControl === 'following_or_mentioned') {
            const relationshipUserIds = [Number(rootPost.userId), Number(replyTarget.userId)]
              .filter((id, index, ids) => Number.isInteger(id) && ids.indexOf(id) === index);
            let followedBy = new Set();
            let relationshipSnapshotLoaded = false;
            if (typeof context.db.getFollowRelationshipSnapshot === 'function') {
              try {
                const snapshot = await context.db.getFollowRelationshipSnapshot(userId, relationshipUserIds);
                followedBy = new Set((snapshot?.followerIds || []).map(Number));
                relationshipSnapshotLoaded = true;
              } catch (_) {
                // スナップショット取得に失敗したら、続く個別確認へ後退する。
              }
            }
            const isFollowedByRoot = followedBy.has(Number(rootPost.userId))
              || (!relationshipSnapshotLoaded && typeof context.db.isFollowing === 'function'
                && await context.db.isFollowing(Number(rootPost.userId), Number(userId)));
            const isFollowedByParent = followedBy.has(Number(replyTarget.userId))
              || (!relationshipSnapshotLoaded && typeof context.db.isFollowing === 'function'
                && await context.db.isFollowing(Number(replyTarget.userId), Number(userId)));
            permitted = isMentioned || isFollowedByRoot || isFollowedByParent;
          } else if (rootReplyControl === 'mentioned' || rootReplyControl === 'mentioned_only') {
            permitted = isMentioned;
          }
          if (!permitted) {
            throw new Error('このポストに返信できるユーザーが制限されています');
          }
        }
      }
    }
    groupId = normalizeGroupId(replyTarget?.groupId ?? replyTarget?.group_id);
    groupAnnouncement = false;
  }

  if (groupId) {
    group = await context.db.getGroupById(groupId);
    if (!group) throw new Error('Group not found');
    const membershipState = await requireGroupPermission(context.db, group, userId, 'post');
    // announce 権限は既に解決済みのメンバーシップで判定でき、DB再取得は不要。
    if (groupAnnouncement
      && !hasPermission(group, membershipState.membership, membershipState.role, 'announce')) {
      const error = new Error('グループ操作の権限がありません。');
      error.statusCode = 403;
      throw error;
    }
  }

  const processedAttachments = attachments.map((attachment) => {
    if (attachment.type === 'poll') {
      return { id: attachment.id, type: 'poll' };
    }
    if (attachment.data !== undefined) {
      return {
        id: attachment.id,
        buffer: decodeBase64File(attachment.data),
        fileName: attachment.fileName || 'file',
        contentType: normalizeContentType(attachment.contentType),
        ...(attachment.mask ? { mask: true } : {}),
        alt: attachment.alt,
      };
    }
    return attachment;
  });

  const viewContent = isSimpleRepost ? '' : extractViewContent(content);
  const extractedTags = isSimpleRepost ? [] : await extractPostKeywordsSafely(viewContent);
  const keywordsDeferred = extractedTags === null;
  const tags = keywordsDeferred ? [] : extractedTags;
  const genres = isSimpleRepost || keywordsDeferred ? [] : classifyPostGenresSafely(tags);
  const postService = new PostService({
    dbAdapter: context.db,
    storageAdapter: context.storage,
  });
  context.createStorageAttempted = true;
  const post = await postService.createPost({
    postOptions,
    userId,
    content,
    viewContent,
    view_content: viewContent,
    tags,
    genres,
    tagsGeneratedAt: keywordsDeferred ? null : new Date().toISOString(),
    extractionVersion: keywordsDeferred ? 0 : EXTRACTION_VERSION,
    attachments: processedAttachments,
    mask: Boolean(payload.mask),
    maskReason: Boolean(payload.mask) ? normalizeMaskReason(payload.mask_reason ?? payload.maskReason) : null,
    lock: Boolean(payload.lock) || inheritedLock,
    announcement: isAnnouncement,
    groupId,
    groupAnnouncement,
    scheduledAt,
    // 委譲元は予約投稿だけに保存し、発行時に再検証する。即時公開分には残さない。
    scheduledOrigin: scheduledAt
      ? combineScheduledOrigins(
        scheduledOriginFor(context.authRequest?.user, payload),
        resolvedPostingUser.origin,
      )
      : null,
    replyControl,
    reply_control: replyControl,
    replyTo,
    repostTo,
  });
  context.createdPost = post;

  if (keywordsDeferred) enqueueKeywordBackfill(context, post.id);

  if (pollAttachments.length > 0 && typeof context.db.createPoll === 'function') {
    const createdPollIds = [];
    for (const pollAttachment of pollAttachments) {
      try {
        const createdPoll = await context.db.createPoll({
          postId: post.id,
          userId,
          title: pollAttachment.title || content || '投票',
          options: pollAttachment.options,
          allowMultiple: Boolean(pollAttachment.allow_multiple ?? pollAttachment.allowMultiple),
          allowOther: Boolean(pollAttachment.allow_other ?? pollAttachment.allowOther),
          showResultsBeforeVoting: Boolean(pollAttachment.show_results_before_voting ?? pollAttachment.showResultsBeforeVoting ?? true),
          expiresAt: pollAttachment.expires_at ?? pollAttachment.expiresAt ?? null,
        });
        createdPollIds.push(createdPoll ? String(createdPoll.id) : null);
      } catch (pollErr) {
        console.warn('[post-actions] failed to create poll for post:', pollErr.message);
        createdPollIds.push(null);
      }
    }
    if (createdPollIds.some(Boolean)) {
      let pollIndex = 0;
      const finalAttachments = (Array.isArray(post.attachments) ? post.attachments : []).map((attachment) => {
        if (!attachment || attachment.type !== 'poll') return attachment;
        const pollId = createdPollIds[pollIndex];
        pollIndex += 1;
        return pollId ? { id: attachment.id, type: 'poll', poll_id: pollId } : attachment;
      });
      await context.db.updatePost(post.id, { attachments: finalAttachments });
      post.attachments = finalAttachments;
      invalidateImmutablePostCache(post.id);
    }
  }

  if (idempotencyKey) {
    idempotencyCache.set(idempotencyKey, { post, createdAt: now });
  }
  recentUserPostSignatures.set(userId, { signature, createdAt: now, post });
  if (scheduledAt) {
    timelineCacheManager.clear();
    invalidateImmutablePostCache(post.id);
    return post;
  }

  const replyTarget = replyTo ? relatedPosts.get(replyTo) : null;
  const repostTarget = repostTo ? relatedPosts.get(repostTo) : null;

  // 返信・リポスト・引用は、対象ポストへの反応として数える。
  // 親件数の送りで読む平均へ反映させるため、送る前に記録を終える。
  const reactionRecord = recordPostImpressions(context.db, userId, 'reaction', [replyTarget, repostTarget].filter(Boolean));

  // @メンションと、実在ユーザーに一致する純粋数値ハッシュタグを同一の宛先集合として扱う。
  // 実在しない宛先へは通知を作れないため、数値IDは実在確認を通った分だけを残す。
  const numericMentionIds = new Set();
  for (const match of content.matchAll(/@(\d+)/g)) {
    const mentionedUserId = Number(match[1]);
    if (!Number.isSafeInteger(mentionedUserId) || mentionedUserId <= 0) continue;
    numericMentionIds.add(mentionedUserId);
  }
  const numericHashtagIds = new Set(extractNumericHashtagUserIds(content));
  const existingIds = await fetchExistingUserIds(context.db, [...numericMentionIds, ...numericHashtagIds]);
  const mentionUserIds = new Set([...existingIds].filter((id) => numericMentionIds.has(id)));
  const handles = [...new Set(
    [...content.matchAll(/@([A-Za-z0-9._~!$()*,-]{1,32})/g)]
      .map((match) => match[1])
      .filter((handle) => !/^\d+$/.test(handle)),
  )];
  if (handles.length > 0 && typeof context.db.getUsersByHandleIds === 'function') {
    const handleUsers = await context.db.getUsersByHandleIds(handles).catch(() => []);
    for (const handleUser of handleUsers || []) {
      if (handleUser && Number.isInteger(Number(handleUser.id)) && Number(handleUser.id) > 0) {
        mentionUserIds.add(Number(handleUser.id));
      }
    }
  }
  for (const id of existingIds) {
    if (numericHashtagIds.has(id)) mentionUserIds.add(id);
  }

  const needsGroupRecipientCheck = Boolean(group && (
    replyTarget || repostTarget || mentionUserIds.size > 0
  ));
  // グループメンバー一覧は、宛先チェックで必要になる場合だけ取得して共有する。
  // アナウンス通知だけの場合は notifyGroupAnnouncement がページ単位で処理する。
  const groupMemberIds = (group && needsGroupRecipientCheck)
    ? await listActiveGroupMemberIds(context.db, group.id)
    : null;
  const activeGroupMemberIds = needsGroupRecipientCheck ? new Set(groupMemberIds) : null;
  const canNotifyPostRecipient = (recipientId) => (
    !activeGroupMemberIds || activeGroupMemberIds.has(Number(recipientId))
  );

  // 通知は宛先を集めてから一括で作る。宛先ごとに作ると、メンションや
  // 購読者の数だけ判定と作成が同時に走ってしまう。
  const notificationTasks = [];
  const notificationDataList = [];
  const queuePostNotification = ({ userId: recipientId, type }) => {
    if (Number(recipientId) === userId) return;
    notificationDataList.push({
      userId: Number(recipientId),
      type,
      fromUserId: userId,
      target: { kind: 'post', id: Number(post.id) },
    });
  };
  const excludedNotificationIds = new Set([
    userId,
    replyTarget ? Number(replyTarget.userId) : null,
    repostTarget ? Number(repostTarget.userId) : null,
  ].filter((id) => id != null && Number.isInteger(id)));

  if (replyTarget && canNotifyPostRecipient(replyTarget.userId)) {
    queuePostNotification({ userId: replyTarget.userId, type: 'reply' });
  }
  if (isSimpleRepost && repostTarget && canNotifyPostRecipient(repostTarget.userId)) {
    queuePostNotification({ userId: repostTarget.userId, type: 'repost' });
  }

  // メンション通知
  for (const mentionedUserId of mentionUserIds) {
    if (excludedNotificationIds.has(mentionedUserId)) continue;
    excludedNotificationIds.add(mentionedUserId);
    if (!canNotifyPostRecipient(mentionedUserId)) continue;
    queuePostNotification({ userId: mentionedUserId, type: 'mention' });
  }

  if (groupAnnouncement && group) {
    // 全メンバー ID を渡すと1回の通知作成に全員分が入るため、渡さず
    // ページ単位で処理する。宛先チェック用の集合は上で作ったものを使う。
    notificationTasks.push(notifyGroupAnnouncement(context, group, post));
  }

  // 購読者通知
  if (!replyTo && !isSimpleRepost && typeof context.db.getUserPostSubscribers === 'function') {
    try {
      const hasHeading = /(?:^|\n)#{1,6}\s+\S/.test(content);
      const hasMedia = Array.isArray(processedAttachments) && processedAttachments.length > 0;
      const wantedModes = ['all'];
      if (hasHeading) wantedModes.push('important');
      if (hasMedia) wantedModes.push('media');
      const subscribers = await context.db.getUserPostSubscribers(userId, { modes: wantedModes });
      if (Array.isArray(subscribers) && subscribers.length > 0) {
        for (const sub of subscribers) {
          const subId = Number(sub?.userId ?? sub?.user_id ?? sub?.id);
          const mode = sub?.mode;
          if (!Number.isInteger(subId) || subId <= 0) continue;
          if (excludedNotificationIds.has(subId)) continue;
          if (subId === userId) continue;
          if (!canNotifyPostRecipient(subId)) continue;

          let shouldNotify = false;
          if (mode === 'all') {
            shouldNotify = true;
          } else if (mode === 'important' && hasHeading) {
            shouldNotify = true;
          } else if (mode === 'media' && hasMedia) {
            shouldNotify = true;
          }

          if (shouldNotify) {
            excludedNotificationIds.add(subId);
            queuePostNotification({ userId: subId, type: 'post' });
          }
        }
      }
    } catch (err) {
      console.warn('[post-actions] failed to notify post subscribers:', err.message);
    }
  }

  if (notificationDataList.length > 0) {
    const visibleNotifications = hasRestrictedVisibility(post)
      ? (await Promise.all(notificationDataList.map(async (item) =>
        await canViewPost(context.db, post, item.userId).catch(() => false) ? item : null))).filter(Boolean)
      : notificationDataList;
    if (visibleNotifications.length > 0) notificationTasks.push(createNotificationsIfAllowed(context.db, visibleNotifications));
  }

  timelineCacheManager.onPostCreated(post, postingUser);
  getRecommendationService(context.db).enqueue(post.id, { priority: true });
  await reactionRecord;
  await syncParentPostMetrics(context, post);
  await publishNewTimelinePost(context, post);
  await publishNewPostReply(context, post);
  void Promise.allSettled(notificationTasks).catch((err) => {
    console.warn('[post-actions] background notification delivery error:', err.message);
  });
  enqueueGeminiModeration(context, post);
  return post;
}

async function processDeletePostAction(context, payload) {
  if (!payload.admin) return runDeletePostAction(context, payload);
  return require('./ModLogService').operation(context.db, 'admin', payload.userId, 'delete_post_processing', 'post', payload.postId, async () => {
    await runDeletePostAction(context, payload);
    return true;
  }, 'failure');
}

async function runDeletePostAction(context, { postId, userId, admin = false }) {
  const user = await assertAuthenticatedUserAccess(context.authRequest, context.db, ['write', 'posts']);
  if (Number(user.id) !== Number(userId)
    || (admin && !(user.admin === true && context.authRequest.user.admin === true))) {
    const error = new Error('この投稿を削除する権限がありません。');
    error.statusCode = 403;
    throw error;
  }
  const postToDelete = await context.db.getPostById(postId);
  if (!postToDelete) throw new Error('Post not found');
  const effectiveOwnerId = Number(postToDelete.userId);
  if (effectiveOwnerId === Number(userId)) {
    context.repostActionTargetId = normalizeTargetPostId(postToDelete.repostTo ?? postToDelete.repost_to);
  }
  if (!admin && effectiveOwnerId !== Number(userId)) {
    // 未公開の予約投稿は、委譲した本人も取り消せる。アプリ等と併用した
    // post_as_user の委譲元は postAsUser の中に入っている。
    const origin = normalizeScheduledOrigin(postToDelete.scheduledOrigin ?? postToDelete.scheduled_origin);
    const isScheduled = Boolean(postToDelete.scheduledAt ?? postToDelete.scheduled_at);
    const delegatorId = Number(origin?.byUserId ?? origin?.postAsUser?.byUserId);
    if (!isScheduled || !origin || delegatorId !== Number(userId)) {
      const error = new Error('自分の投稿だけを削除できます。');
      error.statusCode = 403;
      throw error;
    }
  }
  const notesToDelete=await context.db.listNotesByPost(postId);

  context.db.attachmentCleanup?.useStorage?.(context.storage);
  const success = admin
    ? await require('./ModLogService').operation(context.db, 'admin', userId, 'delete_post', 'post', postId, () => context.db.adminDeletePost(postId), 'failure')
    : await context.db.deletePost(postId, effectiveOwnerId);
  if (!success) {
    throw new Error(admin ? 'Post not found' : 'You do not have permission to delete this post');
  }
  await require('./ReputationService').cancelPostEvents(context.db,postId,notesToDelete);

  timelineCacheManager.onPostDeleted(postId);
  getRecommendationService(context.db).invalidate(postId);
  invalidateImmutablePostCache(postId);
  try {
    await context.realtime?.revalidatePostSubscriptions?.(postId, context.db);
  } catch (error) {
    console.warn('[post-actions] post subscription revalidation failed:', error.message);
  }
  await syncParentPostMetrics(context, postToDelete);
}

async function runEditPostAction(context, { postId, userId, content, attachments, mask, mask_reason, maskReason, lock, replyControl, editRequestId, isArticle, articleTitle, fitsNormal }) {
  const post = await context.db.getPostById(postId);
  if (!post) throw Object.assign(new Error('Post not found'), { statusCode: 404 });
  if (post.userId !== userId) {
    if (hasRestrictedVisibility(post) && !await canViewPost(context.db, post, userId)) {
      throw Object.assign(new Error('Post not found'), { statusCode: 404 });
    }
    throw Object.assign(new Error('You can only edit your own posts'), { statusCode: 403 });
  }

  const { extractViewContent, EXTRACTION_VERSION } = require('../utils/viewContent');

  const postOptions = validatePostOptions({ isArticle, articleTitle }, post);
  const normalizedContent = content.trim();
  if (postOptions.isArticle && (!normalizedContent || [...normalizedContent].length > ARTICLE_LIMIT)) {
    throw Object.assign(new Error(`記事本文は1〜${ARTICLE_LIMIT}文字で入力してください`), { statusCode: 400 });
  }
  if (!postOptions.isArticle && fitsNormal === false) {
    throw Object.assign(new Error('通常投稿の文字数制限を超えています'), { statusCode: 400 });
  }
  const viewContent = extractViewContent(normalizedContent);

  // 指定されていない項目は保存済みの値を保つ。本文だけの編集で
  // マスク・鍵・添付が外れて公開範囲が広がらないようにする。
  let finalAttachments = attachments === undefined
    ? (Array.isArray(post.attachments) ? post.attachments : null)
    : [];
  let uploadedAttachmentKeys = [];
  const postService = new PostService({
    dbAdapter: context.db,
    storageAdapter: context.storage,
  });
  if (Array.isArray(attachments) && attachments.length > 0) {
    const existingPollIds = new Set(
      (Array.isArray(post.attachments) ? post.attachments : [])
        .filter((attachment) => attachment && attachment.type === 'poll' && attachment.poll_id !== undefined)
        .map((attachment) => String(attachment.poll_id)),
    );
    const usedAttachmentIds = new Set();
    // ファイル添付は作成時と同じ保存形へそろえる。本文データ付きの添付は
    // ストレージへ保存し、受け取ったオブジェクトはそのまま残さない。
    const fileAttachments = attachments
      .filter((attachment) => attachment?.type !== 'poll')
      .map((attachment) => (attachment.data !== undefined
        ? {
          id: attachment.id,
          buffer: decodeBase64File(attachment.data),
          fileName: attachment.fileName || attachment.name || 'file',
          contentType: normalizeContentType(attachment.contentType),
          ...(attachment.mask ? { mask: true } : {}),
          alt: attachment.alt,
        }
        : attachment));
    const prepared = await postService.prepareFileAttachments(fileAttachments, userId, usedAttachmentIds);
    uploadedAttachmentKeys = prepared.uploadedKeys;
    const previousFilesByKey = new Map((post.attachments || []).filter((item) => item?.key).map((item) => [item.key, item]));
    const preparedFiles = prepared.attachmentData.map((item) => {
      const previous = previousFilesByKey.get(item.key);
      return item.alt === undefined && previous?.alt !== undefined ? { ...item, alt: previous.alt } : item;
    });
    finalAttachments = [];
    try {
      for (const attachment of attachments) {
        if (attachment?.type === 'poll' && attachment.poll_id === undefined) {
          if (typeof context.db.createPoll !== 'function') throw new Error('Invalid attachment');
          const createdPoll = await context.db.createPoll({
            postId,
            userId,
            title: attachment.title || normalizedContent || '投票',
            options: attachment.options,
            allowMultiple: Boolean(attachment.allow_multiple ?? attachment.allowMultiple),
            allowOther: Boolean(attachment.allow_other ?? attachment.allowOther),
            showResultsBeforeVoting: Boolean(attachment.show_results_before_voting ?? attachment.showResultsBeforeVoting ?? true),
            expiresAt: attachment.expires_at ?? attachment.expiresAt ?? null,
          });
          const pollAttachmentId = typeof attachment.id === 'string'
            ? attachment.id
            : generateAttachmentId(usedAttachmentIds);
          usedAttachmentIds.add(pollAttachmentId);
          finalAttachments.push({ id: pollAttachmentId, type: 'poll', poll_id: String(createdPoll.id) });
          continue;
        }
        if (attachment?.type === 'poll') {
          if (!existingPollIds.has(String(attachment.poll_id))) {
            throw new Error('Invalid attachment');
          }
          const pollAttachmentId = typeof attachment.id === 'string'
            ? attachment.id
            : generateAttachmentId(usedAttachmentIds);
          usedAttachmentIds.add(pollAttachmentId);
          finalAttachments.push({ id: pollAttachmentId, type: 'poll', poll_id: String(attachment.poll_id) });
          continue;
        }
        finalAttachments.push(preparedFiles.shift());
      }
    } catch (error) {
      await postService.deleteUploadedKeys(uploadedAttachmentKeys);
      throw error;
    }
  }

  const extractedTags = await extractPostKeywordsSafely(viewContent);
  const keywordsDeferred = extractedTags === null;
  const editedTags = keywordsDeferred ? (Array.isArray(post.tags) ? post.tags : []) : extractedTags;
  const updatePayload = {
    content: normalizedContent,
    viewContent,
    view_content: viewContent,
    tags: editedTags,
    genres: keywordsDeferred
      ? (Array.isArray(post.genres) ? post.genres : [])
      : classifyPostGenresSafely(editedTags),
    tagsGeneratedAt: keywordsDeferred ? null : new Date().toISOString(),
    extractionVersion: keywordsDeferred ? 0 : EXTRACTION_VERSION,
    attachments: finalAttachments,
    mask: mask === undefined ? Boolean(post.mask) : Boolean(mask),
    mask_reason: (mask === undefined ? Boolean(post.mask) : Boolean(mask))
      ? normalizeMaskReason(mask_reason ?? maskReason ?? post.mask_reason ?? post.maskReason)
      : null,
    language: null,
    lock: lock === undefined ? Boolean(post.lock) : Boolean(lock),
  };

  if (isArticle !== undefined || articleTitle !== undefined) updatePayload.postOptions = postOptions;

  const isReply = Boolean(post.replyTo != null || post.reply_to != null);
  if (replyControl !== undefined && !isReply) {
    updatePayload.reply_control = replyControl;
    updatePayload.replyControl = replyControl;
  }

  context.db.attachmentCleanup?.useStorage?.(context.storage);
  let updated;
  try {
    updated = await context.db.updatePost(postId, updatePayload);
    if (!updated) throw Object.assign(new Error('Post not found'), { statusCode: 404 });
  } catch (error) {
    await postService.deleteUploadedKeys(uploadedAttachmentKeys);
    throw error;
  }
  if (keywordsDeferred) enqueueKeywordBackfill(context, postId);
  try {
    await require('./ReputationService').syncPostTrust(context.db, postId);
  } catch (error) {
    console.warn('[post-actions] edit trust sync failed:', error.message);
  }
  invalidateImmutablePostCache(postId);

  // 返信制限変更時スレッド全体に伝播、条件外の返信を削除
  if (!isReply && replyControl !== undefined) {
    try {
      let replyIds = [];
      if (typeof context.db.getThreadReplyPostIds === 'function') {
        // 伝播対象はスレッド全体。ページを最後まで辿って集める。
        let offset = 0;
        for (;;) {
          const page = await context.db.getThreadReplyPostIds(postId, 500, offset);
          const pageIds = page?.ids || [];
          replyIds.push(...pageIds);
          if (!page?.has_more || pageIds.length === 0) break;
          offset += pageIds.length;
        }
      } else if (typeof context.db.getReplyPostIds === 'function') {
        replyIds = (await context.db.getReplyPostIds(postId, 500, 0))?.ids || [];
      }
      if (replyIds.length > 0) {
        const existingReplies = await context.db.getPostsByIds(replyIds);
        let mentionedUserIds;
        for (const reply of existingReplies) {
          if (!reply) continue;
          if (replyControl !== 'everyone' && Number(reply.userId) !== Number(userId)) {
            mentionedUserIds ??= extractMentionedUserIds(normalizedContent);
            const isMentioned = mentionedUserIds.has(Number(reply.userId));
            let permitted = false;
            if (replyControl === 'following') {
              permitted = isMentioned || (
                typeof context.db.isFollowing === 'function'
                && await context.db.isFollowing(Number(userId), Number(reply.userId))
              );
            } else if (replyControl === 'mentioned') {
              permitted = isMentioned;
            }
            if (!permitted) {
              if (typeof context.db.adminDeletePost === 'function') await context.db.adminDeletePost(reply.id);
              else if (typeof context.db.deletePost === 'function') await context.db.deletePost(reply.id, reply.userId);
              timelineCacheManager.onPostDeleted(reply.id);
              invalidateImmutablePostCache(reply.id);
              continue;
            }
          }
          const updatedReply = await context.db.updatePost(reply.id, {
            reply_control: replyControl,
            replyControl,
          }).catch(() => {});
          if (updatedReply) {
            timelineCacheManager.updatePost(updatedReply);
            invalidateImmutablePostCache(reply.id);
          }
        }
      }
    } catch (cleanupError) {
      console.warn('[post-actions] Failed to clean up invalid replies on post edit:', cleanupError.message);
    }
  }

  timelineCacheManager.updatePost(updated);
  const recommendations = getRecommendationService(context.db);
  recommendations.invalidate(postId);
  recommendations.enqueue(postId, { priority: true });
  try {
    await context.realtime?.revalidatePostSubscriptions?.(postId, context.db);
  } catch (error) {
    console.warn('[post-actions] post subscription revalidation failed:', error.message);
  }
  try {
    if (editRequestId) context.realtime?.publishPostUpdated?.(postId, { userId, editRequestId });
    else context.realtime?.publishPostUpdated?.(postId);
  } catch (error) {
    console.warn('[post-actions] post update realtime delivery failed:', error.message);
  }
  enqueueGeminiModeration(context, updated);
  return updated;
}

/**
 * 完全に同一の編集が同時に投入された場合は、1回の実行結果を共有する。
 * 添付を含む編集はキーが本文だけでは一意にならないため対象外とする。
 * 先の実行が完了すれば即座にキーは解放され、通常の連続編集には影響しない。
 */
function buildEditDedupeKey({ postId, userId, content, mask, mask_reason, maskReason, lock, replyControl }) {
  if (postId == null || userId == null || typeof content !== 'string') return null;
  return [
    Number(postId),
    Number(userId),
    replyControl === undefined ? 'u' : String(replyControl),
    mask === undefined ? 'u' : (mask ? 1 : 0),
    lock === undefined ? 'u' : (lock ? 1 : 0),
    mask ? (normalizeMaskReason(mask_reason ?? maskReason) || '') : '',
    content,
  ].join('\u0000');
}

async function processEditPostAction(context, payload) {
  const hasAttachments = Array.isArray(payload.attachments) && payload.attachments.length > 0;
  const features = ['write', 'posts'];
  if (hasAttachments) {
    if (payload.attachments.some(attachment => attachment?.type === 'poll')) features.push('polls');
    if (payload.attachments.some(attachment => attachment?.type !== 'poll')) features.push('uploads');
  }
  const user = await assertAuthenticatedUserAccess(context.authRequest, context.db, features);
  if (Number(user.id) !== Number(payload.userId)) {
    const error = new Error('自分の投稿だけを編集できます。');
    error.statusCode = 403;
    throw error;
  }
  if (payload.attachments !== undefined) {
    const attachmentOwnerIds = hasAttachments ? await resolveAttachmentOwnerIds(context.db, Number(user.id)) : [];
    const renamedAttachmentIds = normalizeLegacyAttachmentReferences(payload.attachments, attachmentOwnerIds);
    if (typeof payload.content === 'string') {
      payload.content = rewriteLegacyAttachReferences(payload.content, renamedAttachmentIds);
    }
    validateAttachmentReferences(payload.attachments, attachmentOwnerIds);
  }
  // 添付の明示指定（空配列での全削除を含む）は集約の対象にしない。
  if (payload.attachments !== undefined || payload.isArticle !== undefined || payload.articleTitle !== undefined) {
    return runEditPostAction(context, payload);
  }

  const dedupeKey = buildEditDedupeKey(payload);
  if (!dedupeKey) return runEditPostAction(context, payload);

  const existing = inFlightEditActions.get(dedupeKey);
  if (existing) return existing;

  const task = runEditPostAction(context, payload).finally(() => {
    if (inFlightEditActions.get(dedupeKey) === task) inFlightEditActions.delete(dedupeKey);
  });
  inFlightEditActions.set(dedupeKey, task);
  return task;
}

module.exports = {
  publishNewTimelinePost,
  publishNewPostReply,
  syncParentPostMetrics,
  withRepostActionResult,
  withPostCreateResult,
  notifyPostAction,
  processCreatePostAction,
  processDeletePostAction,
  processEditPostAction,
};
