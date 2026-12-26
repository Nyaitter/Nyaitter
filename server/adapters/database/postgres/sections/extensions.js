'use strict';

const methods = {
	async findOperatorRewardBadges(query) {
		const { rows } = await this.pool.query(
			'SELECT id, name, summary, flavor FROM extension_badges WHERE id = $1 OR name = $1 ORDER BY (id = $1) DESC LIMIT 2', [query]);
		return rows;
	},

	async applyOperatorRewardBadge(row) {
		const { rowCount } = await this.pool.query(
			`INSERT INTO operator_reward_badge_actions (id, user_id, badge_id, operation, actor, award)
			 SELECT $1, u.id, $3, $4, $5, $6::jsonb FROM users u
			 WHERE u.id = $2 AND u.account_operation IS NULL AND u.reward_badges = $7::jsonb
			 AND date_trunc('milliseconds', u.created_at) IS NOT DISTINCT FROM $8::timestamptz FOR UPDATE`,
			[row.id, row.userId, row.badgeId, row.operation, row.actor, row.award == null ? null : JSON.stringify(row.award), JSON.stringify(row.expected), row.createdAt]);
		if (rowCount) this._invalidateUserCache(row.userId);
		return rowCount === 1;
	},

	async createExtensionBadge({ id, name, keyId, summary = '所定の条件を達成したユーザー', flavor = null }) {
		const { rows } = await this.pool.query(
			`INSERT INTO extension_badges (id, name, created_by, summary, flavor) VALUES ($1, $2, $3, $4, $5)
			 ON CONFLICT (id) DO UPDATE SET id = excluded.id
			 WHERE extension_badges.name = excluded.name AND extension_badges.summary = excluded.summary
			 AND extension_badges.flavor IS NOT DISTINCT FROM excluded.flavor
			 RETURNING id, name, summary, flavor`, [id, name, keyId, summary, flavor]);
		return rows[0] || null;
	},

	async grantExtensionBadge({ id, userId, keyId }) {
		const { rows } = await this.pool.query(
			`INSERT INTO extension_badge_grants (badge_id, user_id, granted_by)
			 SELECT b.id, u.id, $3 FROM extension_badges b, users u
			 WHERE b.id = $1 AND u.id = $2 AND u.account_operation IS NULL
			   AND NOT (u.reward_badges @> jsonb_build_array(jsonb_build_object('revoked_reward', b.id)))
			 FOR UPDATE OF u
			 ON CONFLICT (badge_id, user_id) DO UPDATE SET badge_id = excluded.badge_id
			 RETURNING badge_id`, [id, userId, keyId]);
		this._invalidateUserCache(userId);
		return Boolean(rows[0]);
	},

	async createExtensionLinkRequest(row) {
		await this.pool.query(
			`INSERT INTO extension_link_requests (id, user_id, provider, actor, access_token_id, expires_at)
			 VALUES ($1,$2,$3,$4,$5,$6)`,
			[row.id, row.user_id, row.provider, row.actor, row.access_token_id, row.expires_at]);
	},

	async getExtensionLinkRequest(id, userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM extension_link_requests WHERE id = $1 AND user_id = $2
			 AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP`, [id, userId]);
		return rows[0] || null;
	},

	async consumeExtensionLinkRequest(id, userId) {
		const { rowCount } = await this.pool.query(
			`UPDATE extension_link_requests SET consumed_at = CURRENT_TIMESTAMP WHERE id = $1 AND user_id = $2
			 AND consumed_at IS NULL AND expires_at > CURRENT_TIMESTAMP`, [id, userId]);
		return rowCount === 1;
	},

	async releaseExtensionLinkRequest(id, userId) {
		await this.pool.query(
			'UPDATE extension_link_requests SET consumed_at = NULL WHERE id = $1 AND user_id = $2',
			[id, userId]);
	},

	async getGithubContributorFlags(userIds, cutoff) {
		const { rows } = await this.pool.query(
			`SELECT DISTINCT p.user_id FROM user_auth_providers p JOIN github_contributor_checks c
			 ON c.actor_id = p.provider_user_id WHERE p.provider = 'github' AND COALESCE(p.provider_profile->>'githubApplication','true') <> 'false' AND p.user_id = ANY($1::int[])
			 AND c.eligible AND c.checked_at > $2`, [userIds, cutoff]);
		return rows.map(row => Number(row.user_id));
	},

	async getGithubContributorLinks(userId) {
		return (await this.pool.query(
			`SELECT p.provider_user_id AS "actorId", c.eligible, c.checked_at AS "checkedAt", c.retry_after AS "retryAfter"
			 FROM user_auth_providers p LEFT JOIN github_contributor_checks c ON c.actor_id = p.provider_user_id
			 WHERE p.provider = 'github' AND COALESCE(p.provider_profile->>'githubApplication','true') <> 'false' AND p.user_id = $1`, [userId])).rows;
	},

	async getDueGithubContributor(cutoff, now) {
		return (await this.pool.query(
			`SELECT p.provider_user_id AS "actorId", p.user_id AS "userId"
			 FROM user_auth_providers p LEFT JOIN github_contributor_checks c ON c.actor_id = p.provider_user_id
			 WHERE p.provider = 'github' AND COALESCE(p.provider_profile->>'githubApplication','true') <> 'false' AND p.provider_user_id ~ '^[1-9][0-9]{0,19}$'
			 AND COALESCE(c.retry_after, 0) <= $2 AND COALESCE(c.checked_at, 0) <= $1
			 ORDER BY c.checked_at NULLS FIRST, p.id LIMIT 1`, [cutoff, now])).rows[0] || null;
	},

	async claimGithubContributorCheck(actorId, now, cutoff, lease) {
		const { rowCount } = await this.pool.query(
			`INSERT INTO github_contributor_checks(actor_id, retry_after) VALUES($1,$2)
			 ON CONFLICT(actor_id) DO UPDATE SET retry_after = EXCLUDED.retry_after
			 WHERE github_contributor_checks.retry_after <= $3
			 AND COALESCE(github_contributor_checks.checked_at, 0) <= $4`,
			[actorId, lease, now, cutoff]);
		return rowCount ? lease : null;
	},

	async finishGithubContributorCheck(actorId, lease, eligible, now) {
		await this.pool.query(`UPDATE github_contributor_checks SET eligible=$3, checked_at=$4, retry_after=0
			WHERE actor_id=$1 AND retry_after=$2`, [actorId, lease, eligible, now]);
	},
};

module.exports = { methods };
