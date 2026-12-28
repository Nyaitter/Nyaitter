'use strict';

const {
    normalizeBlockUserId,
} = require('./blockList');

function normalizeUserId(value) {
    return normalizeBlockUserId(value);
}

function parseSettings(settings) {
    let value = settings;
    while (typeof value === 'string') {
        try { value = JSON.parse(value); } catch (_) { return {}; }
    }
    return value && typeof value === 'object' ? value : {};
}

// インポスターは親と共同運用者の人格として扱い、ブロック判定では同一人物に含める。
function identityIdsOf(user) {
    const ids = new Set();
    const ownId = normalizeUserId(user?.id);
    if (ownId != null) ids.add(ownId);
    let source = parseSettings(user?.settings).imposter;
    if (typeof source === 'string') {
        try { source = JSON.parse(source); } catch (_) { source = null; }
    }
    const parentId = normalizeUserId(source?.parent_id ?? source?.parentId
        ?? user?.imposter_parent_id ?? user?.parentId);
    if (parentId != null) ids.add(parentId);
    const members = Array.isArray(source?.members) ? source.members : [];
    for (const member of members) {
        const memberId = normalizeUserId(member?.user_id ?? member?.userId);
        if (memberId != null) ids.add(memberId);
    }
    for (const memberId of Array.isArray(user?.imposter_member_ids) ? user.imposter_member_ids : []) {
        const normalized = normalizeUserId(memberId);
        if (normalized != null) ids.add(normalized);
    }
    return ids;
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
async function fetchBlockUsersOnce(db, ids) {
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

async function fetchBlockUsers(db, ids) {
    const usersById = await fetchBlockUsersOnce(db, ids);
    const extraIds = new Set();
    for (const user of usersById.values()) {
        for (const identityId of identityIdsOf(user)) {
            if (!usersById.has(identityId)) extraIds.add(identityId);
        }
    }
    if (extraIds.size === 0) return usersById;
    const extraUsers = await fetchBlockUsersOnce(db, [...extraIds]);
    for (const [id, user] of extraUsers) usersById.set(id, user);
    return usersById;
}

function hasBlockBetween(usersById, firstId, secondId) {
    const firstIds = identityIdsOf(usersById.get(firstId) || { id: firstId });
    const secondIds = identityIdsOf(usersById.get(secondId) || { id: secondId });
    for (const id of firstIds) if (secondIds.has(id)) return false;
    for (const id of firstIds) {
        const user = usersById.get(id);
        for (const targetId of secondIds) if (blocksUser(user, targetId)) return true;
    }
    for (const id of secondIds) {
        const user = usersById.get(id);
        for (const targetId of firstIds) if (blocksUser(user, targetId)) return true;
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

    const usersById = await fetchBlockUsers(db, [firstId, secondId]);
    return hasBlockBetween(usersById, firstId, secondId);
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
    const blocked = new Set();
    for (const targetId of targets) {
        if (hasBlockBetween(usersById, viewerId, targetId)) blocked.add(targetId);
    }
    return blocked;
}

async function identityIdsForUser(db, userId) {
    const id = normalizeUserId(userId);
    if (id == null) return new Set();
    const usersById = await fetchBlockUsersOnce(db, [id]);
    return identityIdsOf(usersById.get(id) || { id });
}

module.exports = {
    identityIdsForUser,
    normalizeUserId,
    identityIdsOf,
    blocksUser,
    hasBlockBetween,
    hasBlockRelationship,
    findBlockedTargetIds,
    fetchBlockUsers,
};
