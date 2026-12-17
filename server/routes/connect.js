'use strict';

const { requireAuth } = require('../middleware/auth');
const { collectUnique } = require('../utils/boundedUniqueList');
const config = require('../config');
const {
  newConnectInstanceId,
  normalizeConnectInstanceId,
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
} = require('../services/ConnectService');
const { isActiveGroupMember } = require('../services/SpaceService');
const { assertPostingUserWritable } = require('../services/auth/PostAsUserService');
const { hasFeatureAccess } = require('../utils/featureAccess');
const { trustRank } = require('../utils/reputationPolicy');
const { attachGroupBadgesToUsers, serializeUserBrief } = require('../utils/serialize');
const { getPublicUrl } = require('../utils/nyaitterAddress');
const { hasBlockRelationship, findBlockedTargetIds } = require('../utils/blockRelationship');

const api = require('../utils/ApiRegistry');

const router = api.createRouter({
  tag: 'connect',
  basePath: '/connect',
  description: 'NyaitterConnect（インスタンス管理と P2P 接続仲介）API',
});

function getDb(req) {
  return req.app.locals.dbAdapter;
}

// NyaitterAuth のアプリトークンは、connect:use スコープを持つものだけが使える。
function requireConnectScope(req, res, next) {
  if (req.user?.tokenType === 'app') {
    const scopes = Array.isArray(req.user.scopes) ? req.user.scopes : [];
    if (!scopes.includes('connect:use') && !scopes.includes('*')) {
      return res.status(403).json({ error: 'このアプリには NyaitterConnect の利用が許可されていません。' });
    }
  }
  return next();
}

const auth = [requireAuth, requireConnectScope];

const { createRateLimiter } = require('../middleware/rateLimit');
const connectCreateLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const connectJoinLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const connectLeaveLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const connectInviteLimiter = createRateLimiter(config.rateLimit.profileUpdate);

const { createKeyedLock } = require('../utils/keyedLock');
const runConnectInstanceSerialized = createKeyedLock();
const runConnectCreateSerialized = createKeyedLock();

function errorResponse(res, error, contextMessage = 'server error') {
  if (error?.statusCode && error.statusCode < 500) {
    return res.status(error.statusCode).json({ error: error.message });
  }
  console.error(`[connect] ${contextMessage}:`, error);
  return res.status(500).json({ error: '内部エラーが発生しました。' });
}

function httpError(statusCode, message) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function instancePayload(instance, { participant = null } = {}) {
  return {
    id: String(instance.id),
    host_id: Number(instance.hostId ?? instance.host_id),
    name: instance.name || '',
    ref: instance.ref ?? null,
    type: instance.type || 'public',
    group_id: instance.groupId ?? instance.group_id ?? null,
    tags: Array.isArray(instance.tags) ? instance.tags : [],
    max_participants: instance.maxParticipants ?? instance.max_participants ?? null,
    participant_count: Math.max(0, Number(instance.participantCount ?? instance.participant_count) || 0),
    created_at: instance.createdAt ?? instance.created_at ?? null,
    updated_at: instance.updatedAt ?? instance.updated_at ?? null,
    ...(participant ? { participant: participantPayload(participant) } : {}),
  };
}

function participantPayload(participant) {
  if (!participant) return null;
  return {
    instance_id: String(participant.instanceId ?? participant.instance_id),
    user_id: Number(participant.userId ?? participant.user_id),
    role: participant.role || 'member',
    joined_at: participant.joinedAt ?? participant.joined_at ?? null,
  };
}

async function getInstanceOrError(req) {
  const instanceId = normalizeConnectInstanceId(req.params.instanceId);
  if (!instanceId) throw httpError(400, 'インスタンスIDが正しくありません。');
  return requireConnectInstance(getDb(req), instanceId);
}

// group 種類のときだけ、対象グループの実在と本人のメンバー資格を確認する。
async function resolveGroupId(req, type, groupIdRaw) {
  if (type !== 'group') return null;
  const groupId = String(groupIdRaw ?? '').trim();
  const db = getDb(req);
  const group = groupId ? await db.getGroupById(groupId) : null;
  if (!group) throw httpError(400, '対象のグループが見つかりません。');
  const resolvedId = group.id ?? group.groupId ?? groupId;
  if (!await isActiveGroupMember(db, resolvedId, req.user.id)) {
    throw httpError(403, 'このグループのメンバーのみ作成できます。');
  }
  return resolvedId;
}

// 参加者一覧は通知・表示のどちらも全員分が前提なので、ページを最後まで辿る。
async function listAllConnectParticipants(db, instanceId) {
  const all = [];
  const pageSize = 200;
  for (let offset = 0; ; offset += pageSize) {
    const page = await db.listConnectParticipants(instanceId, { limit: pageSize, offset });
    for (const participant of page || []) all.push(participant);
    if (!page || page.length < pageSize) break;
  }
  return all;
}

function notifyParticipants(req, instanceId, event, exceptUserId = null, { excludeInvited = false } = {}) {
  const realtime = req.app.locals.realtime;
  if (!realtime?.sendToUser && !realtime?.sendToUsers) return;
  const db = getDb(req);
  listAllConnectParticipants(db, instanceId)
    .then(async (participants) => {
      const instance = await db.getConnectInstanceById(instanceId).catch(() => null);
      // インスタンスが消えている場合や取得に失敗した場合は送らない。
      if (!instance) return;
      const checks = await Promise.all((participants || []).map(async (participant) => {
        if (excludeInvited && participant.role === 'invited') return null;
        const userId = Number(participant.userId ?? participant.user_id);
        if (!Number.isInteger(userId) || userId === Number(exceptUserId)) return null;
        // 送信直前に参加資格を再判定する。フォロー解除・ブロック・種別変更で
        // 資格を失った参加者へは、Memory 全文を含む通知を送らない。
        const canJoin = await canJoinConnectInstance(db, instance, userId, participant).catch(() => false);
        return canJoin ? userId : null;
      }));
      const userIds = checks.filter((userId) => userId != null);
      if (userIds.length === 0) return;
      if (typeof realtime.sendToUsers === 'function') {
        realtime.sendToUsers(userIds, event);
      } else {
        for (const userId of userIds) realtime.sendToUser(userId, event);
      }
    })
    .catch(() => {});
}

// 参加記録を作る前に、投稿時と同等の凍結・機能制限を確かめる。リアルタイム層の
// connect:join と同じ基準にし、REST だけが参加を許す食い違いをなくす。
// 既に参加済みの行がある場合は、参加資格の失効範囲の判断に触れないため確かめない。
async function assertConnectJoinWritable(db, userId) {
  const user = await db.getUserById(userId, { fresh: true }).catch(() => null);
  assertPostingUserWritable(user);
  if (user.admin === true) return;
  const profile = typeof db.getReputationProfile === 'function'
    ? await db.getReputationProfile(userId)
    : null;
  if (!hasFeatureAccess(config.reputation, trustRank(profile, config.reputation), ['write'])) {
    const error = new Error('現在のアカウント状態ではこの機能を利用できません');
    error.statusCode = 403;
    throw error;
  }
}

// P2P接続はサーバーのWebSocket経由で仲介する。RESTではICEサーバーの設定のみ渡す。

router.get({
  path: '/ice-servers',
  summary: 'P2P接続用 ICE サーバー設定の取得',
  auth: 'required',
}, ...auth, async (req, res) => {
  const iceServers = Array.isArray(config.spaces?.iceServers) ? config.spaces.iceServers : [];
  const db = getDb(req);
  let participating = false;
  if (typeof db.listUserConnectInstances === 'function') {
    for (let offset = 0; !participating; offset += 100) {
      const instances = await db.listUserConnectInstances(req.user.id, { limit: 100, offset }).catch(() => []);
      if (!instances || instances.length === 0) break;
      participating = instances.some((instance) => (instance.participant?.role ?? '') !== 'invited');
      if (instances.length < 100) break;
    }
  }
  // TURN の資格情報は、参加中のインスタンスがある呼び出しにだけ渡す。
  const visibleIceServers = participating
    ? iceServers
    : iceServers.map((entry) => ({ urls: entry.urls }));
  res.json({
    ice_servers: visibleIceServers,
    ice_transport_policy: config.spaces?.iceTransportPolicy || 'all',
    bundle_policy: config.spaces?.bundlePolicy || 'max-bundle',
    rtcp_mux_policy: config.spaces?.rtcpMuxPolicy || 'require',
  });
});

router.get({
  path: '/instances',
  summary: 'インスタンス一覧の取得',
  auth: 'required',
}, ...auth, async (req, res) => {
  const limit = normalizeLimit(req.query.limit, 20);
  const offset = normalizeOffset(req.query.offset);
  const query = typeof req.query.query === 'string' ? req.query.query.trim() : '';
  const ref = typeof req.query.ref === 'string' && req.query.ref.trim() ? req.query.ref.trim() : null;
  const tag = typeof req.query.tag === 'string' && req.query.tag.trim() ? req.query.tag.trim() : null;
  // 一覧は、自分が参加できるインスタンスだけを返す。
  try {
    const instances = await getDb(req).listConnectInstances({
      query, ref, tag, limit, offset, viewerId: req.user.id,
    });
    res.json({ instances: instances.map((instance) => instancePayload(instance)), limit, offset });
  } catch (error) {
    errorResponse(res, error, 'list error');
  }
});

router.post({
  path: '/instances',
  summary: 'インスタンスの作成',
  auth: 'required',
}, ...auth, connectCreateLimiter, async (req, res) => {
  const name = String(req.body?.name || '').trim();
  const type = normalizeConnectType(req.body?.type);
  const limitPerHost = config.limits?.connectMaxInstancesPerHost ?? 20;
  const serverCap = config.limits?.connectMaxParticipants ?? 100;
  const maxParticipants = normalizeConnectMaxParticipants(req.body?.max_participants ?? req.body?.maxParticipants, serverCap);

  if (!name || name.length > (config.limits?.connectInstanceNameLength ?? 50)) {
    return res.status(400).json({ error: 'インスタンス名の長さが正しくありません。' });
  }
  if (!type) {
    return res.status(400).json({ error: 'インスタンスの種類が正しくありません。' });
  }
  if (maxParticipants === undefined) {
    return res.status(400).json({ error: '参加人数の上限が正しくありません。' });
  }
  const tags = normalizeConnectTags(req.body?.tags, {
    maxTags: config.limits?.connectMaxTags ?? 10,
    tagLength: config.limits?.connectTagLength ?? 30,
  });
  if (tags === undefined) {
    return res.status(400).json({ error: 'タグが正しくありません。' });
  }
  const memory = normalizeConnectMemory(req.body?.memory, {
    memoryLength: config.limits?.connectMemoryLength ?? 2000,
  });
  if (memory === undefined) {
    return res.status(400).json({ error: 'Memoryが長すぎます。' });
  }

  try {
    const db = getDb(req);
    const groupId = await resolveGroupId(req, type, req.body?.group_id ?? req.body?.groupId);
    // 件数確認から作成までをホスト単位で直列化し、同時作成で上限を超えないようにする。
    const createdOutcome = await runConnectCreateSerialized(String(req.user.id), async () => {
      const created = await db.countConnectInstancesByHost(req.user.id);
      if (limitPerHost > 0 && created >= limitPerHost) {
        return { limited: true };
      }
      const instanceId = newConnectInstanceId();
      const instance = await db.createConnectInstance({
        id: instanceId,
        hostId: req.user.id,
        name,
        ref: normalizeConnectRef(req.body?.ref),
        type,
        groupId,
        tags,
        memory,
        maxParticipants,
      });
      const participant = await db.createConnectParticipant({ instanceId, userId: req.user.id, role: 'host' });
      await db.updateConnectInstanceParticipantCount(instanceId);
      return { instance, participant, instanceId };
    });
    if (createdOutcome.limited) {
      return res.status(409).json({ error: `インスタンスは最大${limitPerHost}件まで作成できます。` });
    }
    const { instance, participant, instanceId } = createdOutcome;
    const fresh = await db.getConnectInstanceById(instanceId);
    res.status(201).json({ instance: instancePayload(fresh || instance, { participant }) });
  } catch (error) {
    errorResponse(res, error, 'create error');
  }
});

router.get({
  path: '/instances/mine',
  summary: '参加中インスタンス一覧の取得',
  auth: 'required',
}, ...auth, async (req, res) => {
  const limit = normalizeLimit(req.query.limit, 50);
  const offset = normalizeOffset(req.query.offset);
  try {
    const instances = await getDb(req).listUserConnectInstances(req.user.id, { limit, offset });
    res.json({
      instances: instances.map((instance) => instancePayload(instance, { participant: instance.participant || null })),
      limit,
      offset,
    });
  } catch (error) {
    errorResponse(res, error, 'mine error');
  }
});

router.get({
  path: '/instances/:instanceId',
  summary: 'インスタンス詳細の取得',
  auth: 'required',
}, ...auth, async (req, res) => {
  try {
    const db = getDb(req);
    const instance = await getInstanceOrError(req);
    const participant = await db.getConnectParticipant(instance.id, req.user.id);
    // 参加できないインスタンスは、存在しないものとして扱う。
    if (!await canJoinConnectInstance(db, instance, req.user.id, participant)) {
      throw httpError(404, 'インスタンスが見つかりません。');
    }
    const participants = await listAllConnectParticipants(db, instance.id);
    const users = await db.getUsersByIds(participants.map((p) => p.userId ?? p.user_id));
    await attachGroupBadgesToUsers(db, users || []);
    const usersById = new Map((users || []).map((user) => [Number(user.id), serializeUserBrief(user, getPublicUrl(req))]));
    const connectedIds = new Set((req.app.locals.realtime?.getConnectRoster?.(instance.id) || []).map((entry) => Number(entry.user_id)));
    res.json({
      instance: instancePayload(instance, { participant }),
      participants: participants.map((p) => ({
        participant: participantPayload(p),
        user: usersById.get(Number(p.userId ?? p.user_id)) || null,
        connected: connectedIds.has(Number(p.userId ?? p.user_id)),
      })),
    });
  } catch (error) {
    errorResponse(res, error, 'detail error');
  }
});

router.patch({
  path: '/instances/:instanceId',
  summary: 'インスタンス情報の更新',
  auth: 'required',
}, ...auth, async (req, res) => {
  try {
    const db = getDb(req);
    const instance = await getInstanceOrError(req);
    await requireConnectHost(db, instance, req.user.id);

    const fields = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name || name.length > (config.limits?.connectInstanceNameLength ?? 50)) {
        return res.status(400).json({ error: 'インスタンス名の長さが正しくありません。' });
      }
      fields.name = name;
    }
    if (req.body?.ref !== undefined) fields.ref = normalizeConnectRef(req.body.ref);
    let nextType = instance.type || 'public';
    if (req.body?.type !== undefined) {
      const type = normalizeConnectType(req.body.type);
      if (!type) return res.status(400).json({ error: 'インスタンスの種類が正しくありません。' });
      fields.type = type;
      nextType = type;
    }
    if (req.body?.max_participants !== undefined || req.body?.maxParticipants !== undefined) {
      const serverCap = config.limits?.connectMaxParticipants ?? 100;
      const maxParticipants = normalizeConnectMaxParticipants(req.body?.max_participants ?? req.body?.maxParticipants, serverCap);
      if (maxParticipants === undefined) return res.status(400).json({ error: '参加人数の上限が正しくありません。' });
      fields.maxParticipants = maxParticipants;
    }
    if (nextType === 'group' || req.body?.group_id !== undefined || req.body?.groupId !== undefined) {
      const groupIdRaw = req.body?.group_id ?? req.body?.groupId ?? instance.groupId ?? instance.group_id;
      fields.groupId = await resolveGroupId(req, nextType, groupIdRaw);
    }
    if (req.body?.tags !== undefined) {
      const tags = normalizeConnectTags(req.body.tags, {
        maxTags: config.limits?.connectMaxTags ?? 10,
        tagLength: config.limits?.connectTagLength ?? 30,
      });
      if (tags === undefined) return res.status(400).json({ error: 'タグが正しくありません。' });
      fields.tags = tags;
    }
    if (Object.keys(fields).length === 0) return res.status(400).json({ error: '更新する項目がありません。' });

    const updated = await db.updateConnectInstance(instance.id, fields);
    res.json({ instance: instancePayload(updated) });
  } catch (error) {
    errorResponse(res, error, 'update error');
  }
});

// Memory の読み書きは、ホストと参加済みのメンバーだけが行える。
async function requireMemoryParticipant(req, instance) {
  const participant = await getDb(req).getConnectParticipant(instance.id, req.user.id);
  if (!participant || participant.role === 'invited') {
    throw httpError(403, 'このインスタンスに参加している必要があります。');
  }
  if (!await canJoinConnectInstance(getDb(req), instance, req.user.id, participant)) {
    throw httpError(403, 'このインスタンスに参加している必要があります。');
  }
  return participant;
}

router.get({
  path: '/instances/:instanceId/memory',
  summary: 'インスタンスの Memory の取得',
  auth: 'required',
}, ...auth, async (req, res) => {
  try {
    const instance = await getInstanceOrError(req);
    await requireMemoryParticipant(req, instance);
    res.json({ memory: instance.memory ?? null });
  } catch (error) {
    errorResponse(res, error, 'memory get error');
  }
});

router.put({
  path: '/instances/:instanceId/memory',
  summary: 'インスタンスの Memory の保存',
  auth: 'required',
}, ...auth, async (req, res) => {
  try {
    // 参加確認から書き込み・通知までをインスタンス単位で直列化し、
    // 書き込みと退出・追放の競合で参加者以外へ書き込みが通らないようにする。
    const lockKey = String(normalizeConnectInstanceId(req.params.instanceId) || req.params.instanceId);
    return await runConnectInstanceSerialized(lockKey, async () => {
      const db = getDb(req);
      const instance = await getInstanceOrError(req);
      await requireMemoryParticipant(req, instance);
      const memory = normalizeConnectMemory(req.body?.memory, {
        memoryLength: config.limits?.connectMemoryLength ?? 2000,
      });
      if (memory === undefined) {
        return res.status(400).json({ error: 'Memoryが長すぎます。' });
      }
      await db.updateConnectInstance(instance.id, { memory });
      // Memory は参加済みメンバーだけが読めるため、更新通知も同じ範囲に限る。
      notifyParticipants(req, instance.id, {
        type: 'connect_memory_updated',
        instance_id: instance.id,
        memory,
      }, req.user.id, { excludeInvited: true });
      return res.json({ memory });
    });
  } catch (error) {
    errorResponse(res, error, 'memory put error');
  }
});

router.delete({
  path: '/instances/:instanceId',
  summary: 'インスタンスの終了',
  auth: 'required',
}, ...auth, async (req, res) => {
  try {
    const db = getDb(req);
    const instance = await getInstanceOrError(req);
    await requireConnectHost(db, instance, req.user.id);
    const realtime = req.app.locals.realtime;
    if (realtime?.closeConnectRoster) realtime.closeConnectRoster(instance.id);
    await db.deleteConnectInstance(instance.id);
    req.app.locals.invalidateRealtimeMembership?.(`connect-instance:${instance.id}`);
    req.app.locals.invalidateRealtimeMembershipByPrefix?.(`connect-participant:${instance.id}:`);
    res.json({ deleted: true });
  } catch (error) {
    errorResponse(res, error, 'delete error');
  }
});

router.post({
  path: '/instances/:instanceId/join',
  summary: 'インスタンスへの参加',
  auth: 'required',
}, ...auth, connectJoinLimiter, async (req, res) => {
  try {
    const db = getDb(req);
    // 参加可否と上限の確認から登録までをインスタンス単位で直列化し、
    // 同時参加で上限を超えないようにする。判定は直列化の中で最新の状態で読む。
    const lockKey = String(normalizeConnectInstanceId(req.params.instanceId) || req.params.instanceId);
    const outcome = await runConnectInstanceSerialized(lockKey, async () => {
      const instance = await getInstanceOrError(req);
      const existing = await db.getConnectParticipant(instance.id, req.user.id);
      await assertCanJoinConnectInstance(db, instance, req.user.id, existing);
      if (existing && existing.role !== 'invited') {
        return { kind: 'already', participant: existing };
      }
      await assertConnectJoinWritable(db, req.user.id);
      const serverCap = config.limits?.connectMaxParticipants ?? 100;
      const cap = Math.min(instance.maxParticipants ?? instance.max_participants ?? serverCap, serverCap);
      const currentCount = Math.max(0, Number(instance.participantCount ?? instance.participant_count) || 0);
      if (currentCount >= cap) {
        return { kind: 'full' };
      }
      // 招待中を含めた記録の総量も上限に収める。招待中の参加は記録が増えない。
      if (!existing) {
        const totalCap = Number(config.limits?.connectMaxParticipantsTotal) || 1000;
        const atTotalCap = await db.listConnectParticipants(instance.id, { limit: 1, offset: totalCap - 1 });
        if (atTotalCap.length > 0) return { kind: 'full' };
      }
      const participant = await db.createConnectParticipant({
        instanceId: instance.id,
        userId: req.user.id,
        role: isConnectHost(instance, req.user.id) ? 'host' : 'member',
      });
      await db.updateConnectInstanceParticipantCount(instance.id);
      return { kind: 'joined', participant, instanceId: instance.id };
    });
    if (outcome.kind === 'already') {
      return res.json({ participant: participantPayload(outcome.participant), already: true });
    }
    if (outcome.kind === 'full') {
      return res.status(409).json({ error: 'このインスタンスは満員です。' });
    }
    notifyParticipants(req, outcome.instanceId, {
      type: 'connect_participant_joined',
      instance_id: outcome.instanceId,
      user_id: req.user.id,
    }, req.user.id);
    res.json({ participant: participantPayload(outcome.participant), already: false });
  } catch (error) {
    errorResponse(res, error, 'join error');
  }
});

router.post({
  path: '/instances/:instanceId/leave',
  summary: 'インスタンスからの退出',
  auth: 'required',
}, ...auth, connectLeaveLimiter, async (req, res) => {
  try {
    // 退出と Memory 書き込みの競合を防ぐため、削除までをインスタンス単位で直列化する。
    const lockKey = String(normalizeConnectInstanceId(req.params.instanceId) || req.params.instanceId);
    const outcome = await runConnectInstanceSerialized(lockKey, async () => {
      const db = getDb(req);
      const instance = await getInstanceOrError(req);
      const realtime = req.app.locals.realtime;
      if (realtime?.leaveConnect) realtime.leaveConnect(req.user.id, instance.id);
      const removed = await db.deleteConnectParticipant(instance.id, req.user.id);
      req.app.locals.invalidateRealtimeMembership?.(`connect-participant:${instance.id}:${req.user.id}`);
      if (removed) {
        await db.updateConnectInstanceParticipantCount(instance.id);
        await transferConnectHostIfNeeded(db, instance.id, req.user.id);
      }
      return { removed, instanceId: instance.id };
    });
    if (outcome.removed) {
      notifyParticipants(req, outcome.instanceId, {
        type: 'connect_participant_left',
        instance_id: outcome.instanceId,
        user_id: req.user.id,
      }, req.user.id);
    }
    res.json({ removed: outcome.removed });
  } catch (error) {
    errorResponse(res, error, 'leave error');
  }
});

router.post({
  path: '/instances/:instanceId/invites',
  summary: 'インスタンスへの招待',
  auth: 'required',
}, ...auth, connectInviteLimiter, async (req, res) => {
  try {
    const db = getDb(req);
    const instance = await getInstanceOrError(req);
    await requireConnectHost(db, instance, req.user.id);
    if ((instance.type || 'public') !== 'invite') {
      return res.status(400).json({ error: '招待は招待制のインスタンスでのみ使えます。' });
    }
    const rawIds = Array.isArray(req.body?.user_ids) ? req.body.user_ids : (req.body?.user_id != null ? [req.body.user_id] : []);
    const userIds = collectUnique(rawIds, (value) => {
      const id = Number(value);
      return Number.isInteger(id) && id >= 0 ? id : null;
    }, config.limits?.callInviteMaxUsers ?? 50);
    if (!userIds) {
      return res.status(400).json({ error: '招待するユーザーが多すぎます。' });
    }
    if (userIds.length === 0) return res.status(400).json({ error: '招待するユーザーが正しくありません。' });
    const targetIds = userIds.filter((userId) => userId !== Number(req.user.id));
    const fetchedUsers = typeof db.getUsersByIds === 'function'
      ? await db.getUsersByIds(targetIds)
      : await Promise.all(targetIds.map((userId) => db.getUserById(userId)));
    const usersById = new Map((fetchedUsers || []).filter(Boolean).map((user) => [Number(user.id), user]));
    if (targetIds.some((userId) => !usersById.has(userId))) {
      return res.status(400).json({ error: '招待先のユーザーが見つかりません。' });
    }
    if ((await findBlockedTargetIds(db, req.user.id, targetIds)).size > 0) {
      return res.status(403).json({ error: '招待できないユーザーが含まれています。' });
    }
    const realtime = req.app.locals.realtime;
    // 招待中を含めた記録の総量を確認してから作る。参加と同じ直列化で競合を防ぐ。
    const totalCap = Number(config.limits?.connectMaxParticipantsTotal) || 1000;
    const outcome = await runConnectInstanceSerialized(String(instance.id), async () => {
      const existingFlags = await Promise.all(targetIds.map(async (userId) => (
        Boolean(await db.getConnectParticipant(instance.id, userId))
      )));
      const newIds = targetIds.filter((userId, index) => !existingFlags[index]);
      if (newIds.length > 0) {
        if (newIds.length > totalCap) return { limited: true };
        const probe = await db.listConnectParticipants(instance.id, {
          limit: 1,
          offset: totalCap - newIds.length,
        });
        if (probe.length > 0) return { limited: true };
      }
      await Promise.all(newIds.map((userId) => (
        db.createConnectParticipant({ instanceId: instance.id, userId, role: 'invited' })
      )));
      return { invited: newIds };
    });
    if (outcome.limited) {
      return res.status(409).json({ error: '招待できる人数の上限に達しました。' });
    }
    if (realtime?.sendToUser) {
      for (const userId of outcome.invited) {
        realtime.sendToUser(userId, { type: 'connect_invited', instance_id: instance.id, from_user_id: req.user.id });
      }
    }
    res.status(201).json({ invited: outcome.invited });
  } catch (error) {
    errorResponse(res, error, 'invite error');
  }
});

router.delete({
  path: '/instances/:instanceId/invites/:userId',
  summary: 'インスタンスへの招待の取り消し',
  auth: 'required',
}, ...auth, async (req, res) => {
  try {
    const db = getDb(req);
    const instance = await getInstanceOrError(req);
    await requireConnectHost(db, instance, req.user.id);
    const targetUserId = normalizeUserId(req.params.userId);
    if (targetUserId === null) return res.status(400).json({ error: 'ユーザーIDが正しくありません。' });
    const existing = await db.getConnectParticipant(instance.id, targetUserId);
    if (!existing || existing.role !== 'invited') return res.json({ removed: false });
    const removed = await db.deleteConnectParticipant(instance.id, targetUserId);
    req.app.locals.invalidateRealtimeMembership?.(`connect-participant:${instance.id}:${targetUserId}`);
    res.json({ removed });
  } catch (error) {
    errorResponse(res, error, 'invite delete error');
  }
});

router.delete({
  path: '/instances/:instanceId/participants/:userId',
  summary: '参加者の退出（ホストによる操作）',
  auth: 'required',
}, ...auth, async (req, res) => {
  try {
    const db = getDb(req);
    const instance = await getInstanceOrError(req);
    await requireConnectHost(db, instance, req.user.id);
    const targetUserId = normalizeUserId(req.params.userId);
    if (targetUserId === null) return res.status(400).json({ error: 'ユーザーIDが正しくありません。' });
    if (targetUserId === Number(req.user.id)) {
      return res.status(400).json({ error: 'ホスト自身はこの操作では退出させられません。' });
    }
    const realtime = req.app.locals.realtime;
    // 追放と Memory 書き込みの競合を防ぐため、削除までをインスタンス単位で直列化する。
    const lockKey = String(normalizeConnectInstanceId(req.params.instanceId) || req.params.instanceId);
    const removed = await runConnectInstanceSerialized(lockKey, async () => {
      if (realtime?.leaveConnect) realtime.leaveConnect(targetUserId, instance.id);
      const removed = await db.deleteConnectParticipant(instance.id, targetUserId);
      req.app.locals.invalidateRealtimeMembership?.(`connect-participant:${instance.id}:${targetUserId}`);
      if (removed) {
        await db.updateConnectInstanceParticipantCount(instance.id);
      }
      return removed;
    });
    if (removed) {
      if (realtime?.sendToUser) {
        realtime.sendToUser(targetUserId, { type: 'connect_participant_removed', instance_id: instance.id });
      }
      notifyParticipants(req, instance.id, {
        type: 'connect_participant_left',
        instance_id: instance.id,
        user_id: targetUserId,
      }, req.user.id);
    }
    res.json({ removed });
  } catch (error) {
    errorResponse(res, error, 'kick error');
  }
});

module.exports = router;
