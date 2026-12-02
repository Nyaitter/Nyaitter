const config = require('../config');

const PRESENCE_STATUSES = new Set(['online', 'afk', 'dnd', 'private']);

function normalizePresenceStatus(value) {
	return PRESENCE_STATUSES.has(value) ? value : 'online';
}

// 設定ステータスが「オンライン」のときだけ実プレゼンスで表示が切り替わる。
// それ以外は固定表示だが、切断中はオフライン表示に切り替わる。
// 対応不可では他人へステータステキストを返さず、非公開は他人にはオフラインとして返す。
async function getPresenceForUsers(db, realtime, viewerId, userIds) {
	const ids = [...new Set((userIds || [])
		.map(Number)
		.filter((id) => Number.isSafeInteger(id) && id > 0))].slice(0, 100);
	const result = {};
	if (ids.length === 0) return result;
	const users = await db.getUsersByIds(ids);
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
		if (viewerId != null && Number(viewerId) === id) {
			result[id] = { state: realState, real_state: realState, text, status };
		} else if (status === 'private') {
			result[id] = { state: 'offline' };
		} else if (status === 'dnd') {
			result[id] = { state: displayState };
		} else {
			result[id] = { state: displayState, text };
		}
	}
	return result;
}

module.exports = { getPresenceForUsers, normalizePresenceStatus };
