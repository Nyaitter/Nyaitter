'use strict';

const {
	formatNyaitterId,
} = require('../../../../utils/nyaitterAddress');
const { normalizeBlockList } = require('../../../../utils/blockList');
const { parseJsonSafe, toIsoString } = require('./rowUtils');

function normalizeUserRow(row) {
	if (!row) return null;
	const id = Number(row.id);
	const rawBlock = parseJsonSafe(row.block, []);
	return {
		id,
		account_operation: row.account_operation || null,
		scid: row.scid || null,
		handle_id: row.handle_id || null,
		name: row.name || '',
		handle: row.handle || formatNyaitterId(id),
		nyaitter_address: row.nyaitter_address || null,
		auth_provider: row.auth_provider || 'local',
		provider_domain: row.provider_domain || null,
		external_id: row.external_id || null,
		external_profile: parseJsonSafe(row.external_profile, null),
		uuid: row.uuid || null,
		settings: parseJsonSafe(row.settings, {}),
		reward_badges: parseJsonSafe(row.reward_badges, []),
		bio: row.bio || '',
		me: row.me ?? row.bio ?? '',
		header_image: row.header_image || null,
		icon_data: row.icon_data || null,
		verify: Boolean(row.verify),
		admin: Boolean(row.admin),
		admin_request_excluded: Boolean(row.admin_request_excluded),
		freeze: row.freeze || null,
		shadow: Boolean(row.shadow),
		block: normalizeBlockList(rawBlock, id),
		age_estimate: row.age_estimate != null ? Number(row.age_estimate) : null,
		age_source: row.age_source || null,
		age_estimated_at: toIsoString(row.age_estimated_at),
		age_samples: Math.max(0, Number(row.age_samples) || 0),
		last_active_at: toIsoString(row.last_active_at),
		created_at: toIsoString(row.created_at),
	};
}

module.exports = { normalizeUserRow };
