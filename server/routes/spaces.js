'use strict';

const express = require('express');
const { requireAuth, optionalAuth } = require('../middleware/auth');
const config = require('../config');
const {
  normalizeSpaceId,
  normalizeSpaceVisibility,
  isSpaceOwner,
  canAccessSpace,
  isActiveGroupMember,
  requireSpaceOwner,
  stageSettingsOf,
} = require('../services/SpaceService');
const { invalidateUserBriefCache } = require('../utils/serialize');
const { hasBlockRelationship } = require('../utils/blockRelationship');
const { isAcceptableDesignatedImageValue, normalizeDesignatedImageValue } = require('../utils/designatedImage');

const api = require('../utils/ApiRegistry');

const router = api.createRouter({
  tag: 'spaces',
  basePath: '/spaces',
  description: 'ステージの公開範囲と参加状態を扱うAPI',
});

function getDb(req) {
  return req.app.locals.dbAdapter;
}

function errorResponse(res, error, contextMessage = 'server error') {
  if (error?.statusCode && error.statusCode < 500) {
    return res.status(error.statusCode).json({ error: error.message });
  }
  console.error(`[spaces] ${contextMessage}:`, error);
  return res.status(500).json({ error: '内部エラーが発生しました。' });
}

function spacePayload(space, { membership = null } = {}) {
  const rawOwnerId = space.ownerId ?? space.owner_id;
  return {
    id: String(space.id),
    owner_id: rawOwnerId === null || rawOwnerId === undefined ? null : Number(rawOwnerId),
    name: space.name || '',
    description: space.description || '',
    icon_data: space.iconData ?? space.icon_data ?? null,
    header_image: space.headerImage ?? space.header_image ?? null,
    visibility: space.visibility || 'public',
    group_id: space.groupId ?? space.group_id ?? null,
    member_count: Math.max(0, Number(space.memberCount ?? space.member_count) || 0),
    created_at: space.createdAt ?? space.created_at ?? null,
    updated_at: space.updatedAt ?? space.updated_at ?? null,
    ...(membership ? { membership } : {}),
  };
}

function membershipPayload(member) {
  if (!member) return null;
  return {
    space_id: String(member.spaceId ?? member.space_id),
    user_id: Number(member.userId ?? member.user_id),
    role: member.role || 'member',
    joined_at: member.joinedAt ?? member.joined_at ?? null,
  };
}

function channelPayload(channel) {
  return {
    id: String(channel.id),
    space_id: String(channel.spaceId ?? channel.space_id),
    name: channel.name || '',
    kind: channel.kind || 'text',
    sort_order: Math.max(0, Number(channel.sortOrder ?? channel.sort_order) || 0),
    created_at: channel.createdAt ?? channel.created_at ?? null,
  };
}




async function getSpaceOr404(req, res) {
  const spaceId = normalizeSpaceId(req.params.spaceId);
  if (!spaceId) {
    res.status(400).json({ error: 'スペースIDが正しくありません。' });
    return null;
  }
  const space = await getDb(req).getSpaceById(spaceId);
  if (!space) {
    res.status(404).json({ error: 'スペースが見つかりません。' });
    return null;
  }
  return space;
}

async function getStageOr404(req, res) {
  const space = await getSpaceOr404(req, res);
  if (!space) return null;
  if (!stageSettingsOf(space)) {
    res.status(404).json({ error: 'スペースが見つかりません。' });
    return null;
  }
  return space;
}

router.get({
  path: '/:spaceId',
  summary: 'スペース詳細の取得',
  auth: 'optional',
}, optionalAuth, async (req, res) => {
  try {
    const space = await getStageOr404(req, res);
    if (!space) return;
    const viewerId = req.user ? req.user.id : null;
    // 公開スペースはアクセス可否が確定しているため、参加状態とチャンネル一覧を重ねる。
    // 非公開では権限確認を通るまでチャンネルを取得しない。
    const channelsPromise = String(space.visibility || 'public') === 'public'
      ? getDb(req).listSpaceChannels(space.id)
      : null;
    channelsPromise?.catch(() => {});
    const membership = viewerId != null ? await getDb(req).getSpaceMember(space.id, viewerId) : null;
    const ownerId = space.ownerId ?? space.owner_id;
    if (viewerId != null && ownerId !== null && ownerId !== undefined && !isSpaceOwner(space, viewerId)
      && await hasBlockRelationship(getDb(req), viewerId, ownerId)) {
      return res.status(403).json({ error: 'このスペースにアクセスする権限がありません。' });
    }
    if (!await canAccessSpace(getDb(req), space, viewerId, membership)) {
      return res.status(403).json({ error: 'このスペースにアクセスする権限がありません。' });
    }
    const channels = channelsPromise ? await channelsPromise : await getDb(req).listSpaceChannels(space.id);
    res.json({ space: spacePayload(space, { membership: membershipPayload(membership) }), channels: channels.map(channelPayload) });
  } catch (error) {
    errorResponse(res, error, 'detail error');
  }
});

router.patch({
  path: '/:spaceId',
  summary: 'スペース情報の更新',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const space = await getStageOr404(req, res);
    if (!space) return;
    await requireSpaceOwner(getDb(req), space, req.user.id);

    const fields = {};
    if (req.body?.name !== undefined) {
      const name = String(req.body.name).trim();
      if (!name || name.length > config.limits.spaceNameLength) return res.status(400).json({ error: 'スペース名の長さが正しくありません。' });
      fields.name = name;
    }
    if (req.body?.description !== undefined) {
      fields.description = String(req.body.description || '');
      if (fields.description.length > config.limits.callDescriptionLength) return res.status(400).json({ error: 'スペースの説明の長さが正しくありません。' });
    }
    // 画像の差し替え時だけ検証する。保存済みの値はそのまま引き継げる。
    if (req.body?.iconData !== undefined) {
      if ((req.body.iconData !== null && typeof req.body.iconData !== 'string')
        || (normalizeDesignatedImageValue(req.body.iconData) !== normalizeDesignatedImageValue(space.iconData ?? space.icon_data ?? null)
          && !isAcceptableDesignatedImageValue(req.body.iconData, req.user.id))) {
        return res.status(400).json({ error: 'アイコンに指定できないファイルです。' });
      }
      fields.iconData = normalizeDesignatedImageValue(req.body.iconData);
    }
    if (req.body?.headerImage !== undefined) {
      if ((req.body.headerImage !== null && typeof req.body.headerImage !== 'string')
        || (normalizeDesignatedImageValue(req.body.headerImage) !== normalizeDesignatedImageValue(space.headerImage ?? space.header_image ?? null)
          && !isAcceptableDesignatedImageValue(req.body.headerImage, req.user.id))) {
        return res.status(400).json({ error: 'ヘッダー画像に指定できないファイルです。' });
      }
      fields.headerImage = normalizeDesignatedImageValue(req.body.headerImage);
    }
    if (req.body?.visibility !== undefined) {
      const visibility = normalizeSpaceVisibility(req.body.visibility);
      if (!visibility) return res.status(400).json({ error: 'スペースの公開範囲が正しくありません。' });
      fields.visibility = visibility;
    }
    const db = getDb(req);
    const hasExplicitFields = Object.keys(fields).length > 0;
    if (req.body?.group_id !== undefined || req.body?.groupId !== undefined) {
      const groupId = String(req.body.group_id ?? req.body.groupId ?? '').trim();
      if (!groupId) {
        fields.groupId = null;
      } else {
        const group = await db.getGroupById(groupId);
        if (!group) return res.status(400).json({ error: '対象のグループが見つかりません。' });
        if (!await isActiveGroupMember(db, group.id ?? group.groupId ?? groupId, req.user.id)) {
          return res.status(403).json({ error: 'このグループのメンバーのみ設定できます。' });
        }
        fields.groupId = group.id ?? group.groupId ?? groupId;
      }
    }
    if ((fields.visibility ?? space.visibility ?? 'public') === 'group') {
      const nextGroupId = fields.groupId ?? space.groupId ?? space.group_id ?? null;
      if (!nextGroupId) return res.status(400).json({ error: 'グループを選択してください。' });
      fields.groupId = nextGroupId;
    } else if (hasExplicitFields || req.body?.group_id !== undefined || req.body?.groupId !== undefined) {
      fields.groupId = null;
    }
    if (Object.keys(fields).length === 0) return res.status(400).json({ error: '更新する項目がありません。' });

    const updated = await db.updateSpace(space.id, fields);
    const visibilityChanged = fields.visibility !== undefined
      && fields.visibility !== (space.visibility ?? 'public');
    const groupChanged = fields.groupId !== undefined
      && String(fields.groupId ?? '') !== String(space.groupId ?? space.group_id ?? '');
    if (visibilityChanged || groupChanged) {
      await req.app.locals.calls?.refreshStage(space.id);
    }
    res.json({ space: spacePayload(updated) });
  } catch (error) {
    errorResponse(res, error, 'update error');
  }
});

router.post({
  path: '/:spaceId/leave',
  summary: 'スペースからの退出',
  auth: 'required',
}, requireAuth, async (req, res) => {
  try {
    const space = await getStageOr404(req, res);
    if (!space) return;
    const db = getDb(req);
    if (isSpaceOwner(space, req.user.id)) {
      return res.status(409).json({ error: 'オーナーは退出できません。先にスペースを削除してください。' });
    }
    const removed = await db.deleteSpaceMember(space.id, req.user.id);
    if (removed) await db.updateSpaceMemberCount(space.id);
    req.app.locals.invalidateRealtimeMembership?.(`space-member:${space.id}:${req.user.id}`);
    const realtime = req.app.locals.realtime;
    if (removed && realtime?.leaveAllSpaceVoice) realtime.leaveAllSpaceVoice(req.user.id, space.id);
    // 抜けたスピーカーは発言権だけ外す。公開ステージの聴取は塞がない。
    // ステージでなければ何もしない。スピーカーでなければ書き換えもない。
    if (removed) {
      try {
        await req.app.locals.calls?.updateStage(space.id, (stageSpace, settings) => {
          settings.speaker_ids = (settings.speaker_ids || []).map(Number)
            .filter((uid) => Number.isSafeInteger(uid) && uid > 0 && uid !== Number(req.user.id));
          return settings;
        });
      } catch (_) { /* ステージ設定が無い場合は何もしない */ }
    }
    if (removed) await req.app.locals.calls?.refreshStage(space.id);
    if (removed && realtime?.broadcastToSpace) {
      realtime.broadcastToSpace(space.id, getDb(req), { type: 'space_member_left', space_id: space.id, user_id: req.user.id });
    }
    invalidateUserBriefCache(req.user.id);
    res.json({ removed });
  } catch (error) {
    errorResponse(res, error, 'leave error');
  }
});

module.exports = router;
