'use strict';

const methods = {
	async getAccountAnalyticsPosts(userId, since, until, afterId, limit) {
		const { rows } = await this.pool.query(
			`SELECT p.id, p.created_at, m.impression_raw_count, p.like_count, p.star_count, p.repost_count, p.reply_count
			 FROM posts p JOIN post_impression_metrics m ON m.post_id=p.id WHERE p.user_id = $1 AND p.created_at >= $2 AND p.created_at <= $3
			   AND p.id > $4 AND p.scheduled_at IS NULL ORDER BY p.id LIMIT $5`,
			[userId, since, until, afterId, limit],
		);
		return rows;
	},

	async getAccountFollowers(userId, since) {
		const { rows: [history] } = await this.pool.query(
			`SELECT (SELECT day::text FROM follower_history_start) AS start,
			        (SELECT COUNT(*) FROM follows WHERE following_id = $1) AS total,
			        (SELECT json_agg(json_build_object('date', day, 'delta', delta))
			         FROM follower_daily_changes WHERE user_id = $1 AND day >= $2::date) AS changes`,
			[userId, since.slice(0, 10)],
		);
		return history;
	},

	async getSitemapEntries(limit) {
		const publicUser = `NOT COALESCE((u.settings ->> 'lock')::boolean, false)
			AND NOT COALESCE(u.shadow, false) AND COALESCE(u.freeze, '') = ''`;
		const [users, posts] = await Promise.all([
			this.pool.query(`SELECT u.id, u.handle_id FROM users u WHERE ${publicUser}
				ORDER BY u.created_at DESC NULLS LAST, u.id DESC LIMIT $1`, [limit]),
			this.pool.query(`SELECT p.id FROM posts p JOIN users u ON u.id = p.user_id WHERE ${publicUser}
				AND p.group_id IS NULL AND p.scheduled_at IS NULL AND NOT COALESCE(p.lock, false)
				AND NOT COALESCE(p.mask, false) AND COALESCE(p.age_rating, 0) <= 0
				AND COALESCE(p.post_options->>'visibility', 'public') = 'public'
				AND COALESCE(jsonb_array_length(p.post_options->'visibilityTargets'), 0) = 0
				ORDER BY p.created_at DESC, p.id DESC LIMIT $1`, [limit]),
		]);
		return { users: users.rows, posts: posts.rows };
	},
};

module.exports = { methods };
