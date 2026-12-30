const crypto = require('crypto');
const config = require('../config');
const { isDmKeyProved, isDmKeyGatePassed } = require('./dmKeyProof');

// 本文も添付も暗号化されたメッセージは、証明していないセッションでも参照できない。
// 平文を含むメッセージは、キーコードのゲートを通った接続にだけ届ける。
function dmMessageNeedsProofGate(message) {
  if (!config.dm.e2eEnabled) return false;
  if (!message?.e2e || message.content) return true;
  return (message.attachments || []).some((attachment) => !attachment?.e2e);
}

async function sessionKeyGatePassed(db, userId, sessionKey) {
  if (typeof sessionKey === 'string' && sessionKey.startsWith('bot:')) {
    const tokenId = sessionKey.slice('bot:'.length);
    const subject = `bot:${crypto.createHash('sha256').update(tokenId).digest('hex')}`;
    return isDmKeyGatePassed(db, userId, subject, { allowUnconfigured: true });
  }
  if (!sessionKey || sessionKey.startsWith('app-auth:')) {
    return isDmKeyGatePassed(db, userId, null, { allowUnconfigured: true });
  }
  return isDmKeyProved(db, userId, sessionKey);
}

function createDmSessionEventSender(realtime, event) {
  return realtime.createSessionEventSender?.(event)
    ?? ((userId, allowed) => realtime.sendToUserSessions(userId, allowed, event));
}

async function deliverDmEvent(db, realtime, userIds, event, message) {
  if (!realtime) return;
  if (!dmMessageNeedsProofGate(message)) {
    if (typeof realtime.sendToUsers === 'function') {
      realtime.sendToUsers(userIds, event);
    } else if (event.type === 'dm_message') {
      for (const userId of userIds) {
        realtime.publishDmMessage(userId, event.dm_id, message, event.sender || null);
      }
    } else {
      for (const userId of userIds) realtime.sendToUser(userId, event);
    }
    return;
  }
  if (typeof realtime.getSessionKeys !== 'function'
    || typeof realtime.sendToUserSessions !== 'function') {
    // セッション単位に絞れない配信先へは、平文を含むメッセージを送らない。
    console.warn('[dm] realtime delivery skipped: session filtering is unavailable');
    return;
  }
  const send = createDmSessionEventSender(realtime, event);
  await Promise.all(userIds.map(async (userId) => {
    const sessionKeys = realtime.getSessionKeys(userId);
    const allowed = new Set();
    await Promise.all(sessionKeys.map(async (sessionKey) => {
      try {
        if (await sessionKeyGatePassed(db, userId, sessionKey)) allowed.add(sessionKey);
      } catch (error) {
        console.warn('[dm] key proof check failed for realtime delivery:', error.message);
      }
    }));
    if (allowed.size > 0) send(userId, allowed);
  }));
}

module.exports = { createDmSessionEventSender, dmMessageNeedsProofGate, deliverDmEvent };
