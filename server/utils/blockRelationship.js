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

// 判定に要るのは id と block だけなので、射影取得があればそちらを使う。
// 一括取得が成功した場合、返らなかった ID は存在しないユーザーであり、
// 単件で取り直しても結果は変わらないため取り直さない。
async function fetchBlockUsers(db, ids) {
    for (const method of ['getUsersBlockListsByIds', 'getUsersByIds']) {
        if (typeof db?.[method] !== 'function') continue;
        try {
            const users = await db[method](ids);
            if (Array.isArray(users)) {
                return new Map(users.filter(Boolean).map((user) => [Number(user.id), user]));
            }
        } catch (_) {}
    }
    if (typeof db?.getUserById !== 'function') return new Map();
    const fetched = await Promise.all(ids.map((id) => db.getUserById(id)));
    return new Map(fetched.filter(Boolean).map((user) => [Number(user.id), user]));
}

/**
 * 二者のどちらか一方が他方をブロックしているかを返す。
 * ブロックの可視性・通知・DM制御は、すべてこの対称的な関係で判断する。
 */
async function hasBlockRelationship(db, firstUserId, secondUserId) {
    const firstId = normalizeUserId(firstUserId);
    const secondId = normalizeUserId(secondUserId);
    if (firstId == null || secondId == null || firstId === secondId) return false;

    const usersById = await fetchBlockUsers(db, [firstId, secondId]);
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

    const usersById = await fetchBlockUsers(db, [viewerId, ...targets]);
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
