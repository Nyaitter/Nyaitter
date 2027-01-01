'use strict';

const { canViewPost } = require('./postVisibility');
const { findBlockedTargetIds } = require('./blockRelationship');
const { findMutedTargetIds } = require('./muteRelationship');
const { hasDmKeyAccess } = require('./dmKeyProof');
const { hasAppScope } = require('./appScope');
const { resolveGroupMembership, hasPermission } = require('../services/GroupService');
const { resolveAttachmentOwnerIds } = require('./attachmentOwnership');

// 公開ファイル取得のたびにストレージプールを引き直さないよう、短命のキャッシュを使う。
// 書き込み側（uploads など）は常に最新を引くため、ここに置くのは閲覧判定だけ。
const poolOwnerCache = new WeakMap();
const POOL_OWNER_CACHE_TTL_MS = 30 * 1000;
const POOL_OWNER_CACHE_MAX_ENTRIES = 1024;

async function poolOwnerIdsFor(db, userId, user) {
  let perDb = poolOwnerCache.get(db);
  if (!perDb) {
    perDb = new Map();
    poolOwnerCache.set(db, perDb);
  }
  const cached = perDb.get(userId);
  if (cached && cached.expiresAt > Date.now()) return cached.ids;
  const ids = await resolveAttachmentOwnerIds(db, userId, { user });
  if (perDb.size >= POOL_OWNER_CACHE_MAX_ENTRIES) perDb.clear();
  perDb.set(userId, { ids, expiresAt: Date.now() + POOL_OWNER_CACHE_TTL_MS });
  return ids;
}

const denied = Object.freeze({ allowed: false, isPublic: false });
const privateAccess = Object.freeze({ allowed: true, isPublic: false });
const publicAccess = Object.freeze({ allowed: true, isPublic: true });

function includesUser(ids, userId) {
  return Array.isArray(ids) && ids.some((id) => id != null && Number(id) === userId);
}

async function groupAssetAccess(db, group, ownerId, viewer) {
  if (group.deletedAt || group.deleted_at) return denied;
  if (Number(group.ownerId) !== ownerId) {
    const source = await resolveGroupMembership(db, group, ownerId);
    if (!hasPermission(group, source.membership, source.role, 'profile')) return denied;
  }
  if (['open', 'invite', 'open_invite'].includes(group.visibility)) return publicAccess;
  if (!viewer || !hasAppScope(viewer, ['groups:read', 'read:groups'])) return denied;
  if (Number(group.ownerId) === Number(viewer.id)) return privateAccess;
  const membership = await db.getGroupMembership(group.id, viewer.id);
  if (membership?.status === 'active') return privateAccess;
  if (membership?.status === 'banned') return denied;
  const invites = await db.getGroupInvites({ groupId: group.id, inviteeId: viewer.id, status: 'pending', limit: 1 });
  return invites.length ? privateAccess : denied;
}

async function authorizeAttachmentAccess(db, fileId, principal) {
  const viewer = principal && !principal.frozen && !principal.accountOperation ? principal : null;
  const viewerId = viewer ? Number(viewer.id) : null;
  const ownerId = Number(/^attachments\/(\d+)\/[^/]+$/.exec(fileId)?.[1]);
  const owner = viewerId != null && viewerId === ownerId && hasAppScope(viewer, ['storage:access']);

  try {
    const postRefs = await db.findAttachmentReferences(fileId, { includeDms: false, includeGroups: true });
    if (!postRefs || !Array.isArray(postRefs.posts) || !Array.isArray(postRefs.groups)) return denied;
    for (const post of postRefs.posts) {
      if (await canViewPost(db, post, null)) return publicAccess;
    }
    if (viewer && hasAppScope(viewer, ['posts:read', 'read:posts'])) {
      for (const post of postRefs.posts) {
        if (await canViewPost(db, post, viewerId, null, null, viewer.visibilityUser)) return privateAccess;
      }
    }
    // アイコン・ヘッダーは添付と保存先を共有するが、表示範囲は指定元に従う。
    // インポスターは親アカウントのフォルダの画像をプロフィール画像に使えるため、
    // 同じストレージプールのプロフィールも確認する。
    const profile = Number.isSafeInteger(ownerId) ? await db.getUserById(ownerId, { fresh: true }) : null;
    if (profile && (profile.icon_data === fileId || profile.header_image === fileId)) return publicAccess;
    if (Number.isSafeInteger(ownerId)) {
      const poolIds = await poolOwnerIdsFor(db, ownerId, profile);
      // 所有者以外が複数いる場合だけ一括照会する。
      if (poolIds.length > 2 && typeof db.hasProfileImageReference === 'function') {
        const memberIds = poolIds.filter((id) => id !== ownerId);
        if (await db.hasProfileImageReference(fileId, memberIds)) return publicAccess;
      } else {
        for (const poolId of poolIds) {
          if (poolId === ownerId) continue;
          const member = await db.getUserById(poolId, { fresh: true });
          if (member && (member.icon_data === fileId || member.header_image === fileId)) return publicAccess;
        }
      }
    }
    const custody = typeof db.findDesignatedImageCustody === 'function'
      ? await db.findDesignatedImageCustody(fileId)
      : { groups: [], groupDms: [] };
    let groupAllowed = false;
    for (const group of custody.groups) {
      const access = await groupAssetAccess(db, group, Number(group.ownerId), viewer);
      if (access.isPublic) return access;
      groupAllowed ||= access.allowed;
    }
    for (const group of postRefs.groups) {
      const access = await groupAssetAccess(db, group, ownerId, viewer);
      if (access.isPublic) return access;
      groupAllowed ||= access.allowed;
    }
    if (groupAllowed) return privateAccess;
    if (!viewer) return denied;
    const canReadDm = hasAppScope(viewer, ['dm:read', 'read:dm']);
    if (!canReadDm && !owner) return denied;
    const dmRefs = await db.findAttachmentReferences(fileId, { includePosts: false });
    if (!dmRefs || !Array.isArray(dmRefs.groupDms)) return denied;
    if (owner && !postRefs.posts.length && !postRefs.groups.length && !custody.groups.length && !dmRefs.groupDms.length && !custody.groupDms.length) return privateAccess;
    if (!canReadDm) return denied;

    const authorIds = new Set();
    for (const dm of [...custody.groupDms, ...dmRefs.groupDms]) {
      const accepted = dm.accepted ?? dm.unread?._accepted ?? dm.member;
      if (!includesUser(dm.member, viewerId) || !includesUser(accepted, viewerId)) continue;
      for (const author of dm.authorIds || []) {
        const id = Number(author);
        if (author != null && Number.isSafeInteger(id) && id >= 0) authorIds.add(id);
      }
    }
    if (!authorIds.size || !await hasDmKeyAccess(db, viewer)) return denied;
    const ids = [...authorIds];
    const [blocked, muted] = await Promise.all([
      findBlockedTargetIds(db, viewerId, ids),
      findMutedTargetIds(db, viewerId, ids),
    ]);
    return ids.some((id) => !blocked.has(id) && !muted.has(id)) ? privateAccess : denied;
  } catch (error) {
    console.warn('[uploads] attachment authorization failed:', error?.code || error?.name);
    return denied;
  }
}

module.exports = { authorizeAttachmentAccess };
