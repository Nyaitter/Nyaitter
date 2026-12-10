'use strict';

const crypto = require('crypto');
const config = require('../config');

const SESSION_TTL_MS = config.limits.guestCallSessionTtlMs;
const sessions = new Map();
const MAX_GUEST_SESSIONS = 10000;

function prune(now = Date.now()) {
    // 有効期間は全セッション共通のため、期限は挿入順に並ぶ。
    // 期限内のセッションに当たったら、それ以降は全て期限内として打ち切る。
    for (const [tokenHash, session] of sessions) {
        if (session.expiresAt > now) break;
        sessions.delete(tokenHash);
    }
}

function createGuestCallSession(stageId) {
    prune();
    if (sessions.size >= MAX_GUEST_SESSIONS) {
        throw Object.assign(new Error('ゲスト参加が混み合っています。しばらく待ってから再度お試しください。'), { statusCode: 429 });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const guestId = `guest:${crypto.randomUUID()}`;
    const expiresAt = Date.now() + SESSION_TTL_MS;
    sessions.set(crypto.createHash('sha256').update(token).digest('hex'), { guestId, stageId: String(stageId), expiresAt });
    return { token, guestId, expiresAt };
}

function getGuestCallSession(token) {
    if (!token) return null;
    prune();
    const session = sessions.get(crypto.createHash('sha256').update(String(token)).digest('hex'));
    return session && session.expiresAt > Date.now() ? session : null;
}

function revokeGuestCallSession(token) {
    if (token) sessions.delete(crypto.createHash('sha256').update(String(token)).digest('hex'));
}

module.exports = { createGuestCallSession, getGuestCallSession, revokeGuestCallSession, SESSION_TTL_MS };
