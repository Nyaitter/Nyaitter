'use strict';

const { stagePayload } = require('./CallService');
const { normalizeGroupId } = require('./GroupService');
const { normalizeSpaceId } = require('./SpaceService');
const { validCollectionId } = require('../routes/collectionRoutes');
const { isIndexableUser } = require('../utils/seoVisibility');
const { canViewPostWithContext, getPostAuthorId, getPostGroupId } = require('../utils/postVisibility');

const PUBLIC_GROUP_VISIBILITIES = new Set(['open', 'open_invite']);

function isShareableUser(user) {
  return Boolean(user && !user.freeze && !user.shadow && user.account_operation !== 'deleting');
}

function isPublicShareUser(user) {
  return isShareableUser(user) && isIndexableUser(user);
}

function isPublicGroup(group) {
  return Boolean(group) && PUBLIC_GROUP_VISIBILITIES.has(String(group.visibility || '').toLowerCase());
}

function isPublicStage(stage) {
  return Boolean(stage) && String(stage.visibility || '').toLowerCase() === 'public';
}

async function getPublicGroup(db, id) {
  const groupId = normalizeGroupId(id);
  if (!groupId) return null;
  const group = await db.getGroupById(groupId);
  return isPublicGroup(group) ? group : null;
}

async function getPublicStage(db, id) {
  const spaceId = normalizeSpaceId(id);
  if (!spaceId) return null;
  const space = await db.getSpaceById(spaceId);
  if (!isPublicStage(space) || (space.group_id ?? space.groupId)) return null;
  const stage = stagePayload(space);
  if (!stage) return null;
  const host = stage.owner_id == null ? null : await db.getUserById(stage.owner_id, { fresh: true });
  return {
    stage: { ...stage, header_image: space.header_image ?? space.headerImage, icon_data: space.icon_data ?? space.iconData },
    host: isPublicShareUser(host) ? host : null,
  };
}

async function getPostPreviewCandidate(db, id) {
  const post = await (db.getPostForEmbed ? db.getPostForEmbed(id) : db.getPostById(id, { fresh: true }));
  const authorId = getPostAuthorId(post);
  if (authorId == null || post.lock || getPostGroupId(post) || (post.visibility ?? 'public') !== 'public'
    || (post.scheduledAt ?? post.scheduled_at)) return null;
  const author = db.getPostForEmbed ? post.author : await db.getUserById(authorId, { fresh: true });
  return isPublicShareUser(author) ? { post, author, authorId } : null;
}

async function getPublicPostEmbed(db, id) {
  const result = await getPostPreviewCandidate(db, id);
  if (!result) return null;
  const { post, author, authorId } = result;
  const context = {
    viewerId: null,
    authorsById: new Map([[authorId, author]]),
    visibilityTargets: new Map([[Number(post.id), post]]),
  };
  for (const targetId of new Set(post.visibilityTargets ?? [])) {
    if (context.visibilityTargets.has(targetId)) continue;
    const target = await getPostPreviewCandidate(db, targetId);
    if (!target) return null;
    context.authorsById.set(target.authorId, target.author);
    context.visibilityTargets.set(targetId, target.post);
  }
  return canViewPostWithContext(post, context) ? { post, author } : null;
}

function getPostPreviewAttachments(post) {
  if (post?.mask || Number(post?.age_rating ?? post?.ageRating ?? 0) > 0) return [];
  return Array.isArray(post?.attachments) ? post.attachments : [];
}

function findShareUser(db, { id, byHandle }, options) {
  if (!byHandle && /^\d+$/.test(id)) {
    const userId = Number(id);
    return Number.isSafeInteger(userId) ? db.getUserById(userId, options) : null;
  }
  return db.getUserByHandleId(id.replace(/^@/, ''), options);
}

async function getPublicUserEmbed(db, target) {
  const user = await findShareUser(db, target, { fresh: true });
  return isPublicShareUser(user) ? user : null;
}

async function getPublicList(db, id) {
  if (!validCollectionId(id)) return null;
  const [list] = await db.queryCollection('getList', id, null);
  if (!list || list.is_private) return null;
  const owner = await db.getUserById(list.owner_id, { fresh: true });
  return isPublicShareUser(owner) ? { list, owner } : null;
}

function decodeId(value) {
  try {
    return decodeURIComponent(String(value || '').trim());
  } catch (_) {
    return '';
  }
}

const ENTITY_PATH = /\/(groups?|stages?|spaces?|users?|lists?)\/([^/]+)\/?$/i;

function parseEntityPath(path, { suffix = false } = {}) {
  const entity = ENTITY_PATH.exec(path);
  if (entity && (suffix || entity.index === 0)) {
    const resource = entity[1].toLowerCase();
    const kind = resource.startsWith('s') ? 'stage' : resource.replace(/s$/, '');
    const id = decodeId(entity[2]);
    return id ? { kind, id } : null;
  }
  const handle = /^\/@([^/]+)\/?$/.exec(path);
  const id = handle && decodeId(handle[1]);
  return id ? { kind: 'user', id, byHandle: true } : null;
}

function parseSharePath(path, queryPost) {
  const sharePath = path.replace(/^\/(?:page|share)(?=\/)/i, '');
  const postMatch = /^(?:\/@[^/]+)?\/posts?\/(\d+)\/?$/i.exec(sharePath);
  const rawId = postMatch?.[1] ?? (path === '/' ? queryPost : null);
  const id = typeof rawId === 'string' && /^\d+$/.test(rawId) ? Number(rawId) : 0;
  if (Number.isSafeInteger(id) && id > 0) return { kind: 'post', id };
  return parseEntityPath(sharePath);
}

/**
 * Resolve a share URL (direct path or SPA hash) to an embed target.
 */
function parseEmbedTarget(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch (_) {
    return null;
  }
  if (!['http:', 'https:'].includes(parsed.protocol)) return null;

  const path = parsed.pathname;
  const hash = decodeId(parsed.hash.replace(/^#\/?/, ''));
  const groupPath = path.match(/\/(?:groups?)\/([^/]+)\/?$/i);
  const stagePath = path.match(/\/(?:stages?|spaces?)\/([^/]+)\/?$/i);
  const groupHash = hash.match(/^groups?\/([^/]+)$/i);
  const stageHash = hash.match(/^(?:stages?|spaces?)\/([^/]+)$/i);

  if (groupPath) return { kind: 'group', id: decodeId(groupPath[1]) };
  if (stagePath) return { kind: 'stage', id: decodeId(stagePath[1]) };
  if (groupHash) return { kind: 'group', id: decodeId(groupHash[1]) };
  if (stageHash) return { kind: 'stage', id: decodeId(stageHash[1]) };
  return null;
}

module.exports = {
  PUBLIC_GROUP_VISIBILITIES,
  isPublicGroup,
  isPublicStage,
  isShareableUser,
  getPublicGroup,
  getPublicStage,
  parseEmbedTarget,
  parseEntityPath,
  parseSharePath,
  getPublicPostEmbed,
  getPostPreviewAttachments,
  findShareUser,
  getPublicUserEmbed,
  getPublicList,
};
