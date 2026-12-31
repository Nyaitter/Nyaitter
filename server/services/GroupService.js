'use strict';

const crypto = require('crypto');
const { MAX_SCAN } = require('../utils/boundedUniqueList');

const GROUP_VISIBILITIES = new Set(['open', 'private', 'invite', 'open_invite']);
const GROUP_PERMISSIONS = new Set(['invite', 'announce', 'delete', 'ban', 'post', 'profile', 'admin']);
const GROUP_MEMBERSHIP_STATUSES = new Set(['active', 'pending', 'invited', 'banned']);
const GROUP_INVITE_STATUSES = new Set(['pending', 'accepted', 'declined', 'cancelled']);
const GROUP_JOIN_REQUEST_STATUSES = new Set(['pending', 'approved', 'declined', 'cancelled']);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const ADMIN_PERMISSIONS = Object.freeze([...GROUP_PERMISSIONS]);
const MEMBER_PERMISSIONS = Object.freeze(['post']);
const DEFAULT_SYSTEM_ROLE_SORT_ORDERS = Object.freeze({ admin: 1, member: 2 });

function normalizeGroupId(value) {
  const id = String(value || '').trim();
  return UUID_PATTERN.test(id) ? id.toLowerCase() : null;
}

function normalizeVisibility(value, fallback = null) {
  const visibility = String(value || '').trim().toLowerCase();
  if (!visibility) return fallback;
  return GROUP_VISIBILITIES.has(visibility) ? visibility : null;
}

function normalizePermissionList(value) {
  if (!Array.isArray(value) || value.length > MAX_SCAN) return null;
  const permissions = [...new Set(value.map((permission) => String(permission || '').trim()).filter(Boolean))];
  return permissions.every((permission) => GROUP_PERMISSIONS.has(permission)) ? permissions : null;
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

function normalizePostId(value) {
  const postId = Number(value);
  return Number.isInteger(postId) && postId > 0 ? postId : null;
}

function hasPermission(group, membership, role, permission) {
  if (!group || !membership || membership.status !== 'active') return false;
  if (Number(group.ownerId ?? group.owner_id) === Number(membership.userId ?? membership.user_id)) return true;
  if (isDefaultOwnerRole(role)) return false;
  const permissions = Array.isArray(role?.permissions) ? role.permissions : [];
  return permissions.includes('admin') || permissions.includes(permission);
}

async function resolveGroupMembership(db, group, userId, membership) {
  if (!group || userId == null) return { membership: null, role: null };
  if (membership === undefined) membership = await db.getGroupMembership(group.id, userId);
  const roleId = membership?.roleId ?? membership?.role_id ?? null;
  let role = null;
  if (roleId != null) {
    if (typeof db.getGroupRoleById === 'function') {
      role = await db.getGroupRoleById(group.id, roleId);
    } else {
      const roles = await db.getGroupRoles(group.id);
      role = roles.find((candidate) => String(candidate.id) === String(roleId)) || null;
    }
  }
  return { membership, role };
}

async function requireGroupPermission(db, group, userId, permission, membership) {
  const membershipState = await resolveGroupMembership(db, group, userId, membership);
  if (!hasPermission(group, membershipState.membership, membershipState.role, permission)) {
    const error = new Error('グループ操作の権限がありません。');
    error.statusCode = 403;
    throw error;
  }
  return membershipState;
}

async function requireActiveMembership(db, group, userId, membership) {
  const membershipState = await resolveGroupMembership(db, group, userId, membership);
  if (!membershipState.membership || membershipState.membership.status !== 'active') {
    const error = new Error('このグループに参加している必要があります。');
    error.statusCode = 403;
    throw error;
  }
  return membershipState;
}

async function listActiveGroupMemberIds(db, groupId) {
  const ids = [];
  const pageSize = 200;
  for (let offset = 0; ; offset += pageSize) {
    const page = await db.getGroupMemberships(groupId, { status: 'active', limit: pageSize, offset });
    ids.push(...page.map((membership) => Number(membership.userId ?? membership.user_id)).filter(Number.isInteger));
    if (page.length < pageSize) break;
  }
  return [...new Set(ids)];
}

// アクティブメンバーのIDをページ単位で handler へ渡す。全件をメモリに貯めない処理用。
async function forEachActiveGroupMemberPage(db, groupId, handler, pageSize = 200) {
  const size = Math.max(1, Math.min(Number(pageSize) || 200, 200));
  for (let offset = 0; ; offset += size) {
    const page = await db.getGroupMemberships(groupId, { status: 'active', limit: size, offset });
    const ids = [...new Set(page.map((membership) => Number(membership.userId ?? membership.user_id)).filter(Number.isInteger))];
    if (ids.length > 0) await handler(ids);
    if (page.length < size) break;
  }
}

async function isAnyGroupAdmin(db, userId) {
  if (!db || userId == null) return false;
  // 判定だけが要る場面で所属グループ全件と付随集計を引かない。
  if (typeof db.hasAnyGroupAdmin === 'function') return Boolean(await db.hasAnyGroupAdmin(userId));
  if (typeof db.getUserGroups !== 'function') return false;
  const pageSize = 200;
  for (let offset = 0; ; offset += pageSize) {
    const groups = await db.getUserGroups(userId, { status: 'active', limit: pageSize, offset });
    if (!Array.isArray(groups) || groups.length === 0) return false;
    for (const group of groups) {
      // getUserGroups がロールまで含めて返すアダプタでは再取得しない。
      const embedded = group?.membership;
      const { membership, role } = embedded && Object.prototype.hasOwnProperty.call(embedded, 'role')
        ? { membership: embedded, role: embedded.role }
        : await resolveGroupMembership(db, group, userId);
      if (isAdmin(group, membership, role)) return true;
    }
    if (groups.length < pageSize) return false;
  }
}

async function countCreatedGroups(db, userId) {
  return Number(await db.countGroupsByOwner(userId)) || 0;
}

async function createGroupWithDefaultRoles(db, {
  ownerId,
  name,
  description = '',
  iconData = null,
  headerImage = null,
  visibility = 'open',
}) {
  const groupId = crypto.randomUUID();
  const roles = {
    admin: crypto.randomUUID(),
    member: crypto.randomUUID(),
  };
  const group = await db.createGroup({
    id: groupId,
    ownerId,
    name,
    description,
    iconData,
    headerImage,
    visibility,
  });
  try {
    // 2つの初期ロールは互いに独立しているため並行に作る。失敗時は
    // 全て終わってから後片付けへ進み、削除後に作成が残らないようにする。
    const createdRoles = await Promise.allSettled([
      db.createGroupRole({
        id: roles.admin,
        groupId,
        name: 'admin',
        permissions: ADMIN_PERMISSIONS,
        isSystem: true,
        sortOrder: 1,
      }),
      db.createGroupRole({
        id: roles.member,
        groupId,
        name: 'member',
        permissions: MEMBER_PERMISSIONS,
        isSystem: true,
        sortOrder: 2,
      }),
    ]);
    const failedRole = createdRoles.find((result) => result.status === 'rejected');
    if (failedRole) throw failedRole.reason;
    await db.createGroupMembership({
      groupId,
      userId: ownerId,
      roleId: roles.admin,
      status: 'active',
      joinedAt: new Date().toISOString(),
    });
    return group;
  } catch (error) {
    await db.deleteGroup(groupId).catch(() => {});
    throw error;
  }
}

function getDefaultSystemRole(roles, roleType) {
  const expectedSortOrder = DEFAULT_SYSTEM_ROLE_SORT_ORDERS[roleType];
  if (expectedSortOrder === undefined) return null;
  const systemRoles = (roles || []).filter((role) => Boolean(role?.isSystem ?? role?.is_system));
  return systemRoles.find((role) => Number(role.sortOrder ?? role.sort_order) === expectedSortOrder)
    || systemRoles.find((role) => role.name === roleType)
    || null;
}

function isDefaultOwnerRole(role) {
  if (!Boolean(role?.isSystem ?? role?.is_system)) return false;
  return role.name === 'owner';
}

function getDefaultMemberRole(roles) {
  return getDefaultSystemRole(roles, 'member');
}

function isOwner(group, userId) {
  return Number(group?.ownerId ?? group?.owner_id) === Number(userId);
}

function isAdmin(group, membership, role) {
  if (isOwner(group, membership?.userId ?? membership?.user_id)) return true;
  if (isDefaultOwnerRole(role)) return false;
  return membership?.status === 'active' && Array.isArray(role?.permissions) && role.permissions.includes('admin');
}

module.exports = {
  GROUP_VISIBILITIES,
  GROUP_PERMISSIONS,
  GROUP_MEMBERSHIP_STATUSES,
  GROUP_INVITE_STATUSES,
  GROUP_JOIN_REQUEST_STATUSES,
  ADMIN_PERMISSIONS,
  MEMBER_PERMISSIONS,
  DEFAULT_SYSTEM_ROLE_SORT_ORDERS,
  normalizeGroupId,
  normalizeVisibility,
  normalizePermissionList,
  normalizeUserId,
  normalizeLimit,
  normalizeOffset,
  normalizePostId,
  hasPermission,
  isOwner,
  isAdmin,
  resolveGroupMembership,
  requireGroupPermission,
  requireActiveMembership,
  listActiveGroupMemberIds,
  forEachActiveGroupMemberPage,
  isAnyGroupAdmin,
  countCreatedGroups,
  createGroupWithDefaultRoles,
  getDefaultSystemRole,
  isDefaultOwnerRole,
  getDefaultMemberRole,
};
