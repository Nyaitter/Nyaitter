'use strict';

const { normalizeGroupMemberPageOptions } = require('../utils/groupMemberPage');

const { publicDisplayRanks } = require('../utils/rankDisplay');

const crypto = require('crypto');
const express = require('express');
const config = require('../config');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const { serializePostsByIds, attachGroupBadgesToUsers, serializeUserBrief, invalidateUserBriefCache, clearUserBriefCache } = require('../utils/serialize');
const { viewerKeyForRequest } = require('../utils/clientIp');
const { getPublicUrl , resolveUserIdValue } = require('../utils/nyaitterAddress');
const { createNotificationIfAllowed } = require('../services/NotificationDeliveryService');
const { resolvePostingUser } = require('../services/auth/PostAsUserService');
const { hasBlockRelationship, identityIdsForUser, identityIdsOf } = require('../utils/blockRelationship');
const {
  GROUP_VISIBILITIES,
  normalizeGroupId,
  normalizeVisibility,
  normalizePermissionList,
  normalizeUserId,
  normalizeLimit,
  normalizeOffset,
  normalizePostId,
  isOwner,
  isAdmin,
  resolveGroupMembership,
  requireGroupPermission,
  requireActiveMembership,
  countCreatedGroups,
  createGroupWithDefaultRoles,
  getDefaultMemberRole,
  getDefaultSystemRole,
  isDefaultOwnerRole,
} = require('../services/GroupService');

const { transferConnectHostIfNeeded } = require('../services/ConnectService');

const api = require('../utils/ApiRegistry');
const { isAcceptableDesignatedImageValue, normalizeDesignatedImageValue } = require('../utils/designatedImage');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const { interestOptions, scoreRecommendedPosts } = require('../utils/recommendation');
const { readValueEvidence } = require('../utils/recommendationValue');

const router = api.createRouter({
  tag: 'groups',
  basePath: '/groups',
  description: 'グループ・コミュニティ API',
});

function getDb(req) {
  return req.app.locals.dbAdapter;
}

const { createKeyedLock } = require('../utils/keyedLock');
const { createRateLimiter } = require('../middleware/rateLimit');
const groupJoinLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const groupCreateLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const groupBanLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const groupLeaveLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const { encodeSignedCursor, decodeSignedCursor } = require('../utils/signedCursor');
// 参加状態・所有権・公開範囲の変更は、確認と更新の間に割り込まれると
// 上限超過や不整合ができるため、グループ単位で直列化する。
const runGroupWriteSerialized = createKeyedLock();
const runGroupCreateSerialized = createKeyedLock();

function withGroupWrite(req, action) {
  const key = normalizeGroupId(req.params.groupId) || String(req.params.groupId || '');
  return runGroupWriteSerialized(key, action);
}

function requireInteractiveSession(req, res, next) {
  if (req.user?.tokenType !== 'session') {
    return res.status(403).json({ error: 'この操作にはログイン済み端末のセッションが必要です。' });
  }
  return next();
}

const RECOMMENDED_CURSOR_PREFIX = 'grec1.';
const RECOMMENDED_MAX_WINDOWS = 10;

function encodeRecommendedCursor(state) {
  return encodeSignedCursor(RECOMMENDED_CURSOR_PREFIX, state);
}

// 一覧モードをまたいでカーソルを引き継げるよう、状態の形が同じ
// 可視ページング側のカーソルもここで読む。
function decodeRecommendedCursor(rawCursor) {
  const parsed = decodeSignedCursor([RECOMMENDED_CURSOR_PREFIX, VISIBLE_CURSOR_PREFIX], rawCursor);
  if (!parsed) return null;
  return {
    cursor: typeof parsed.c === 'string' && parsed.c ? parsed.c : null,
    beforeId: Number.isInteger(Number(parsed.b)) && Number(parsed.b) > 0 ? Number(parsed.b) : null,
    offset: Math.max(0, Number(parsed.o) || 0),
    rankedAt: Number.isSafeInteger(parsed.t) && parsed.t > 0 ? parsed.t : null,
    returned: Math.max(0, Number(parsed.n) || 0),
  };
}

async function getRecommendedGroupPostPage(db, groupId, { limit, offset, beforeId, authorId, subType, rawCursor, viewerId, order = 'latest' }) {
  const windowSize = Math.min(limit * 4, 100);
  // latest 以外の並びではアダプタがカーソルを返さないため、窓の前進は
  // 候補の消費件数（offset）で管理する。
  const useOffsetAdvance = order !== 'latest';
  const resumed = decodeRecommendedCursor(rawCursor);
  let windowCursor = resumed ? resumed.cursor : (useOffsetAdvance ? null : (rawCursor || null));
  let windowBeforeId = resumed ? resumed.beforeId : (useOffsetAdvance ? null : beforeId);
  let windowOffset = resumed ? resumed.offset : offset;
  let skip = resumed ? resumed.returned : 0;
  const now = resumed?.rankedAt || Date.now();
  // A cursor must rank its window against the same clock on the next page.
  const saveCursor = state => encodeRecommendedCursor({ ...state, t: now });
  let scoringOptions;
  const getScoringOptions = () => scoringOptions ||= db.getUserRecommendationProfile(viewerId, { extendedCandidateIds: [] })
    .then(profile => ({
      ...interestOptions(profile, now),
      directFollows: new Set(profile.follows),
      reactedPostIds: new Set(profile.reacted),
      dislikedPostIds: new Set(profile.dislikedPostIds),
      dislikedAuthorCounts: profile.dislikedAuthorCounts,
      negativeTagCounts: profile.negativeTagCounts,
      blockedAuthors: new Set([...(profile.blockedAuthors || []), ...(profile.mutedAuthors || [])]),
    }));
  const ids = [];
  let hasMore = false;
  let nextCursor = null;

  for (let windowIndex = 0; windowIndex < RECOMMENDED_MAX_WINDOWS; windowIndex += 1) {
    const isLastWindow = windowIndex === RECOMMENDED_MAX_WINDOWS - 1;
    const candidatePage = await db.getGroupPostIds(groupId, {
      limit: windowSize, offset: windowOffset, beforeId: windowBeforeId, authorId, subType, cursor: windowCursor, order,
      viewerId, excludeViewerPosts: true,
    });
    const candidatePosts = await db.getPostsByIds(candidatePage.ids || []);
    // Page the existing, membership-scoped candidate source; never retrieve global posts here.
    const candidates = (candidatePosts || []).filter(post => Number(post.userId ?? post.user_id) !== Number(viewerId));
    let rankedIds = [];
    if (candidates.length) {
      const [options, valueEvidence] = await Promise.all([getScoringOptions(), readValueEvidence(db, candidates)]);
      rankedIds = scoreRecommendedPosts(candidates, {
        ...options, viewerId, now, valueEvidence, limit: windowSize,
      }).map(row => row.id);
    }
    const remaining = rankedIds.slice(skip);
    const rawNext = candidatePage.next_cursor;
    const nextWindowCursor = !useOffsetAdvance && typeof rawNext === 'string' && rawNext ? rawNext : null;
    const nextWindowBeforeId = !useOffsetAdvance && !nextWindowCursor && Number.isInteger(Number(rawNext)) && Number(rawNext) > 0 ? Number(rawNext) : null;
    const consumed = (candidatePage.ids || []).length;
    const nextWindowOffset = useOffsetAdvance ? windowOffset + consumed : 0;
    const canAdvance = Boolean(candidatePage.has_more)
      && (useOffsetAdvance ? consumed > 0 : (nextWindowCursor != null || nextWindowBeforeId != null));
    const nextWindowState = { c: nextWindowCursor, b: nextWindowBeforeId, o: nextWindowOffset, n: 0 };

    if (ids.length >= limit) {
      // ページは埋まっている。未返却の適格投稿が残る位置を探す。
      if (remaining.length > 0) {
        hasMore = true;
        nextCursor = saveCursor({ c: windowCursor, b: windowBeforeId, o: windowOffset, n: skip });
      } else if (canAdvance && isLastWindow) {
        hasMore = true;
        nextCursor = saveCursor(nextWindowState);
      }
      if (remaining.length > 0 || !canAdvance || isLastWindow) break;
    } else {
      const take = remaining.slice(0, limit - ids.length);
      ids.push(...take);
      if (ids.length >= limit && take.length < remaining.length) {
        hasMore = true;
        nextCursor = saveCursor({ c: windowCursor, b: windowBeforeId, o: windowOffset, n: skip + take.length });
        break;
      }
      if (!canAdvance) break;
      if (isLastWindow) {
        hasMore = true;
        nextCursor = saveCursor(nextWindowState);
        break;
      }
    }
    windowCursor = nextWindowCursor;
    windowBeforeId = nextWindowBeforeId;
    windowOffset = nextWindowOffset;
    skip = 0;
  }
  return { ids, has_more: hasMore, next_cursor: nextCursor };
}

const VISIBLE_CURSOR_PREFIX = 'gvis1.';
const VISIBLE_MAX_WINDOWS = 10;

function encodeVisibleCursor(state) {
  return encodeSignedCursor(VISIBLE_CURSOR_PREFIX, state);
}

function decodeVisibleCursor(rawCursor) {
  const parsed = decodeSignedCursor([VISIBLE_CURSOR_PREFIX, RECOMMENDED_CURSOR_PREFIX], rawCursor);
  if (!parsed) return null;
  return {
    cursor: typeof parsed.c === 'string' && parsed.c ? parsed.c : null,
    beforeId: Number.isInteger(Number(parsed.b)) && Number(parsed.b) > 0 ? Number(parsed.b) : null,
    offset: Math.max(0, Number(parsed.o) || 0),
    returned: Math.max(0, Number(parsed.n) || 0),
  };
}

// 候補ページを辿り、閲覧者に表示できる投稿だけを数えてページを組み立てる。
// 並びが latest 以外ではアダプタがカーソルを返さないため、窓の前進は候補の消費件数で管理する。
async function getVisibleGroupPostPage(db, fetchPage, { limit, offset, beforeId, rawCursor, viewerId, publicUrl, visibilityUser, order = 'latest', serializeOptions }) {
  const windowSize = Math.min(limit * 4, 100);
  const useOffsetAdvance = order !== 'latest';
  const resumed = decodeVisibleCursor(rawCursor);
  let windowCursor = resumed ? resumed.cursor : (useOffsetAdvance ? null : (rawCursor || null));
  let windowBeforeId = resumed ? resumed.beforeId : (useOffsetAdvance ? null : beforeId);
  let windowOffset = resumed ? resumed.offset : 0;
  let skip = resumed ? resumed.returned : offset;
  const posts = [];
  let hasMore = false;
  let nextCursor = null;
  const visibilityContextOut = { context: null };
  const options = { ...serializeOptions, visibilityContextOut };

  for (let windowIndex = 0; windowIndex < VISIBLE_MAX_WINDOWS; windowIndex += 1) {
    const isLastWindow = windowIndex === VISIBLE_MAX_WINDOWS - 1;
    const candidatePage = await fetchPage({ limit: windowSize, offset: windowOffset, beforeId: windowBeforeId, cursor: windowCursor });
    const candidateIds = candidatePage.ids || [];
    const serialized = await serializePostsByIds(db, candidateIds, viewerId, publicUrl, visibilityUser, visibilityContextOut.context, options);
    const visibleById = new Map(serialized.map((post) => [Number(post.id), post]));
    const visible = candidateIds.map((id) => visibleById.get(Number(id))).filter(Boolean);
    const remaining = visible.slice(skip);
    const rawNext = candidatePage.next_cursor;
    const nextWindowCursor = !useOffsetAdvance && typeof rawNext === 'string' && rawNext ? rawNext : null;
    const nextWindowBeforeId = !useOffsetAdvance && !nextWindowCursor && Number.isInteger(Number(rawNext)) && Number(rawNext) > 0 ? Number(rawNext) : null;
    const nextWindowOffset = useOffsetAdvance ? windowOffset + candidateIds.length : 0;
    const canAdvance = Boolean(candidatePage.has_more)
      && (useOffsetAdvance ? candidateIds.length > 0 : (nextWindowCursor != null || nextWindowBeforeId != null));
    const nextWindowState = { c: nextWindowCursor, b: nextWindowBeforeId, o: nextWindowOffset, n: 0 };

    if (posts.length >= limit) {
      if (remaining.length > 0) {
        hasMore = true;
        nextCursor = encodeVisibleCursor({ c: windowCursor, b: windowBeforeId, o: windowOffset, n: skip });
      } else if (canAdvance && isLastWindow) {
        hasMore = true;
        nextCursor = encodeVisibleCursor(nextWindowState);
      }
      if (remaining.length > 0 || !canAdvance || isLastWindow) break;
    } else {
      const take = remaining.slice(0, limit - posts.length);
      posts.push(...take);
      if (posts.length >= limit && take.length < remaining.length) {
        hasMore = true;
        nextCursor = encodeVisibleCursor({ c: windowCursor, b: windowBeforeId, o: windowOffset, n: skip + take.length });
        break;
      }
      if (!canAdvance) break;
      if (isLastWindow) {
        hasMore = true;
        nextCursor = encodeVisibleCursor(nextWindowState);
        break;
      }
    }
    windowCursor = nextWindowCursor;
    windowBeforeId = nextWindowBeforeId;
    windowOffset = nextWindowOffset;
    skip = Math.max(0, skip - visible.length);
  }
  return { posts, has_more: hasMore, next_cursor: nextCursor };
}

function errorResponse(res, error, contextMessage = 'server error') {
  console.error(`[groups] ${contextMessage}:`, error);
  const status = error.statusCode || error.status || (error.message?.includes('見つかりません') ? 404 : 500);
  return res.status(status).json({
    error: status >= 500 ? '内部エラーが発生しました。' : (error.message || '内部エラーが発生しました。'),
  });
}

function groupPayload(group, { roles = null, membership = null, owner = null } = {}) {
  return {
    id: String(group.id),
    owner_id: Number(group.ownerId ?? group.owner_id),
    name: group.name || '',
    description: group.description || '',
    icon_data: group.iconData ?? group.icon_data ?? null,
    header_image: group.headerImage ?? group.header_image ?? null,
    visibility: group.visibility || 'open',
    member_count: Math.max(0, Number(group.memberCount ?? group.member_count) || 0),
    created_at: group.createdAt ?? group.created_at ?? null,
    updated_at: group.updatedAt ?? group.updated_at ?? null,
    ...(owner ? { owner } : {}),
    ...(membership ? { membership } : {}),
    ...(roles ? { roles } : {}),
  };
}

function rolePayload(role) {
  return {
    id: String(role.id),
    group_id: String(role.groupId ?? role.group_id),
    name: role.name || '',
    permissions: Array.isArray(role.permissions) ? role.permissions : [],
    is_system: Boolean(role.isSystem ?? role.is_system),
    sort_order: Number(role.sortOrder ?? role.sort_order) || 0,
  };
}

function membershipPayload(membership) {
  if (!membership) return null;
  return {
    group_id: String(membership.groupId ?? membership.group_id),
    user_id: Number(membership.userId ?? membership.user_id),
    role_id: membership.roleId ?? membership.role_id ?? null,
    status: membership.status || 'active',
    joined_at: membership.joinedAt ?? membership.joined_at ?? null,
  };
}

async function getGroupOr404(req, res) {
  const groupId = normalizeGroupId(req.params.groupId);
  if (!groupId) {
    res.status(400).json({ error: 'グループIDが正しくありません。' });
    return null;
  }
  const group = await getDb(req).getGroupById(groupId);
  if (!group) {
    res.status(404).json({ error: 'グループが見つかりません。' });
    return null;
  }
  return group;
}
// 非公開グループは、参加中のメンバー、所有者、招待中の人だけが扱える。
// 詳細取得と同じ規則を他の経路にも適用し、存在を秘匿する。
async function assertPrivateGroupVisible(req, group, membership) {
	if (group.visibility !== 'private') return true;
	const viewerId = req.user?.id ?? null;
	if (viewerId == null) return false;
	const db = getDb(req);
	if (membership === undefined) membership = await db.getGroupMembership(group.id, viewerId);
	if (membership?.status === 'active') return true;
	if (isOwner(group, viewerId)) return true;
	if (membership?.status === 'banned') return false;
	const invites = await db.getGroupInvites({
		groupId: group.id, inviteeId: viewerId, status: 'pending', limit: 1,
	});
	return invites.length > 0;
}


async function listGroupInvitePermissionUserIds(db, group) {
  return db.getGroupMemberIdsWithPermission(group.id, 'invite');
}

async function cancelPendingGroupJoinRequests(db, groupId, userId) {
  const requests = await db.getGroupJoinRequests({ groupId, userId, status: 'pending', limit: 100 });
  await Promise.all(requests.map((request) => db.updateGroupJoinRequest(request.id, { status: 'cancelled' })));
}

async function cancelPendingGroupInvites(db, groupId, userId) {
  const invites = await db.getGroupInvites({ groupId, inviteeId: userId, status: 'pending', limit: 100 });
  await Promise.all(invites.map((invite) => db.updateGroupInvite(invite.id, { status: 'cancelled' })));
}

// 参加状態の変更で、見られなくなったグループポストとタイムラインの購読を外す。
// 投稿購読の見直しは従来どおり後追いで行う。ストリームの見直しだけ、
// 離脱・禁止・禁止解除では応答を返す前に待ち、直後の投稿合図が届かないようにする。
async function revalidateGroupPostSubscriptions(req, groupId, knownPostIds = null, { awaitStream = false } = {}) {
  const realtime = req.app?.locals?.realtime;
  if (!realtime) return 0;
  if (typeof realtime.revalidateGroupPostSubscriptions === 'function') {
    Promise.resolve(realtime.revalidateGroupPostSubscriptions(groupId, getDb(req), knownPostIds)).catch(() => {});
  }
  if (typeof realtime.revalidateGroupStreamSubscriptions !== 'function') return 0;
  const streamPromise = Promise.resolve(realtime.revalidateGroupStreamSubscriptions(groupId, getDb(req))).catch(() => 0);
  if (!awaitStream) {
    streamPromise.catch(() => {});
    return 0;
  }
  return streamPromise;
}

// グループの参加状態が変わった利用者は、グループ公開スペースの資格確認を
// 取り直す。キャッシュに残った真値で退出直後のボイス参加が通らないようにする。
function invalidateSpaceGroupMembership(req) {
  req.app?.locals?.invalidateRealtimeMembershipByPrefix?.('space-group-member:');
}

// 禁止は人格単位で効く。親や共同運用者が禁止されていればインポスターでも参加できない。
async function isIdentityBannedFromGroup(db, groupId, userId) {
  const identityIds = await identityIdsForUser(db, userId).catch(() => new Set([Number(userId)]));
  const memberships = await Promise.all(
    [...identityIds].map((identityId) => db.getGroupMembership(groupId, identityId)),
  );
  return memberships.some((membership) => membership?.status === 'banned');
}

// グループを離れた人の参加記録は、対象グループのインスタンスから外す。
async function removeGroupConnectParticipants(req, groupId, userIds) {
  const db = getDb(req);
  if (typeof db.listUserConnectInstances !== 'function') return;
  for (const userId of userIds) {
    const collected = [];
    for (let offset = 0; ; offset += 100) {
      const instances = await db.listUserConnectInstances(userId, { limit: 100, offset }).catch(() => []);
      collected.push(...(instances || []));
      if (!instances || instances.length < 100) break;
    }
    {
      for (const instance of collected) {
        if (String(instance.type || '') !== 'group') continue;
        if (String(instance.groupId ?? instance.group_id ?? '') !== String(groupId)) continue;
        req.app?.locals?.realtime?.leaveConnect?.(userId, instance.id);
        await db.deleteConnectParticipant(instance.id, userId).catch(() => false);
        await transferConnectHostIfNeeded(db, instance.id, userId).catch(() => null);
        await db.updateConnectInstanceParticipantCount(instance.id).catch(() => null);
        req.app?.locals?.invalidateRealtimeMembership?.(`connect-participant:${instance.id}:${userId}`);
      }
    }
  }
}

async function getDefaultMemberRoleOrThrow(db, groupId) {
  const roles = await db.getGroupRoles(groupId);
  const memberRole = getDefaultMemberRole(roles);
  if (!memberRole) throw new Error('グループの標準ロールが見つかりません。');
  return memberRole;
}

async function assertMembershipCapacity(req, group, userId) {
  const groupMaximum = Number(config.limits.groupMaxMembersPerGroup) || 0;
  if (groupMaximum > 0 && Number(group.memberCount ?? group.member_count) >= groupMaximum) {
    const error = new Error('このグループは参加者数の上限に達しています。');
    error.statusCode = 409;
    throw error;
  }
  const userMaximum = Number(config.limits.groupMaxMembershipsPerUser) || 0;
  if (userMaximum > 0) {
    const groups = await getDb(req).getUserGroups(userId, { status: 'active', limit: userMaximum + 1 });
    if (groups.length >= userMaximum) {
      const error = new Error('参加グループ数の上限に達しています。');
      error.statusCode = 409;
      throw error;
    }
  }
}

router.get({
  path: '/',
  summary: 'グループ一覧の検索・取得',
  auth: 'optional',
}, optionalAuth, async (req, res) => {
  const db = getDb(req);
  const limit = normalizeLimit(req.query?.limit, 20);
  const offset = normalizeOffset(req.query?.offset, 0);
  const query = typeof req.query?.query === 'string' ? req.query.query.trim() : '';

  try {
    const groups = await db.getGroupsByVisibility({ query, visibility: ['open', 'open_invite'], limit, offset });
    res.json({
      groups: groups.map((g) => groupPayload(g)),
      limit,
      offset,
    });
  } catch (error) {
    if (error.statusCode === 400) return res.status(400).json({ error: error.message });
    console.error('[groups] list error:', error);
    res.status(500).json({ error: 'グループ一覧の取得に失敗しました。' });
  }
});

router.post({
  path: '/',
  summary: '新規グループの作成',
  auth: 'required',
}, requireAuth, groupCreateLimiter, async (req, res) => {
  const db = getDb(req);
  const name = String(req.body?.name || '').trim();
  const description = String(req.body?.description || '').trim();
  const visibility = normalizeVisibility(req.body?.visibility);
  if (String(req.body?.visibility || '').trim() && visibility === null) {
    return res.status(400).json({ error: 'グループの公開範囲が正しくありません。' });
  }
  if (req.body?.category != null && typeof req.body.category !== 'string') {
    return res.status(400).json({ error: 'カテゴリの形式が正しくありません。' });
  }
  const category = String(req.body?.category || '').trim() || null;
  if (category && category.length > config.limits.groupCategoryLength) {
    return res.status(400).json({ error: 'カテゴリが長すぎます。' });
  }

  if (!name || name.length > config.limits.groupNameLength) {
    return res.status(400).json({ error: 'グループ名の長さが正しくありません。' });
  }
  if (description.length > config.limits.groupDescriptionLength) {
    return res.status(400).json({ error: 'グループの説明の長さが正しくありません。' });
  }

  const iconData = req.body?.icon_data ?? req.body?.iconData ?? null;
  const headerImage = req.body?.header_image ?? req.body?.headerImage ?? null;
  if (!isAcceptableDesignatedImageValue(iconData, req.user.id)) {
    return res.status(400).json({ error: 'アイコンに指定できないファイルです。' });
  }
  if (!isAcceptableDesignatedImageValue(headerImage, req.user.id)) {
    return res.status(400).json({ error: 'ヘッダー画像に指定できないファイルです。' });
  }

  try {
    // 件数確認から作成までを作成者単位で直列化し、同時作成で上限を超えないようにする。
    const createLimit = Number(config.limits.groupMaxCreatedPerUser) || 0;
    const outcome = await runGroupCreateSerialized(String(req.user.id), async () => {
      if (createLimit > 0 && await countCreatedGroups(db, req.user.id) >= createLimit) {
        return { limited: true };
      }
      const group = await createGroupWithDefaultRoles(db, {
        name,
        description,
        visibility,
        category,
        ownerId: req.user.id,
        iconData: normalizeDesignatedImageValue(iconData),
        headerImage: normalizeDesignatedImageValue(headerImage),
      });
      return { group };
    });
    if (outcome.limited) {
      return res.status(409).json({ error: `グループは最大${createLimit}件まで作成できます。` });
    }
    const group = outcome.group;
    invalidateUserBriefCache(req.user.id);

    res.status(201).json({ group: groupPayload(group) });
  } catch (error) {
    console.error('[groups] create error:', error);
    res.status(500).json({ error: 'グループの作成に失敗しました。' });
  }
});

router.get({
  path: '/mine',
  summary: '所属グループ一覧の取得',
  auth: 'required',
}, requireAuth, async (req, res) => {
  const db = getDb(req);
  const limit = normalizeLimit(req.query?.limit, 50);
  const offset = normalizeOffset(req.query?.offset, 0);

  try {
    const groups = await db.getUserGroups(req.user.id, { status: 'active', limit, offset });
    res.json({
      groups: groups.map((g) => groupPayload(g)),
      limit,
      offset,
    });
  } catch (error) {
    console.error('[groups] mine error:', error);
    res.status(500).json({ error: '参加グループ一覧の取得に失敗しました。' });
  }
});

router.get({
  path: '/invites/mine',
  summary: '自分宛てのグループ招待状一覧取得',
  auth: 'required',
}, requireAuth, async (req, res) => {
  const db = getDb(req);
  try {
    const rawInvites = await db.getGroupInvites({
      inviteeId: req.user.id,
      status: 'pending',
      limit: normalizeLimit(req.query.limit, 100, 100),
      offset: normalizeOffset(req.query.offset),
    });
    const groupIds = [...new Set(rawInvites.map((inv) => inv.groupId ?? inv.group_id).filter((id) => id != null))];
    const inviterIds = [...new Set(rawInvites.map((inv) => inv.inviterId ?? inv.inviter_id).filter((id) => id != null))];
    const [groups, inviters] = await Promise.all([
      groupIds.length ? db.getGroupsByIds(groupIds) : [],
      inviterIds.length ? db.getUsersByIds(inviterIds) : [],
    ]);
    const groupsById = new Map((groups || []).filter(Boolean).map((group) => [String(group.id), group]));
    const invitersById = new Map((inviters || []).filter(Boolean).map((user) => [Number(user.id), user]));
    const invites = rawInvites.map((inv) => {
      const group = groupsById.get(String(inv.groupId ?? inv.group_id)) || null;
      const inviter = invitersById.get(Number(inv.inviterId ?? inv.inviter_id)) || null;
      return {
        ...inv,
        group: group ? groupPayload(group) : null,
        inviter: inviter ? { id: inviter.id, name: inviter.name, scid: inviter.scid, icon: inviter.icon } : null,
      };
    });
    res.json({ invites });
  } catch (error) {
    console.error('[groups] user invites error:', error);
    res.status(500).json({ error: 'グループ招待の取得に失敗しました。' });
  }
});

router.post({
  path: '/invites/:inviteId/respond',
  summary: 'グループ招待への応答',
  auth: 'required',
}, requireAuth, async (req, res) => {
  const decision = String(req.body?.decision || '').toLowerCase();
  if (!['accept', 'decline'].includes(decision)) {
    return res.status(400).json({ error: '招待への応答が正しくありません。' });
  }
  const db = getDb(req);
  const inviteId = String(req.params.inviteId || '').trim();

  try {
    const peekInvite = await db.getGroupInvite(inviteId);
    const inviteGroupId = peekInvite?.groupId ?? peekInvite?.group_id;
    // 応答の確定とメンバーシップ作成をグループ単位で直列化し、招待は中で読み直す。
    return await runGroupWriteSerialized(String(inviteGroupId ?? inviteId), async () => {
    const invite = await db.getGroupInvite(inviteId);
    if (!invite || invite.status !== 'pending') {
      return res.status(404).json({ error: '保留中の招待が見つかりません。' });
    }
    if (Number(invite.inviteeId ?? invite.invitee_id) !== Number(req.user.id)) {
      return res.status(403).json({ error: 'この招待に応答する権限がありません。' });
    }
    const groupId = invite.groupId ?? invite.group_id;
    if (decision === 'accept') {
      const existing = await db.getGroupMembership(groupId, req.user.id);
      if (existing?.status === 'banned' || await isIdentityBannedFromGroup(db, groupId, req.user.id)) {
        return res.status(403).json({ error: 'このグループへの参加を禁止されています。' });
      }
      if (existing?.status !== 'active') {
        const group = await db.getGroupById(groupId);
        // オーナーとのブロック関係があると受諾できない。招待は残し、ブロック解除後の受諾を妨げない。
        if (group && await hasBlockRelationship(db, req.user.id, Number(group.ownerId ?? group.owner_id))) {
          return res.status(403).json({ error: 'ブロック関係のあるグループには参加できません。' });
        }
        if (group) await assertMembershipCapacity(req, group, req.user.id);
        const memberRole = await getDefaultMemberRoleOrThrow(db, groupId);
        await db.createGroupMembership({ groupId, userId: req.user.id, roleId: memberRole.id, status: 'active', joinedAt: new Date().toISOString() });
      }
      invalidateUserBriefCache(req.user.id);
    }
    const updated = await db.updateGroupInvite(invite.id, {
      status: decision === 'accept' ? 'accepted' : 'declined',
      respondedAt: new Date().toISOString(),
    });
    res.json({ success: true, invite: updated });
    });
  } catch (error) {
    console.error('[groups] respond invite error:', error);
    res.status(500).json({ error: '招待への応答に失敗しました。' });
  }
});

router.get({
  path: '/:groupId',
  summary: 'グループ詳細情報の取得',
  auth: 'optional',
}, optionalAuth, async (req, res) => {
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    const db = getDb(req);
    // 所有者取得と自分の参加状態の取得は独立しているため重ねる。
    const ownerPromise = (async () => {
      const owner = await db.getUserById(group.ownerId ?? group.owner_id);
      await attachGroupBadgesToUsers(db, [owner]);
      return owner;
    })();
    ownerPromise.catch(() => {});
    let membershipState = { membership: null };
    let groupRoles = [];
    let pendingJoinRequest = null;
    if (req.user) {
      const postingUser = await resolvePostingUser(req, db, req.query.post_as_user_id);
      [membershipState, pendingJoinRequest] = await Promise.all([
        resolveGroupMembership(db, group, postingUser.id),
        db.getGroupJoinRequests({ groupId: group.id, userId: postingUser.id, status: 'pending', limit: 1 })
          .then((requests) => requests[0] || null),
      ]);
      if (membershipState.membership?.status === 'active') {
        groupRoles = await db.getGroupRoles(group.id);
      }
      // 非公開グループの詳細は、参加中のメンバーと招待中の人だけが見る。
      if (group.visibility === 'private'
        && membershipState.membership?.status !== 'active'
        && !isOwner(group, postingUser.id)) {
        const invites = membershipState.membership?.status === 'banned'
          ? []
          : await db.getGroupInvites({
            groupId: group.id, inviteeId: postingUser.id, status: 'pending', limit: 1,
          });
        if (invites.length === 0) return res.status(404).json({ error: 'グループが見つかりません。' });
      }
    } else if (group.visibility === 'private') {
      return res.status(404).json({ error: 'グループが見つかりません。' });
    }
    const owner = await ownerPromise;
    res.json({
      group: groupPayload(group, {
        owner: owner ? { id: owner.id, name: owner.name || '', nyaitter_id: owner.handle || null, icon_data: owner.icon_data || null, display_ranks: publicDisplayRanks(owner), badges: serializeUserBrief(owner).badges } : null,
        membership: membershipPayload(membershipState.membership),
        roles: membershipState.membership?.status === 'active' ? groupRoles.filter((role) => !isDefaultOwnerRole(role)).map(rolePayload) : undefined,
      }),
      join_request: pendingJoinRequest,
    });
  } catch (error) {
    errorResponse(res, error, 'detail error');
  }
});

router.patch({
  path: '/:groupId',
  summary: 'グループ基本情報の更新',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    return await withGroupWrite(req, async () => {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    await requireGroupPermission(getDb(req), group, req.user.id, 'profile');
    const fields = {};
    if (req.body?.name !== undefined) fields.name = String(req.body.name).trim();
    if (req.body?.description !== undefined) fields.description = String(req.body.description);
    // 画像の差し替え時だけ検証する。保存済みの値はそのまま引き継げる。
    if (req.body?.icon_data !== undefined) {
      if ((req.body.icon_data !== null && typeof req.body.icon_data !== 'string')
        || (normalizeDesignatedImageValue(req.body.icon_data) !== normalizeDesignatedImageValue(group.iconData ?? group.icon_data ?? null)
          && !isAcceptableDesignatedImageValue(req.body.icon_data, req.user.id))) {
        return res.status(400).json({ error: 'アイコンに指定できないファイルです。' });
      }
      fields.iconData = normalizeDesignatedImageValue(req.body.icon_data);
    }
    if (req.body?.header_image !== undefined) {
      if ((req.body.header_image !== null && typeof req.body.header_image !== 'string')
        || (normalizeDesignatedImageValue(req.body.header_image) !== normalizeDesignatedImageValue(group.headerImage ?? group.header_image ?? null)
          && !isAcceptableDesignatedImageValue(req.body.header_image, req.user.id))) {
        return res.status(400).json({ error: 'ヘッダー画像に指定できないファイルです。' });
      }
      fields.headerImage = normalizeDesignatedImageValue(req.body.header_image);
    }
    if (req.body?.visibility !== undefined) fields.visibility = normalizeVisibility(req.body.visibility);
    if ((fields.name !== undefined && (!fields.name || fields.name.length > config.limits.groupNameLength)) || (fields.description !== undefined && fields.description.length > config.limits.groupDescriptionLength) || fields.visibility === null) {
      return res.status(400).json({ error: '更新内容が正しくありません。' });
    }
    const updated = await getDb(req).updateGroup(group.id, fields);
    if (fields.visibility !== undefined && fields.visibility !== (group.visibility || 'open')) {
      revalidateGroupPostSubscriptions(req, group.id);
    }
    clearUserBriefCache();
    res.json({ group: groupPayload(updated) });
    });
  } catch (error) {
    errorResponse(res, error, 'update error');
  }
});

router.post({
  path: '/:groupId/transfer-owner',
  summary: 'グループオーナー権限の譲渡',
  auth: 'required',
}, requireAuth, requireInteractiveSession, async (req, res) => {
  const newOwnerId = normalizeUserId(await resolveUserIdValue(getDb(req), req.body?.user_id));
  if (newOwnerId == null) return res.status(400).json({ error: '新しいオーナーのユーザーIDが正しくありません。' });
  try {
    return await withGroupWrite(req, async () => {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    if (!isOwner(group, req.user.id)) return res.status(403).json({ error: 'オーナー権限を移譲できるのは現在のオーナーのみです。' });
    if (newOwnerId === Number(req.user.id)) return res.status(400).json({ error: '自分自身へオーナー権限を移譲することはできません。' });
    const db = getDb(req);
    const newOwnerMembership = await db.getGroupMembership(group.id, newOwnerId);
    if (!newOwnerMembership || newOwnerMembership.status !== 'active') return res.status(409).json({ error: '新しいオーナーは参加中のメンバーである必要があります。' });
    const roles = await db.getGroupRoles(group.id);
    const adminRole = getDefaultSystemRole(roles, 'admin');
    if (!adminRole) throw new Error('グループのシステムロールが見つかりません。');
    const changed = await db.transferGroupOwnership(group.id, newOwnerId);
    if (!changed) return res.status(404).json({ error: 'グループが見つかりません。' });
    await db.updateGroupMembership(group.id, newOwnerId, { roleId: adminRole.id });
    await db.updateGroupMembership(group.id, req.user.id, { roleId: adminRole.id });
    invalidateUserBriefCache(req.user.id);
    invalidateUserBriefCache(newOwnerId);
    res.json({ group: groupPayload(changed) });
    });
  } catch (error) {
    errorResponse(res, error, 'transfer owner error');
  }
});

router.delete({
  path: '/:groupId',
  summary: 'グループの削除',
  auth: 'required',
}, requireAuth, requireInteractiveSession, async (req, res) => {
  try {
    return await withGroupWrite(req, async () => {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    if (!isOwner(group, req.user.id)) return res.status(403).json({ error: 'グループを削除できるのはオーナーのみです。' });
    const realtime = req.app?.locals?.realtime;
    const subscribedGroupPostIds = realtime && typeof realtime.getSubscribedGroupPostIds === 'function'
      ? await realtime.getSubscribedGroupPostIds(group.id, getDb(req)).catch(() => [])
      : [];
    const stageIds = await req.app?.locals?.calls?.stageIdsForGroup(group.id).catch(() => []) || [];
    const deleted = await getDb(req).deleteGroup(group.id);
    if (deleted) {
      revalidateGroupPostSubscriptions(req, group.id, subscribedGroupPostIds);
      await req.app?.locals?.calls?.refreshStagesForGroup(group.id, stageIds);
    }
    clearUserBriefCache();
    res.json({ success: Boolean(deleted) });
    });
  } catch (error) {
    errorResponse(res, error, 'delete error');
  }
});

router.post({
  path: '/:groupId/join',
  summary: 'グループへの参加・参加申請',
  auth: 'required',
}, requireAuth, groupJoinLimiter, async (req, res) => {
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const db = getDb(req);
    // 状態確認から作成までをグループ単位で直列化し、判定は最新状態で読む。
    return await runGroupWriteSerialized(String(group.id), async () => {
    const freshGroup = await db.getGroupById(group.id);
    if (!freshGroup) return res.status(404).json({ error: 'グループが見つかりません。' });
    const existing = await db.getGroupMembership(group.id, req.user.id);
    if (existing?.status === 'banned' || await isIdentityBannedFromGroup(db, group.id, req.user.id)) return res.status(403).json({ error: 'このグループへの参加は禁止されています。' });
    if (existing?.status === 'active') return res.json({ membership: membershipPayload(existing), joined: true });
    if (await hasBlockRelationship(db, req.user.id, Number(group.ownerId ?? group.owner_id))) {
      return res.status(403).json({ error: 'ブロック関係のあるグループには参加できません。' });
    }
    // 非公開グループへの参加は招待の受諾でのみ成立する。
    if (!['open', 'invite', 'open_invite'].includes(freshGroup.visibility)) {
      return res.status(403).json({ error: 'このグループは招待された人のみ参加できます。' });
    }
    if (freshGroup.visibility === 'invite' || freshGroup.visibility === 'open_invite') {
      const requests = await db.getGroupJoinRequests({ groupId: group.id, userId: req.user.id, status: 'pending', limit: 1 });
      if (requests.length > 0) return res.status(409).json({ error: '参加申請はすでに送信されています。' });
      // 招待と同じく、保留中の申請の総量にも上限を置く。上限位置の1件だけを引く。
      const pendingCap = Number(config.limits?.groupMaxPendingJoinRequests) || 1000;
      const probe = await db.getGroupJoinRequests({
        groupId: group.id, status: 'pending', limit: 1, offset: pendingCap - 1,
      });
      if (probe.length > 0) return res.status(409).json({ error: '保留中の参加申請の上限に達しました。' });
      const request = await db.createGroupJoinRequest({ id: crypto.randomUUID(), groupId: group.id, userId: req.user.id, status: 'pending' });
      const recipientIds = (await listGroupInvitePermissionUserIds(db, group))
        .filter((userId) => userId !== Number(req.user.id));
      await Promise.all(recipientIds.map(async (userId) => {
        try {
          await createNotificationIfAllowed(db, {
            userId,
            type: 'group_join_request',
            fromUserId: req.user.id,
            target: { kind: 'route', value: `#group/${group.id}/manage/invites` },
            message: `「${group.name}」への参加申請が届いています。`,
          });
        } catch (error) {
          console.warn('[groups] join request notification delivery failed:', error.message);
        }
      }));
      return res.status(202).json({ join_request: request, pending: true });
    }
    await assertMembershipCapacity(req, freshGroup, req.user.id);
    const memberRole = await getDefaultMemberRoleOrThrow(db, group.id);
    const membership = await db.createGroupMembership({ groupId: group.id, userId: req.user.id, roleId: memberRole.id, status: 'active', joinedAt: new Date().toISOString() });
    await cancelPendingGroupJoinRequests(db, group.id, req.user.id);
    revalidateGroupPostSubscriptions(req, group.id);
    invalidateUserBriefCache(req.user.id);
    res.status(201).json({ membership: membershipPayload(membership), joined: true });
    });
  } catch (error) {
    errorResponse(res, error, 'join error');
  }
});

router.post({
  path: '/:groupId/leave',
  summary: 'グループからの脱退',
  auth: 'required',
}, requireAuth, groupLeaveLimiter, async (req, res) => {
  try {
    return await withGroupWrite(req, async () => {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    if (isOwner(group, req.user.id)) return res.status(409).json({ error: 'オーナーはオーナー権限を移譲してから退出してください。' });
    const membership = await getDb(req).getGroupMembership(group.id, req.user.id);
    if (!membership || membership.status !== 'active') return res.status(404).json({ error: '参加状態が見つかりません。' });
    const updated = await getDb(req).updateGroupMembership(group.id, req.user.id, { status: 'pending', roleId: null, joinedAt: null });
    await revalidateGroupPostSubscriptions(req, group.id, null, { awaitStream: true });
    invalidateSpaceGroupMembership(req);
    timelineCacheManager.invalidateViewerEntries(req.user.id);
    await req.app?.locals?.calls?.refreshStagesForGroup(group.id);
    await req.app?.locals?.calls?.removeGroupStageSpeakers(group.id, [req.user.id]);
    await removeGroupConnectParticipants(req, group.id, [req.user.id]);
    invalidateUserBriefCache(req.user.id);
    res.json({ success: true, membership: membershipPayload(updated) });
    });
  } catch (error) {
    errorResponse(res, error, 'leave error');
  }
});

router.post({
  path: '/:groupId/invites',
  summary: 'グループへの招待状作成',
  auth: 'required',
}, requireAuth, async (req, res) => {
  const inviteeId = normalizeUserId(await resolveUserIdValue(getDb(req), req.body?.user_id));
  if (inviteeId == null) return res.status(400).json({ error: '招待するユーザーIDが正しくありません。' });
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const db = getDb(req);
    if (inviteeId === Number(req.user.id)) return res.status(400).json({ error: '自分自身を招待することはできません。' });
    // 権限確認を存在確認より先に行い、非メンバーに招待先の有無を推測させない。
    // 直列化区間の中でも同じ確認を繰り返し、降格との競合で古い権限が使われないようにする。
    await requireGroupPermission(db, group, req.user.id, 'invite');
    if (!await db.getUserById(inviteeId)) return res.status(404).json({ error: 'ユーザーが見つかりません。' });
    if (await hasBlockRelationship(db, req.user.id, inviteeId)) {
      return res.status(403).json({ error: 'ブロック関係のあるユーザーは招待できません。' });
    }
    const inviteOutcome = await runGroupWriteSerialized(String(group.id), async () => {
      // 権限判定は直列化区間の中で行い、降格と招待の競合で古い権限が使われないようにする。
      await requireGroupPermission(db, group, req.user.id, 'invite');
      const membership = await db.getGroupMembership(group.id, inviteeId);
      if (membership?.status === 'banned' || await isIdentityBannedFromGroup(db, group.id, inviteeId)) return { status: 403, error: 'このユーザーはグループへの参加を禁止されています。' };
      if (membership?.status === 'active') return { status: 409, error: 'このユーザーはすでに参加しています。' };
      const existing = await db.getGroupInvites({ groupId: group.id, inviteeId, status: 'pending', limit: 1 });
      if (existing.length > 0) return { status: 409, error: '保留中の招待がすでにあります。' };
      const pendingCap = Number(config.limits?.groupMaxPendingInvites) || 1000;
      const probe = await db.getGroupInvites({
        groupId: group.id, status: 'pending', limit: 1, offset: pendingCap - 1,
      });
      if (probe.length > 0) return { status: 409, error: '保留中の招待の上限に達しました。' };
      const created = await db.createGroupInvite({ id: crypto.randomUUID(), groupId: group.id, inviterId: req.user.id, inviteeId, status: 'pending' });
      return { invite: created };
    });
    if (!inviteOutcome.invite) return res.status(inviteOutcome.status).json({ error: inviteOutcome.error });
    const invite = inviteOutcome.invite;
    try {
      await createNotificationIfAllowed(db, {
        userId: inviteeId,
        type: 'group_invite',
        fromUserId: req.user.id,
        target: { kind: 'route', value: '#groups' },
        message: `「${group.name}」へのグループ招待が届いています。`,
      });
    } catch (error) {
      console.warn('[groups] invite notification delivery failed:', error.message);
    }
    res.status(201).json({ invite });
  } catch (error) {
    errorResponse(res, error, 'invite create error');
  }
});

router.get({
  path: '/:groupId/join-requests',
  summary: 'グループ参加申請一覧の取得',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    await requireGroupPermission(getDb(req), group, req.user.id, 'invite');
    const requests = await getDb(req).getGroupJoinRequests({
      groupId: group.id,
      status: String(req.query.status || 'pending'),
      limit: normalizeLimit(req.query.limit, 100, 100),
      offset: normalizeOffset(req.query.offset),
    });
    res.json({ join_requests: requests });
  } catch (error) {
    errorResponse(res, error, 'join request list error');
  }
});

router.post({
  path: '/:groupId/join-requests/:requestId/respond',
  summary: 'グループ参加申請への応答',
  auth: 'required',
}, requireAuth, async (req, res) => {
  const decision = String(req.body?.decision || '').toLowerCase();
  if (!['approve', 'decline'].includes(decision)) return res.status(400).json({ error: '参加申請への応答が正しくありません。' });
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const db = getDb(req);
    // 応答の確定とメンバーシップ作成をグループ単位で直列化し、申請は中で読み直す。
    // 権限判定も同じ区間の中で行い、降格と応答の競合で古い権限が使われないようにする。
    return await runGroupWriteSerialized(String(group.id), async () => {
    await requireGroupPermission(db, group, req.user.id, 'invite');
    const request = await db.getGroupJoinRequest(req.params.requestId);
    if (!request || String(request.groupId ?? request.group_id) !== group.id || request.status !== 'pending') return res.status(404).json({ error: '保留中の参加申請が見つかりません。' });
    if (decision === 'approve') {
      const applicantId = Number(request.userId ?? request.user_id);
      const existingMembership = await db.getGroupMembership(group.id, applicantId);
      if (existingMembership?.status === 'banned' || await isIdentityBannedFromGroup(db, group.id, applicantId)) {
        return res.status(403).json({ error: 'このユーザーはグループへの参加を禁止されています。' });
      }
      if (await hasBlockRelationship(db, applicantId, Number(group.ownerId ?? group.owner_id))) {
        return res.status(403).json({ error: 'ブロック関係のあるユーザーは参加できません。' });
      }
      if (existingMembership?.status !== 'active') {
        const freshGroup = await db.getGroupById(group.id);
        await assertMembershipCapacity(req, freshGroup || group, applicantId);
        const memberRole = await getDefaultMemberRoleOrThrow(db, group.id);
        await db.createGroupMembership({ groupId: group.id, userId: applicantId, roleId: memberRole.id, status: 'active', joinedAt: new Date().toISOString() });
        revalidateGroupPostSubscriptions(req, group.id);
      }
      invalidateUserBriefCache(applicantId);
    }
    const updated = await db.updateGroupJoinRequest(request.id, { status: decision === 'approve' ? 'approved' : 'declined', reviewedBy: req.user.id });
    res.json({ join_request: updated });
    });
  } catch (error) {
    errorResponse(res, error, 'join request response error');
  }
});

router.get({
  path: '/:groupId/roles',
  summary: 'グループロール一覧の取得',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    await requireActiveMembership(getDb(req), group, req.user.id);
    res.json({ roles: (await getDb(req).getGroupRoles(group.id)).filter((role) => !isDefaultOwnerRole(role)).map(rolePayload) });
  } catch (error) {
    errorResponse(res, error, 'role list error');
  }
});

router.post({
  path: '/:groupId/roles',
  summary: 'グループロールの新規作成',
  auth: 'required',
}, requireAuth, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const permissions = normalizePermissionList(req.body?.permissions);
  if (!name || name.length > config.limits.groupRoleNameLength || !permissions) return res.status(400).json({ error: 'ロール名または権限が正しくありません。' });
  if (name.toLowerCase() === 'owner') return res.status(400).json({ error: 'そのロール名は使用できません。' });
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const roleLimit = Number(config.limits.groupMaxRolesPerGroup) || 100;
    const roleOutcome = await runGroupWriteSerialized(String(group.id), async () => {
      // 権限判定は直列化区間の中で行い、降格と作成の競合で古い権限が使われないようにする。
      const state = await requireActiveMembership(getDb(req), group, req.user.id);
      if (!isAdmin(group, state.membership, state.role)) {
        const error = new Error('ロールを管理する権限がありません。');
        error.statusCode = 403;
        throw error;
      }
      // 管理者を増やすのはオーナーのみ。非オーナーの admin 付きロール作成を塞ぐ。
      if (!isOwner(group, req.user.id) && permissions.includes('admin')) {
        const error = new Error('管理者ロールを作成できるのはオーナーのみです。');
        error.statusCode = 403;
        throw error;
      }
      const roles = await getDb(req).getGroupRoles(group.id);
      if (roles.length >= roleLimit) return { limited: true };
      if (roles.some((role) => role.name.toLowerCase() === name.toLowerCase())) return { conflict: true };
      const requestedSortOrder = Number(req.body?.sort_order);
      const created = await getDb(req).createGroupRole({ id: crypto.randomUUID(), groupId: group.id, name, permissions, isSystem: false, sortOrder: Number.isFinite(requestedSortOrder) && requestedSortOrder !== 0 ? requestedSortOrder : roles.length + 10 });
      return { role: created };
    });
    if (roleOutcome.limited) return res.status(409).json({ error: `ロールは最大${roleLimit}件まで作成できます。` });
    if (roleOutcome.conflict) return res.status(409).json({ error: '同名のロールがすでにあります。' });
    const role = roleOutcome.role;
    res.status(201).json({ role: rolePayload(role) });
  } catch (error) {
    errorResponse(res, error, 'role create error');
  }
});

router.patch({
  path: '/:groupId/roles/:roleId',
  summary: 'グループロールの更新',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const db = getDb(req);
    const role = await db.getGroupRoleById(group.id, req.params.roleId);
    if (!role) return res.status(404).json({ error: 'ロールが見つかりません。' });
    if (isDefaultOwnerRole(role)) return res.status(403).json({ error: 'オーナーロールは変更できません。' });
    if (req.body?.sort_order !== undefined && Boolean(role.isSystem ?? role.is_system)) {
      return res.status(403).json({ error: '既定ロールの並び順は変更できません。' });
    }
    const fields = {};
    if (req.body?.name !== undefined) fields.name = String(req.body.name).trim();
    if (fields.name !== undefined && fields.name.toLowerCase() === 'owner') return res.status(400).json({ error: 'そのロール名は使用できません。' });
    if (req.body?.permissions !== undefined) fields.permissions = normalizePermissionList(req.body.permissions);
    if (req.body?.sort_order !== undefined) {
      const requestedSortOrder = Number(req.body.sort_order);
      fields.sortOrder = Number.isFinite(requestedSortOrder) ? requestedSortOrder : 0;
    }
    if (!fields.name && fields.name !== undefined || fields.permissions === null
      || (fields.name !== undefined && fields.name.length > config.limits.groupRoleNameLength)) return res.status(400).json({ error: 'ロール更新内容が正しくありません。' });
    // 同名チェックと更新を作成と同じ直列化の中で行い、同時改名で重複名ができないようにする。
    const updateOutcome = await runGroupWriteSerialized(String(group.id), async () => {
      // 権限判定は直列化区間の中で行い、降格と更新の競合で古い権限が使われないようにする。
      const state = await requireActiveMembership(db, group, req.user.id);
      if (!isAdmin(group, state.membership, state.role)) {
        const error = new Error('ロールを管理する権限がありません。');
        error.statusCode = 403;
        throw error;
      }
      const current = await db.getGroupRoleById(group.id, role.id);
      if (!current) return { missing: true };
      // ロールの権限を外して他管理者を降格する経路も塞ぐ。
      if (!isOwner(group, req.user.id) && fields.permissions !== undefined
        && Array.isArray(current.permissions) && current.permissions.includes('admin')
        && !fields.permissions.includes('admin')) return { forbidden: 'remove' };
      // 逆に admin を付け足して管理者を増やす経路も塞ぐ。
      if (!isOwner(group, req.user.id) && fields.permissions !== undefined
        && Array.isArray(current.permissions) && !current.permissions.includes('admin')
        && fields.permissions.includes('admin')) return { forbidden: 'add' };
      if (fields.name !== undefined) {
        const roles = await db.getGroupRoles(group.id);
        if (roles.some((other) => other.id !== role.id && other.name.toLowerCase() === fields.name.toLowerCase())) return { conflict: true };
      }
      const updated = await db.updateGroupRole(role.id, fields);
      return updated ? { updated } : { missing: true };
    });
    if (updateOutcome.missing) return res.status(404).json({ error: 'ロールが見つかりません。' });
    if (updateOutcome.forbidden === 'remove') return res.status(403).json({ error: '管理者権限を外せるのはオーナーのみです。' });
    if (updateOutcome.forbidden === 'add') return res.status(403).json({ error: '管理者権限を付けられるのはオーナーのみです。' });
    if (updateOutcome.forbidden) return res.status(403).json({ error: '管理者権限を変更できるのはオーナーのみです。' });
    if (updateOutcome.conflict) return res.status(409).json({ error: '同名のロールがすでにあります。' });
    res.json({ role: rolePayload(updateOutcome.updated) });
  } catch (error) {
    errorResponse(res, error, 'role update error');
  }
});

router.delete({
  path: '/:groupId/roles/:roleId',
  summary: 'グループロールの削除',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    return await withGroupWrite(req, async () => {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const db = getDb(req);
    const state = await requireActiveMembership(db, group, req.user.id);
    if (!isAdmin(group, state.membership, state.role)) return res.status(403).json({ error: 'ロールを管理する権限がありません。' });
    const role = await db.getGroupRoleById(group.id, req.params.roleId);
    if (!role) return res.status(404).json({ error: 'ロールが見つかりません。' });
    if (role.isSystem ?? role.is_system) return res.status(403).json({ error: 'システムロールは削除できません。' });
    // ロールを消して他管理者を降格する経路も塞ぐ。
    if (!isOwner(group, req.user.id)
      && Array.isArray(role.permissions) && role.permissions.includes('admin')) {
      return res.status(403).json({ error: '管理者ロールを削除できるのはオーナーのみです。' });
    }
    await db.deleteGroupRole(role.id);
    res.json({ success: true });
    });
  } catch (error) {
    errorResponse(res, error, 'role delete error');
  }
});

router.get({
  path: '/:groupId/members',
  summary: 'グループメンバー一覧の取得',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    const db = getDb(req);
    const membership = group.visibility === 'private'
      ? await db.getGroupMembership(group.id, req.user.id)
      : undefined;
    if (!await assertPrivateGroupVisible(req, group, membership)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const requestedStatus = String(req.query.status || 'active');
    if (!['active', 'pending', 'invited', 'banned'].includes(requestedStatus)) {
      return res.status(400).json({ error: 'メンバー状態が正しくありません。' });
    }
    if (requestedStatus === 'active') {
      await requireActiveMembership(db, group, req.user.id, membership);
    } else {
      await requireGroupPermission(db, group, req.user.id, 'ban', membership);
    }
    const { memberships, has_more, next_offset } = await db.getGroupMembershipPage(group.id,
      normalizeGroupMemberPageOptions({
        status: requestedStatus, q: req.query.q, limit: req.query.limit, offset: req.query.offset,
      }, 200));
    const users = memberships.length > 0
      ? await db.getUsersByIds(memberships.map((membership) => membership.userId ?? membership.user_id)) : [];
    if (users.length > 0) await attachGroupBadgesToUsers(db, users);
    const usersById = new Map(users.map((user) => [Number(user.id), serializeUserBrief(user, getPublicUrl(req))]));
    res.json({ members: memberships.map((membership) => ({ membership: membershipPayload(membership), user: usersById.get(Number(membership.userId ?? membership.user_id)) || null })), has_more, next_offset });
  } catch (error) {
    errorResponse(res, error, 'member list error');
  }
});

router.patch({
  path: '/:groupId/members/:userId',
  summary: 'グループメンバーのロール更新',
  auth: 'required',
}, requireAuth, async (req, res) => {
  const memberId = normalizeUserId(await resolveUserIdValue(getDb(req), req.params.userId));
  if (memberId == null) return res.status(400).json({ error: 'ユーザーIDが正しくありません。' });
  try {
    return await withGroupWrite(req, async () => {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const db = getDb(req);
    const state = await requireActiveMembership(db, group, req.user.id);
    if (!isAdmin(group, state.membership, state.role)) return res.status(403).json({ error: 'メンバーを管理する権限がありません。' });
    if (isOwner(group, memberId)) return res.status(403).json({ error: 'オーナーのロールは変更できません。' });
    const member = await db.getGroupMembership(group.id, memberId);
    if (!member || member.status !== 'active') return res.status(404).json({ error: '参加中のメンバーが見つかりません。' });
    const roleId = String(req.body?.role_id || '').trim();
    const role = roleId ? await db.getGroupRoleById(group.id, roleId) : null;
    if (!role) return res.status(400).json({ error: 'ロールが正しくありません。' });
    if (isDefaultOwnerRole(role)) return res.status(403).json({ error: 'オーナーロールは割り当てできません。' });
    // 管理者を増やすのはオーナーのみ。admin 付きロールへの割当を塞ぐ。
    if (!isOwner(group, req.user.id)
      && Array.isArray(role.permissions) && role.permissions.includes('admin')) {
      return res.status(403).json({ error: '管理者ロールを割り当てできるのはオーナーのみです。' });
    }
    // 管理者を禁止できるのはオーナーのみのため、降格してから禁止する経路も塞ぐ。
    if (!isOwner(group, req.user.id) && memberId !== Number(req.user.id)
      && !(Array.isArray(role.permissions) && role.permissions.includes('admin'))) {
      const currentRoleId = member.roleId ?? member.role_id ?? null;
      const currentRole = currentRoleId != null ? await db.getGroupRoleById(group.id, currentRoleId) : null;
      if (isAdmin(group, member, currentRole)) {
        return res.status(403).json({ error: '管理者を降格できるのはオーナーのみです。' });
      }
    }
    const updated = await db.updateGroupMembership(group.id, memberId, { roleId: role.id });
    if (!updated) return res.status(404).json({ error: 'メンバーが見つかりません。' });
    invalidateUserBriefCache(memberId);
    res.json({ membership: membershipPayload(updated) });
    });
  } catch (error) {
    errorResponse(res, error, 'member update error');
  }
});

router.post({
  path: '/:groupId/members/:userId/ban',
  summary: 'グループメンバーの追放・禁止',
  auth: 'required',
}, requireAuth, groupBanLimiter, async (req, res) => {
  const memberId = normalizeUserId(await resolveUserIdValue(getDb(req), req.params.userId));
  if (memberId == null) return res.status(400).json({ error: 'ユーザーIDが正しくありません。' });
  try {
    return await withGroupWrite(req, async () => {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const db = getDb(req);
    await requireGroupPermission(db, group, req.user.id, 'ban');
    if (isOwner(group, memberId)) return res.status(403).json({ error: 'オーナーを追放することはできません。' });
    if (!await db.getUserById(memberId)) return res.status(404).json({ error: 'ユーザーが見つかりません。' });
    const current = await db.getGroupMembership(group.id, memberId);
    // 禁止は人格単位で効くため、親・共同運用者とそのインポスターにも同じ禁止を付ける。
    const identityIds = await identityIdsForUser(db, memberId).catch(() => new Set([memberId]));
    if (typeof db.getImpostersRelatedToUserIds === 'function') {
      const related = await db.getImpostersRelatedToUserIds([...identityIds]).catch(() => []);
      for (const imposter of related || []) {
        for (const identityId of identityIdsOf(imposter)) identityIds.add(identityId);
      }
    }
    const ownerId = Number(group.ownerId ?? group.owner_id);
    // 管理者保護は名指しの対象だけでなく、展開した全人格に適用する。
    if (!isOwner(group, req.user.id)) {
      for (const identityId of identityIds) {
        if (identityId === ownerId) continue;
        const membership = await db.getGroupMembership(group.id, identityId);
        if (membership?.status !== 'active') continue;
        const targetRoleId = membership.roleId ?? membership.role_id ?? null;
        const targetRole = targetRoleId != null ? await db.getGroupRoleById(group.id, targetRoleId) : null;
        if (isAdmin(group, membership, targetRole)) {
          return res.status(403).json({ error: '管理者を禁止できるのはオーナーのみです。' });
        }
      }
    }
    const updated = current
      ? await db.updateGroupMembership(group.id, memberId, { status: 'banned', roleId: null, joinedAt: null })
      : await db.createGroupMembership({ groupId: group.id, userId: memberId, roleId: null, status: 'banned', joinedAt: null });
    for (const identityId of identityIds) {
      if (identityId === memberId || identityId === ownerId) continue;
      const membership = await db.getGroupMembership(group.id, identityId);
      if (membership?.status === 'banned') continue;
      if (membership) {
        await db.updateGroupMembership(group.id, identityId, { status: 'banned', roleId: null, joinedAt: null });
      } else {
        await db.createGroupMembership({ groupId: group.id, userId: identityId, roleId: null, status: 'banned', joinedAt: null });
      }
      await cancelPendingGroupJoinRequests(db, group.id, identityId);
      await cancelPendingGroupInvites(db, group.id, identityId);
      invalidateUserBriefCache(identityId);
    }
    await cancelPendingGroupJoinRequests(db, group.id, memberId);
    await cancelPendingGroupInvites(db, group.id, memberId);
    await revalidateGroupPostSubscriptions(req, group.id, null, { awaitStream: true });
    invalidateSpaceGroupMembership(req);
    timelineCacheManager.invalidateViewerEntries(memberId);
    for (const identityId of identityIds) {
      if (identityId !== memberId) timelineCacheManager.invalidateViewerEntries(identityId);
    }
    await req.app?.locals?.calls?.refreshStagesForGroup(group.id);
    await req.app?.locals?.calls?.removeGroupStageSpeakers(group.id, [...identityIds]);
    await removeGroupConnectParticipants(req, group.id, [...identityIds]);
    invalidateUserBriefCache(memberId);
    res.json({ membership: membershipPayload(updated) });
    });
  } catch (error) {
    errorResponse(res, error, 'member ban error');
  }
});

router.post({
  path: '/:groupId/members/:userId/unban',
  summary: 'グループメンバーの追放・禁止解除',
  auth: 'required',
}, requireAuth, async (req, res) => {
  const memberId = normalizeUserId(await resolveUserIdValue(getDb(req), req.params.userId));
  if (memberId == null) return res.status(400).json({ error: 'ユーザーIDが正しくありません。' });
  try {
    return await withGroupWrite(req, async () => {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    if (!await assertPrivateGroupVisible(req, group)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const db = getDb(req);
    await requireGroupPermission(db, group, req.user.id, 'ban');
    const membership = await db.getGroupMembership(group.id, memberId);
    if (!membership || membership.status !== 'banned') return res.status(404).json({ error: '禁止状態のメンバーが見つかりません。' });
    const updated = await db.updateGroupMembership(group.id, memberId, { status: 'pending', roleId: null, joinedAt: null });
    // 禁止は人格単位で付くため、解除も展開した全人格へ戻す。
    const identityIds = await identityIdsForUser(db, memberId).catch(() => new Set([memberId]));
    if (typeof db.getImpostersRelatedToUserIds === 'function') {
      const related = await db.getImpostersRelatedToUserIds([...identityIds]).catch(() => []);
      for (const imposter of related || []) {
        for (const identityId of identityIdsOf(imposter)) identityIds.add(identityId);
      }
    }
    const ownerId = Number(group.ownerId ?? group.owner_id);
    for (const identityId of identityIds) {
      if (identityId === memberId || identityId === ownerId) continue;
      const relatedMembership = await db.getGroupMembership(group.id, identityId);
      if (relatedMembership?.status !== 'banned') continue;
      await db.updateGroupMembership(group.id, identityId, { status: 'pending', roleId: null, joinedAt: null });
      invalidateUserBriefCache(identityId);
    }
    await revalidateGroupPostSubscriptions(req, group.id, null, { awaitStream: true });
    invalidateUserBriefCache(memberId);
    res.json({ membership: membershipPayload(updated) });
    });
  } catch (error) {
    errorResponse(res, error, 'member unban error');
  }
});

router.get({
  path: '/:groupId/posts',
  summary: 'グループ内タイムライン投稿一覧の取得',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const group = await getGroupOr404(req, res);
    if (!group) return;
    const db = getDb(req);
    const membership = (await db.getGroupMembership(group.id, req.user.id)) ?? null;
    if (!await assertPrivateGroupVisible(req, group, membership)) return res.status(404).json({ error: 'グループが見つかりません。' });
    const membershipState = await requireActiveMembership(db, group, req.user.id, membership);
    const limit = normalizeLimit(req.query.limit, 30, 100);
    const beforeId = normalizePostId(req.query.before_id);
    const rawCursor = typeof req.query.cursor === 'string' ? req.query.cursor.trim() : null;
    const offset = (beforeId == null && !rawCursor) ? normalizeOffset(req.query.offset) : 0;
    const authorId = req.query.author_id === undefined ? null : normalizeUserId(req.query.author_id);
    if (req.query.author_id !== undefined && authorId == null) return res.status(400).json({ error: '投稿者IDが正しくありません。' });
    const subType = req.query.sub_type === 'replies_only' ? 'replies_only' : 'posts_only';
    const order = ['latest', 'oldest', 'recommended'].includes(req.query.order) ? req.query.order : 'latest';
    const mode = String(req.query.mode || 'all');
    const prefetchedGroupMembershipStates = new Map();
    if ((membership?.roleId ?? membership?.role_id ?? null) == null || membershipState.role != null) {
      prefetchedGroupMembershipStates.set(group.id, membershipState);
    }
    const serializeOptions = {
      viewerKey: viewerKeyForRequest(req, req.user.id),
      prefetchedGroups: new Map([[group.id, group]]),
      prefetchedGroupMembershipStates,
    };
    let page;
    if (mode === 'recommended') {
      page = await getRecommendedGroupPostPage(db, group.id, {
        limit, offset, beforeId, authorId, subType, rawCursor, viewerId: req.user.id, order,
      });
      const posts = await serializePostsByIds(db, page.ids || [], req.user.id, getPublicUrl(req), req.user.visibilityUser || null, null, serializeOptions);
      return res.json({ posts, has_next: Boolean(page.has_more), next_cursor: page.next_cursor || null });
    }
    const fetchPage = mode === 'announcements'
      ? (windowParams) => db.getGroupAnnouncementPostIds(group.id, { ...windowParams, viewerId: req.user.id })
      : (windowParams) => db.getGroupPostIds(group.id, { ...windowParams, authorId, subType, order, viewerId: req.user.id });
    page = await getVisibleGroupPostPage(db, fetchPage, {
      limit, offset, beforeId, rawCursor,
      viewerId: req.user.id, publicUrl: getPublicUrl(req), visibilityUser: req.user.visibilityUser || null,
      order: mode === 'announcements' ? 'latest' : order,
      serializeOptions,
    });
    res.json({ posts: page.posts, has_next: Boolean(page.has_more), next_cursor: page.next_cursor || null });
  } catch (error) {
    errorResponse(res, error, 'post list error');
  }
});

module.exports = router;
