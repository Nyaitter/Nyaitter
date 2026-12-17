const config = require('../config');
const { findBlockedTargetIds } = require('../utils/blockRelationship');
const { getFollowRelationshipSnapshot } = require('../utils/postVisibility');

const PRESENCE_STATUSES = new Set(['online', 'afk', 'dnd', 'private']);

function normalizePresenceStatus(value) {
	return PRESENCE_STATUSES.has(value) ? value : 'online';
}

// 設定ステータスが「オンライン」のときだけ実プレゼンスで表示が切り替わる。
// それ以外は固定表示だが、切断中はオフライン表示に切り替わる。
// 非公開とブロック関係のある相手はオフラインとして返す。本人にも他人と同じ表示を返す。
async function getPresenceForUsers(db, realtime, userIds, viewerId = null) {
	const ids = [...new Set((userIds || [])
		.map(Number)
		.filter((id) => Number.isSafeInteger(id) && id > 0))];
	const result = {};
	if (ids.length === 0) return result;
	const [users, blockedIds, followSnapshot] = await Promise.all([
		typeof db.getUsersPresenceByIds === 'function'
			? db.getUsersPresenceByIds(ids)
			: db.getUsersByIds(ids),
		viewerId == null ? new Set() : findBlockedTargetIds(db, viewerId, ids),
		viewerId == null ? { followingIds: [] } : getFollowRelationshipSnapshot(db, viewerId, ids),
	]);
	const followingIds = new Set([...(followSnapshot?.followingIds || [])].map(Number));
	const byId = new Map((users || []).map((user) => [Number(user.id), user]));
	const states = typeof realtime?.getPresenceStates === 'function'
		? realtime.getPresenceStates(ids, config.presence.afkThresholdMs)
		: new Map();
	for (const id of ids) {
		const user = byId.get(id);
		if (!user) continue;
		const settings = user.settings || {};
		const status = normalizePresenceStatus(settings.presence_status);
		const realState = states.get(id) || 'offline';
		const text = typeof settings.presence_text === 'string' ? settings.presence_text : '';
		let displayState;
		if (realState === 'offline') displayState = 'offline';
		else if (status === 'online') displayState = realState;
		else displayState = status;
		if (status === 'private' || blockedIds.has(id)) {
			result[id] = { state: 'offline' };
		} else if ((user.lock === true || settings.lock === true)
			&& (viewerId == null || Number(viewerId) !== id) && !followingIds.has(id)) {
			result[id] = { state: 'offline' };
		} else {
			result[id] = { state: displayState, text };
		}
	}
	return result;
}

module.exports = { getPresenceForUsers, normalizePresenceStatus };
