'use strict';

const crypto = require('crypto');
const { normalizeSpaceId, normalizeUserId, normalizeLimit, normalizeOffset, isActiveGroupMember } = require('./SpaceService');
const { hasBlockRelationship } = require('../utils/blockRelationship');

// 参加条件の種類。参加できないインスタンスは、一覧にも詳細にも出ない。
const CONNECT_TYPES = new Set(['public', 'follower', 'friend', 'invite', 'group']);
const CONNECT_PARTICIPANT_ROLES = new Set(['host', 'member', 'invited']);

function newConnectInstanceId() {
  return crypto.randomUUID();
}

function normalizeConnectType(value, fallback = 'public') {
  const type = String(value || '').trim().toLowerCase();
  if (!type) return fallback;
  return CONNECT_TYPES.has(type) ? type : null;
}

// 外部アプリがインスタンスをひも付ける参照文字列。サーバーは解釈せず、そのまま保持する。
function normalizeConnectRef(value) {
  if (value == null) return null;
  const ref = String(value).trim();
  return ref ? ref.slice(0, 200) : null;
}

function normalizeConnectMaxParticipants(value, serverCap) {
  if (value == null) return null;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < 2) return undefined;
  return Math.min(parsed, serverCap);
}

// タグは検索に使う公開メタデータ。重複と空は落とし、長さと個数は上限で弾く（不正なら undefined）。
function normalizeConnectTags(value, { maxTags = 10, tagLength = 30 } = {}) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 50000) return undefined;
  const tags = [];
  const seen = new Set();
  for (const raw of value) {
    const tag = String(raw ?? '').trim();
    if (!tag) continue;
    if (tag.length > tagLength) return undefined;
    if (seen.has(tag)) continue;
    seen.add(tag);
    tags.push(tag);
    if (tags.length > maxTags) return undefined;
  }
  return tags;
}

// Memory はインスタンスに紐づく一時保存の文字列。上限を超えたら undefined。
function normalizeConnectMemory(value, { memoryLength = 2000 } = {}) {
  if (value == null) return null;
  const memory = String(value);
  return memory.length <= memoryLength ? memory : undefined;
}

function isConnectHost(instance, userId) {
  const hostId = Number(instance?.hostId ?? instance?.host_id);
  const targetId = normalizeUserId(userId);
  return targetId !== null && hostId === targetId;
}

async function requireConnectInstance(db, instanceId) {
  const instance = await db.getConnectInstanceById(instanceId);
  if (!instance) {
    const error = new Error('インスタンスが見つかりません。');
    error.statusCode = 404;
    throw error;
  }
  return instance;
}

async function requireConnectHost(db, instance, userId) {
  if (!isConnectHost(instance, userId)) {
    const error = new Error('インスタンスのホストではありません。');
    error.statusCode = 403;
    throw error;
  }
  // hostId が残っていても、退出して参加者行がないホストはホスト権限を使えない。
  // 参加者行の削除は退出・グループ離脱の両方で行われるため、ここでの確認で両方を覆う。
  const participant = typeof db?.getConnectParticipant === 'function'
    ? await db.getConnectParticipant(instance.id, userId)
    : null;
  if (!participant || participant.role !== 'host') {
    const error = new Error('インスタンスのホストではありません。');
    error.statusCode = 403;
    throw error;
  }
  return instance;
}

function joinDeniedError(message) {
  const error = new Error(message);
  error.statusCode = 403;
  return error;
}

/**
 * 種類ごとの参加条件を判定し、参加できない理由を返す。参加できれば null。
 * 招待制では招待記録が資格になり、それ以外は現在の条件で毎回判定する。
 */
async function connectJoinDenial(db, instance, userId, existingParticipant = undefined) {
  if (isConnectHost(instance, userId)) return null;
  // ブロック関係がある場合は、参加済みでも使えない。ステージと同じ扱いにする。
  if (await hasBlockRelationship(db, userId, instance.hostId ?? instance.host_id)) {
    return 'このインスタンスには参加できません。';
  }
  // 呼び出し側が既に取得した参加者行がある場合は再取得しない。
  const existing = existingParticipant === undefined
    ? await db.getConnectParticipant(instance.id, userId)
    : existingParticipant;

  const type = String(instance.type || 'public');
  // 参加記録が資格になるのは招待制だけ。グループ・フォロー条件は毎回判定する。
  if (type === 'invite') {
    return existing ? null : 'このインスタンスは招待された人のみ参加できます。';
  }
  const hostId = Number(instance.hostId ?? instance.host_id);
  if (type === 'public') return null;
  if (type === 'follower' || type === 'friend') {
    const snapshot = typeof db.getFollowRelationshipSnapshot === 'function'
      ? await db.getFollowRelationshipSnapshot(userId, [hostId])
      : { followingIds: [], followerIds: [] };
    const following = (snapshot?.followingIds || []).map(Number).includes(hostId);
    if (!following) {
      return type === 'friend'
        ? 'このインスタンスはフレンドのみ参加できます。'
        : 'このインスタンスはホストのフォロワーのみ参加できます。';
    }
    if (type === 'friend') {
      const followedBy = (snapshot?.followerIds || []).map(Number).includes(hostId);
      if (!followedBy) return 'このインスタンスはフレンドのみ参加できます。';
    }
    return null;
  }
  if (type === 'group') {
    if (!await isActiveGroupMember(db, instance.groupId ?? instance.group_id, userId)) {
      return 'このインスタンスは対象グループのメンバーのみ参加できます。';
    }
    return null;
  }
  return 'このインスタンスには参加できません。';
}

async function assertCanJoinConnectInstance(db, instance, userId, existingParticipant = undefined) {
  const denial = await connectJoinDenial(db, instance, userId, existingParticipant);
  if (denial) throw joinDeniedError(denial);
}

async function canJoinConnectInstance(db, instance, userId, existingParticipant = undefined) {
  return (await connectJoinDenial(db, instance, userId, existingParticipant)) === null;
}

// ホストが抜けたら、残っている参加者のうち最も早く参加した人へホストを移す。
// 残っている参加者がいなければインスタンスごと消す。ホスト以外が抜けるときは何もしない。
async function transferConnectHostIfNeeded(db, instanceId, leavingUserId) {
  const instance = await db.getConnectInstanceById(instanceId);
  if (!instance || !isConnectHost(instance, leavingUserId)) {
    return { transferred: false, deleted: false };
  }
  const leavingId = Number(leavingUserId);
  let nextHost = null;
  for (let offset = 0; nextHost == null; offset += 200) {
    const page = typeof db.listConnectParticipants === 'function'
      ? await db.listConnectParticipants(instanceId, { limit: 200, offset })
      : [];
    if (!page || page.length === 0) break;
    nextHost = page.find((participant) => {
      const participantId = Number(participant.userId ?? participant.user_id);
      return participantId !== leavingId && (participant.role || '') !== 'invited';
    }) || null;
    if (page.length < 200) break;
  }
  if (!nextHost) {
    await db.deleteConnectInstance(instanceId);
    return { transferred: false, deleted: true };
  }
  const nextHostId = Number(nextHost.userId ?? nextHost.user_id);
  await db.updateConnectInstance(instanceId, { hostId: nextHostId });
  if (typeof db.createConnectParticipant === 'function') {
    await db.createConnectParticipant({
      instanceId,
      userId: nextHostId,
      role: 'host',
      joinedAt: nextHost.joinedAt ?? nextHost.joined_at,
    });
  }
  return { transferred: true, deleted: false, hostId: nextHostId };
}

module.exports = {
  CONNECT_TYPES,
  CONNECT_PARTICIPANT_ROLES,
  newConnectInstanceId,
  normalizeConnectInstanceId: normalizeSpaceId,
  normalizeConnectType,
  normalizeConnectRef,
  normalizeConnectMaxParticipants,
  normalizeConnectTags,
  normalizeConnectMemory,
  normalizeUserId,
  normalizeLimit,
  normalizeOffset,
  isConnectHost,
  requireConnectInstance,
  requireConnectHost,
  assertCanJoinConnectInstance,
  canJoinConnectInstance,
  transferConnectHostIfNeeded,
};
