'use strict';

const crypto = require('crypto');

// プッシュ通知から通話の参加前画面へ渡す引き継ぎに署名を付ける。
// 鍵は環境変数で固定でき、未指定時はプロセスごとの乱数を使う。
// 複数プロセス・冷間起動で検証が通るよう、本番では NYAITTER_PUSH_HANDOFF_SECRET を設定する。
const handoffSecret = process.env.NYAITTER_PUSH_HANDOFF_SECRET
  || crypto.randomBytes(32).toString('base64url');

const HANDOFF_PREFIX = 'ph1.';
const HANDOFF_TTL_MS = 10 * 60 * 1000;
const MAX_HANDOFF_LENGTH = 1024;
const HANDOFF_TYPES = new Set(['dm_call', 'group_call']);

function sign(payload) {
  return crypto.createHmac('sha256', handoffSecret)
    .update(`${HANDOFF_PREFIX}${payload}`)
    .digest('base64url');
}

function createPushHandoff({ userId, notificationId = null, dmId, type }, ttlMs = HANDOFF_TTL_MS) {
  if (!Number.isInteger(Number(userId)) || Number(userId) < 0) return null;
  if (typeof dmId !== 'string' || !dmId || !HANDOFF_TYPES.has(type)) return null;
  const payload = Buffer.from(JSON.stringify({
    u: Number(userId),
    n: notificationId == null ? null : String(notificationId),
    d: dmId,
    t: type,
    exp: Date.now() + ttlMs,
  }), 'utf8').toString('base64url');
  return `${HANDOFF_PREFIX}${payload}.${sign(payload)}`;
}

function verifyPushHandoff(token, { userId } = {}) {
  if (typeof token !== 'string' || token.length > MAX_HANDOFF_LENGTH
    || !token.startsWith(HANDOFF_PREFIX)) return null;
  const body = token.slice(HANDOFF_PREFIX.length);
  const separator = body.lastIndexOf('.');
  if (separator <= 0) return null;
  const payload = body.slice(0, separator);
  const signature = body.slice(separator + 1);
  const expected = sign(payload);
  if (signature.length !== expected.length
    || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return null;
  }
  let parsed;
  try {
    parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
  } catch (_) {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (Number(parsed.u) !== Number(userId)) return null;
  if (!Number.isInteger(parsed.exp) || Date.now() > parsed.exp) return null;
  if (!HANDOFF_TYPES.has(parsed.t)) return null;
  if (typeof parsed.d !== 'string' || !parsed.d) return null;
  return {
    userId: Number(parsed.u),
    notificationId: parsed.n ?? null,
    dmId: parsed.d,
    type: parsed.t,
    expiresAt: parsed.exp,
  };
}

module.exports = {
  createPushHandoff,
  verifyPushHandoff,
  HANDOFF_TTL_MS,
};
