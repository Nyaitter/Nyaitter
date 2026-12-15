'use strict';

const crypto = require('crypto');

// プッシュ通知から通話の参加前画面へ渡す引き継ぎに署名を付ける。
// 鍵は環境変数で固定でき、未指定時はプロセスごとの乱数を使う。
// 複数プロセス・冷間起動で検証が通るよう、本番では NYAITTER_PUSH_HANDOFF_SECRET を設定する。
const handoffSecret = process.env.NYAITTER_PUSH_HANDOFF_SECRET
  || crypto.randomBytes(32).toString('base64url');

const HANDOFF_TTL_MS = 10 * 60 * 1000;
const MAX_SIGNATURE_LENGTH = 128;
const HANDOFF_TYPES = new Set(['dm_call', 'group_call']);

function normalizeHandoff({ userId, notificationId = null, dmId, type, exp }) {
  const user = Number(userId);
  if (!Number.isInteger(user) || user < 0) return null;
  if (typeof dmId !== 'string' || !dmId || !HANDOFF_TYPES.has(type)) return null;
  const expires = Number(exp);
  if (!Number.isInteger(expires)) return null;
  return {
    userId: user,
    notificationId: notificationId == null ? null : String(notificationId),
    dmId,
    type,
    exp: expires,
  };
}

function signFields(handoff) {
  return crypto.createHmac('sha256', handoffSecret)
    .update([
      handoff.userId,
      handoff.notificationId ?? '',
      handoff.dmId,
      handoff.type,
      handoff.exp,
    ].join('|'))
    .digest('base64url');
}

function signPushHandoff({ userId, notificationId = null, dmId, type }, ttlMs = HANDOFF_TTL_MS) {
  const handoff = normalizeHandoff({
    userId, notificationId, dmId, type, exp: Date.now() + ttlMs,
  });
  if (!handoff) return null;
  return { signature: signFields(handoff), exp: handoff.exp };
}

function verifyPushHandoff({ userId, notificationId = null, dmId, type, exp, signature }) {
  if (typeof signature !== 'string' || !signature
    || signature.length > MAX_SIGNATURE_LENGTH) return null;
  const handoff = normalizeHandoff({ userId, notificationId, dmId, type, exp });
  if (!handoff) return null;
  if (Date.now() > handoff.exp) return null;
  const expected = signFields(handoff);
  if (signature.length !== expected.length
    || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return null;
  }
  return {
    userId: handoff.userId,
    notificationId: handoff.notificationId,
    dmId: handoff.dmId,
    type: handoff.type,
    expiresAt: handoff.exp,
  };
}

module.exports = {
  signPushHandoff,
  verifyPushHandoff,
  HANDOFF_TTL_MS,
};
