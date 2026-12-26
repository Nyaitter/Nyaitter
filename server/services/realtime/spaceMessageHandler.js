'use strict';

const { normalizeSpaceId, isActiveGroupMember } = require('../SpaceService');
const { hasBlockRelationship } = require('../../utils/blockRelationship');

// スペースのテキスト購読とボイス通話のシグナリングを WebSocket 上で処理する。
// メンバー権限は DB で確認する（メモリ上の在室状態だけを信用しない）。
function createSpaceMessageHandler({ getDb, realtimeConnections, cachedLookup }) {
  return async function handleRealtimeSpaceMessage(webSocket, userId, message) {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('space:')) return;
    const db = getDb();
    if (!db) return;
    const spaceId = normalizeSpaceId(message.spaceId);
    if (!spaceId) return;

    const sendSpaceError = (errorMessage) => {
      if (webSocket.readyState === 1) webSocket.send(JSON.stringify({ type: 'space:error', message: errorMessage }));
    };
    const [membership, space] = await Promise.all([
      cachedLookup(`space-member:${spaceId}:${userId}`, () => db.getSpaceMember(spaceId, userId).catch(() => null)),
      cachedLookup(`space:${spaceId}`, () => db.getSpaceById(spaceId).catch(() => null)),
    ]);
    if (!space) return sendSpaceError('スペースが見つかりません。');
    if (!membership && Number(space.ownerId ?? space.owner_id) !== Number(userId)) return sendSpaceError('このスペースに参加している必要があります。');
    // グループ公開のスペースは、参加行が残っていても現行のグループ資格を要求する。
    // 退出だけは禁止後も行えるようにする。
    const isLeave = message.type === 'space:unsubscribe' || message.type === 'space:leave_voice';
    if (!isLeave && String(space.visibility || 'public') === 'group') {
      const groupMember = await cachedLookup(`space-group-member:${spaceId}:${userId}`,
        () => isActiveGroupMember(db, space.groupId ?? space.group_id, userId).catch(() => false));
      if (!groupMember) return sendSpaceError('このスペースにアクセスする権限がありません。');
    }

    const blockedWith = (otherId) => {
      const a = Math.min(Number(userId), Number(otherId));
      const b = Math.max(Number(userId), Number(otherId));
      return cachedLookup(`connect-block:${a}:${b}`, () => hasBlockRelationship(db, userId, otherId).catch(() => false));
    };
    // 退出だけはブロック後も行えるようにする。
    if (!isLeave && Number(space.ownerId ?? space.owner_id) !== Number(userId)
      && await blockedWith(space.ownerId ?? space.owner_id)) {
      return sendSpaceError('このスペースに参加している必要があります。');
    }

    if (message.type === 'space:subscribe') {
      realtimeConnections.subscribeToSpace(userId, spaceId);
      return;
    }

    if (message.type === 'space:unsubscribe') {
      realtimeConnections.unsubscribeFromSpace(userId, spaceId);
      return;
    }

    if (message.type === 'space:join_voice') {
      const channelId = normalizeSpaceId(message.channelId);
      if (!channelId) return;
      const channel = await db.getSpaceChannel(channelId).catch(() => null);
      if (!channel || String(channel.spaceId ?? channel.space_id) !== spaceId || (channel.kind || 'text') !== 'voice') return sendSpaceError('ボイスチャンネルが見つかりません。');
      const roster = realtimeConnections.joinSpaceVoice(userId, spaceId, channelId, webSocket, {
        muted: Boolean(message.muted),
        deafened: Boolean(message.deafened),
      });
      webSocket.send(JSON.stringify({ type: 'space_voice_roster', space_id: spaceId, channel_id: channelId, roster }));
      return;
    }

    if (message.type === 'space:leave_voice') {
      const channelId = normalizeSpaceId(message.channelId);
      if (!channelId) return;
      const roster = realtimeConnections.leaveSpaceVoice(userId, spaceId, channelId);
      webSocket.send(JSON.stringify({ type: 'space_voice_roster', space_id: spaceId, channel_id: channelId, roster }));
      return;
    }

    if (message.type === 'space:voice_state') {
      const channelId = normalizeSpaceId(message.channelId);
      if (!channelId) return;
      realtimeConnections.updateSpaceVoiceState(userId, spaceId, channelId, {
        muted: message.muted === undefined ? undefined : Boolean(message.muted),
        deafened: message.deafened === undefined ? undefined : Boolean(message.deafened),
      });
      return;
    }

    if (message.type === 'space:signal') {
      const channelId = normalizeSpaceId(message.channelId);
      const toUserId = Number(message.toUserId);
      if (!channelId || !Number.isInteger(toUserId) || !message.data) return;
      if (await blockedWith(toUserId)) return sendSpaceError('接続先の参加者が見つかりません。');
      realtimeConnections.relaySpaceSignal(userId, spaceId, channelId, toUserId, message.data);
      return;
    }
  };
}

module.exports = { createSpaceMessageHandler };
