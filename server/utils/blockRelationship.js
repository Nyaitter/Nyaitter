'use strict';

const {
    normalizeBlockUserId,
} = require('./blockList');

function normalizeUserId(value) {
    return normalizeBlockUserId(value);
}

function blocksUser(user, targetUserId) {
    const targetId = normalizeUserId(targetUserId);
    if (targetId == null) return false;
    if (targetId === normalizeUserId(user?.id)) return false;
    if (!Array.isArray(user?.block)) return false;
    for (const value of user.block) {
        if (normalizeBlockUserId(value) === targetId) return true;
    }
    return false;
}

/**
 * 二者のどちらか一方が他方をブロックしているかを返す。
 * ブロックの可視性・通知・DM制御は、すべてこの対称的な関係で判断する。
 */
async function hasBlockRelationship(db, firstUserId, secondUserId) {
    const firstId = normalizeUserId(firstUserId);
    const secondId = normalizeUserId(secondUserId);
    if (firstId == null || secondId == null || firstId === secondId) return false;
    if (typeof db?.getUserById !== 'function') return false;

    let users = [];
    if (typeof db.getUsersByIds === 'function') {
        try {
            users = await db.getUsersByIds([firstId, secondId]);
        } catch (_) {}
    }
    const usersById = new Map((users || []).map((user) => [Number(user.id), user]));
    const missingIds = [firstId, secondId].filter((id) => !usersById.has(id));
    if (missingIds.length > 0) {
        const fetched = await Promise.all(missingIds.map((id) => db.getUserById(id)));
        for (const user of fetched.filter(Boolean)) usersById.set(Number(user.id), user);
    }
    const firstUser = usersById.get(firstId);
    const secondUser = usersById.get(secondId);
    return blocksUser(firstUser, secondId) || blocksUser(secondUser, firstId);
}

/**
 * userId とブロック関係にある targetIds の集合を返す。
 * 判定は hasBlockRelationship と同じで、ユーザー取得は1回にまとめる。
 */
async function findBlockedTargetIds(db, userId, targetIds) {
    const viewerId = normalizeUserId(userId);
    const targets = [...new Set((targetIds || [])
        .map(normalizeUserId)
        .filter((id) => id != null && id !== viewerId))];
    if (viewerId == null || targets.length === 0) return new Set();
    if (typeof db?.getUserById !== 'function') return new Set();

    let users = [];
    if (typeof db.getUsersByIds === 'function') {
        try {
            users = await db.getUsersByIds([viewerId, ...targets]);
        } catch (_) {}
    }
    const usersById = new Map((users || []).map((user) => [Number(user.id), user]));
    const missingIds = [viewerId, ...targets].filter((id) => !usersById.has(id));
    if (missingIds.length > 0) {
        const fetched = await Promise.all(missingIds.map((id) => db.getUserById(id)));
        for (const user of fetched.filter(Boolean)) usersById.set(Number(user.id), user);
    }
    const viewer = usersById.get(viewerId);
    const blocked = new Set();
    for (const targetId of targets) {
        if (blocksUser(viewer, targetId) || blocksUser(usersById.get(targetId), viewerId)) {
            blocked.add(targetId);
        }
    }
    return blocked;
}

module.exports = {
    normalizeUserId,
    blocksUser,
    hasBlockRelationship,
    findBlockedTargetIds,
};
