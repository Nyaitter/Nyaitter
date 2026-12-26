'use strict';

const crypto = require('crypto');
const config = require('../config');
const { identityIdsForUser } = require('../utils/blockRelationship');

const SPACE_VISIBILITIES = new Set(['public', 'private', 'group']);
const SPACE_CHANNEL_KINDS = new Set(['text', 'voice']);
const SPACE_MEMBER_ROLES = new Set(['owner', 'member']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DEFAULT_CHANNEL_NAMES = Object.freeze([
  { name: '全体チャット', kind: 'text' },
  { name: 'ボイスチャンネル', kind: 'voice' },
]);

function newSpaceId() {
  return crypto.randomUUID();
}

function normalizeSpaceId(value) {
  const id = String(value || '').trim();
  return UUID_PATTERN.test(id) ? id.toLowerCase() : null;
}

function normalizeSpaceVisibility(value, fallback = 'public') {
  const visibility = String(value || '').trim().toLowerCase();
  if (!visibility) return fallback;
  return SPACE_VISIBILITIES.has(visibility) ? visibility : null;
}

function normalizeChannelKind(value, fallback = 'text') {
  const kind = String(value || '').trim().toLowerCase();
  if (!kind) return fallback;
  return SPACE_CHANNEL_KINDS.has(kind) ? kind : null;
}

function normalizeUserId(value) {
  const userId = Number(value);
  return Number.isInteger(userId) && userId >= 0 ? userId : null;
}

function normalizeLimit(value, fallback = 30, maximum = 100) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(1, Math.min(Math.floor(parsed), maximum));
}

function normalizeOffset(value) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? Math.floor(parsed) : 0;
}

function normalizeMessageContent(value) {
  return String(value ?? '').trim();
}

function normalizeChannelName(value) {
  return String(value ?? '').trim();
}

function isSpaceOwner(space, userId) {
  const ownerId = Number(space?.ownerId ?? space?.owner_id);
  const targetId = normalizeUserId(userId);
  return ownerId !== null && ownerId === targetId;
}

function hasSpaceAccess(space, membership) {
  if (!space) return false;
  if (String(space.visibility || 'public') === 'public') return true;
  return Boolean(membership);
}

async function isActiveGroupMember(db, groupId, userId) {
  const id = String(groupId || '').trim();
  if (!id) return false;
  const membership = await db.getGroupMembership(id, userId);
  if (membership?.status !== 'active') return false;
  const identityIds = await identityIdsForUser(db, userId).catch(() => new Set());
  const otherIds = [...identityIds].filter((identityId) => identityId !== Number(userId));
  if (otherIds.length === 0) return true;
  const memberships = await Promise.all(otherIds.map((identityId) => db.getGroupMembership(id, identityId)));
  return !memberships.some((entry) => entry?.status === 'banned');
}

// isActiveGroupMember と違い、非メンバーには false を返す。
// グループ禁止だけを調べるもので、招待対象の判定に使う。
async function isBannedGroupMember(db, groupId, userId) {
  const id = String(groupId || '').trim();
  if (!id) return false;
  const membership = await db.getGroupMembership(id, userId);
  if (membership?.status === 'banned') return true;
  const identityIds = await identityIdsForUser(db, userId).catch(() => new Set());
  const otherIds = [...identityIds].filter((identityId) => identityId !== Number(userId));
  if (otherIds.length === 0) return false;
  const memberships = await Promise.all(otherIds.map((identityId) => db.getGroupMembership(id, identityId)));
  return memberships.some((entry) => entry?.status === 'banned');
}

async function canAccessSpace(db, space, userId, membership) {
  if (!space) return false;
  // グループ公開のスペースは、参加行が残っていても現行のグループ資格を要求する。
  // 禁止・脱退した招待メンバーが詳細を見続けられないようにする。
  // ただしスペースのオーナーは、グループを抜けた後も自分のスペースを開ける。
  if (String(space.visibility || 'public') === 'group') {
    return isSpaceOwner(space, userId)
      || isActiveGroupMember(db, space.groupId ?? space.group_id, userId);
  }
  if (hasSpaceAccess(space, membership)) return true;
  return false;
}

async function requireSpaceAccess(db, space, userId) {
  if (!space) {
    const error = new Error('スペースが見つかりません。');
    error.statusCode = 404;
    throw error;
  }
  const membership = await db.getSpaceMember(space.id, userId);
  if (!await canAccessSpace(db, space, userId, membership)) {
    const error = new Error('このスペースにアクセスする権限がありません。');
    error.statusCode = 403;
    throw error;
  }
  return membership;
}

async function requireSpaceOwner(db, space, userId) {
  if (!space) {
    const error = new Error('スペースが見つかりません。');
    error.statusCode = 404;
    throw error;
  }
  if (!isSpaceOwner(space, userId)) {
    const error = new Error('スペースのオーナーではありません。');
    error.statusCode = 403;
    throw error;
  }
  return space;
}

async function requireSpaceMembership(db, space, userId) {
  const membership = await db.getSpaceMember(space?.id, userId);
  if (!membership) {
    const error = new Error('このスペースに参加している必要があります。');
    error.statusCode = 403;
    throw error;
  }
  return membership;
}

function stageSettingsOf(space) {
  const raw = space?.stage_settings ?? space?.stageSettings;
  if (!raw) return null;
  let value;
  try { value = typeof raw === 'string' ? JSON.parse(raw) : raw; }
  catch { return null; }
  return value?.version === 1 ? value : null;
}

async function countNonEndedStagesByOwner(db, ownerId) {
  const normalizedOwnerId = normalizeUserId(ownerId);
  if (normalizedOwnerId === null) return 0;
  return Number(await db.countNonEndedStagesByOwner(normalizedOwnerId)) || 0;
}

async function countSpacesByOwner(db, ownerId) {
  const normalizedOwnerId = normalizeUserId(ownerId);
  if (normalizedOwnerId === null) return 0;
  if (typeof db.countSpacesByOwner === 'function') {
    return Number(await db.countSpacesByOwner(normalizedOwnerId)) || 0;
  }
  const spaces = await db.listSpaces({ limit: 100, offset: 0, includePrivate: true, ownerId: normalizedOwnerId });
  return Array.isArray(spaces) ? spaces.length : 0;
}

/**
 * スペースを作成し、初期チャンネル（テキスト1・ボイス1）とオーナー参加をまとめて整える。
 */
const GUEST_ID_PATTERN = /^guest:[0-9a-f-]{36}$/i;

async function createSpaceWithDefaults(db, { ownerId = null, guestHostId = null, name, description = '', visibility = 'public', groupId = null, iconData = null, headerImage = null }) {
  const normalizedOwnerId = ownerId === null || ownerId === undefined ? null : normalizeUserId(ownerId);
  const normalizedGuestHostId = typeof guestHostId === 'string' && GUEST_ID_PATTERN.test(guestHostId) ? guestHostId : null;
  if ((normalizedOwnerId === null) === (normalizedGuestHostId === null)) {
    const error = new Error('オーナーが正しくありません。');
    error.statusCode = 400;
    throw error;
  }
  const trimmedName = String(name || '').trim();
  if (!trimmedName || trimmedName.length > config.limits.spaceNameLength) {
    const error = new Error('スペース名の長さが正しくありません。');
    error.statusCode = 400;
    throw error;
  }
  const normalizedVisibility = normalizeSpaceVisibility(visibility);
  if (!normalizedVisibility) {
    const error = new Error('スペースの公開範囲が正しくありません。');
    error.statusCode = 400;
    throw error;
  }

  const spaceId = newSpaceId();
  const space = await db.createSpace({
    id: spaceId,
    ownerId: normalizedOwnerId,
    guestHostId: normalizedGuestHostId,
    name: trimmedName,
    description: String(description || '').trim(),
    visibility: normalizedVisibility,
    groupId: normalizedVisibility === 'group' ? (groupId ? String(groupId) : null) : null,
    iconData: iconData || null,
    headerImage: headerImage || null,
  });

  // 初期チャンネルとオーナー参加は互いに独立しているため並行に作る。
  // 失敗時は全て終わってから投げ、途中で処理が残らないようにする。
  const created = await Promise.allSettled([
    ...DEFAULT_CHANNEL_NAMES.map((channel, index) => db.createSpaceChannel({
      id: newSpaceId(),
      spaceId,
      name: channel.name,
      kind: channel.kind,
      sortOrder: index,
    })),
    ...(normalizedOwnerId === null ? [] : [db.createSpaceMember({ spaceId, userId: normalizedOwnerId, role: 'owner' })]),
  ]);
  const failed = created.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  await db.updateSpaceMemberCount(spaceId);

  return db.getSpaceById(spaceId);
}

module.exports = {
  SPACE_VISIBILITIES,
  SPACE_CHANNEL_KINDS,
  SPACE_MEMBER_ROLES,
  UUID_PATTERN,
  DEFAULT_CHANNEL_NAMES,
  newSpaceId,
  normalizeSpaceId,
  normalizeSpaceVisibility,
  normalizeChannelKind,
  normalizeUserId,
  normalizeLimit,
  normalizeOffset,
  normalizeMessageContent,
  normalizeChannelName,
  isSpaceOwner,
  hasSpaceAccess,
  canAccessSpace,
  isActiveGroupMember,
  isBannedGroupMember,
  requireSpaceAccess,
  requireSpaceOwner,
  requireSpaceMembership,
  countSpacesByOwner,
  countNonEndedStagesByOwner,
  stageSettingsOf,
  createSpaceWithDefaults,
};
