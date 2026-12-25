'use strict';

const crypto = require('crypto');
const config = require('../config');

const SESSION_TTL_MS = config.limits.guestCallSessionTtlMs;
const sessions = new Map();
const stageClientBans = new Map();
const MAX_GUEST_SESSIONS = 10000;

function guestClientBanKey(stageId, clientKey) {
    return crypto.createHash('sha256').update(`${stageId}\n${clientKey}`).digest('hex');
}

function banKey(stageId, clientKey) {
    return guestClientBanKey(stageId, clientKey);
}

function pruneBans(now = Date.now()) {
    for (const [key, expiresAt] of stageClientBans) {
        if (expiresAt <= now) stageClientBans.delete(key);
    }
}

function prune(now = Date.now()) {
    // 有効期間は全セッション共通のため、期限は挿入順に並ぶ。
    // 期限内のセッションに当たったら、それ以降は全て期限内として打ち切る。
    for (const [tokenHash, session] of sessions) {
        if (session.expiresAt > now) break;
        sessions.delete(tokenHash);
    }
}

function newGuestId() {
    return `guest:${crypto.randomUUID()}`;
}

function normalizeRole(role) {
    return role === 'host' ? 'host' : 'audience';
}

function createGuestCallSession(stageId, clientKey = null, { role = 'audience', guestId: providedGuestId = null } = {}) {
    prune();
    pruneBans();
    if (clientKey && stageClientBans.has(banKey(String(stageId), clientKey))) {
        throw Object.assign(new Error('このステージにはゲスト参加できません。'), { statusCode: 403 });
    }
    if (sessions.size >= MAX_GUEST_SESSIONS) {
        throw Object.assign(new Error('ゲスト参加が混み合っています。しばらく待ってから再度お試しください。'), { statusCode: 429 });
    }
    const token = crypto.randomBytes(32).toString('base64url');
    const guestId = typeof providedGuestId === 'string' && /^guest:[0-9a-f-]{36}$/i.test(providedGuestId)
        ? providedGuestId : newGuestId();
    const expiresAt = Date.now() + SESSION_TTL_MS;
    sessions.set(crypto.createHash('sha256').update(token).digest('hex'), {
        guestId, stageId: String(stageId), clientKey: clientKey || null, role: normalizeRole(role), expiresAt,
    });
    return { token, guestId, role: normalizeRole(role), expiresAt };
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

// 追放されたゲストは、同じ接続元から新しいセッションを作って戻れない。
// 成功時は永続化に使う接続元キーを返す。
function banGuestCallClient(stageId, guestId) {
    prune();
    let clientKey = null;
    for (const session of sessions.values()) {
        if (session.guestId === guestId && session.stageId === String(stageId)) {
            clientKey = session.clientKey;
            break;
        }
    }
    if (!clientKey) return false;
    pruneBans();
    if (stageClientBans.size >= MAX_GUEST_SESSIONS) {
        const oldest = stageClientBans.keys().next().value;
        if (oldest !== undefined) stageClientBans.delete(oldest);
    }
    const key = banKey(String(stageId), clientKey);
    stageClientBans.set(key, Date.now() + SESSION_TTL_MS);
    for (const [tokenHash, session] of sessions) {
        if (session.stageId === String(stageId) && session.clientKey === clientKey) {
            sessions.delete(tokenHash);
        }
    }
    return key;
}

module.exports = { createGuestCallSession, getGuestCallSession, revokeGuestCallSession, banGuestCallClient, guestClientBanKey, newGuestId, SESSION_TTL_MS };
