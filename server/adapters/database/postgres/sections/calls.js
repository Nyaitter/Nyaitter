'use strict';

const methods = {
	// stage_settings は JSON.stringify された文字列で保存されるため、終了済み判定は文字列パターンで行う。
	async countNonEndedStagesByOwner(ownerId) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS count
			 FROM space_members sm
			 JOIN spaces s ON s.id = sm.space_id
			 WHERE sm.user_id = $1 AND sm.role = 'owner'
			   AND NOT (
			     s.stage_settings ~ '"version"\\s*:\\s*1'
			     AND s.stage_settings ~ '"status"\\s*:\\s*"ended"'
			   )`,
			[Number(ownerId)],
		);
		return Number(rows[0]?.count || 0);
	},
};

module.exports = { methods };
