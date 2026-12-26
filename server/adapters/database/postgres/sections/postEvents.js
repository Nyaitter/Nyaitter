'use strict';

const { toIsoString } = require('./rowUtils');

const methods = {
	async processPostCreatedEvent(event) {
		const postId = Number(event?.post_id ?? event?.payload?.postId);
		if (!Number.isSafeInteger(postId) || postId <= 0) return;
		const post = await this.getPostById(postId);
		if (!post) return;
		// 単発の UPDATE なので専用クライアントを確保せずプールに任せる。
		await this._adjustUserKeywordAffinitiesForTags(this.pool, post.userId, post.tags, 1);
		await this._adjustUserGenreAffinitiesForGenres(this.pool, post.userId, post.genres, 1);
	},

	async enqueuePostEvent(eventType, payload, { postId = null, availableAt = null, client = null } = {}) {
		const executor = client || this.pool;
		const result = await executor.query(
			`INSERT INTO post_events (event_type, post_id, payload, available_at)
			 VALUES ($1, $2, $3::jsonb, COALESCE($4, NOW()))
			 RETURNING *`,
			[String(eventType), postId == null ? null : Number(postId), JSON.stringify(payload || {}), availableAt],
		);
		return result.rows[0] || null;
	},

	async claimPostEvents(limit = 50, workerId = null) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		return this._withTransaction(async (client) => {
			const { rows } = await client.query(
				`WITH candidates AS (
					SELECT id FROM post_events
					WHERE (status = 'pending' AND available_at <= NOW())
					   OR (status = 'processing' AND locked_at < NOW() - INTERVAL '60 seconds')
					ORDER BY available_at ASC, id ASC
					FOR UPDATE SKIP LOCKED
					LIMIT $1
				)
				UPDATE post_events e
				SET status = 'processing', attempts = e.attempts + 1,
				    locked_at = NOW(), worker_id = $2
				FROM candidates c
				WHERE e.id = c.id
				RETURNING e.*`,
				[safeLimit, workerId == null ? null : String(workerId)],
			);
			return rows;
		});
	},

	async completePostEvent(eventId) {
		// post_events の ID は 2^53 を超えることがあるため、Number を経由すると
		// 別 ID に化けて更新が永久に届かなくなる。文字列のまま渡す。
		const id = String(eventId ?? '');
		if (!/^\d+$/.test(id)) return false;
		const result = await this.pool.query(
			`UPDATE post_events
			 SET status = 'completed', locked_at = NULL, processed_at = NOW(), last_error = NULL
			 WHERE id = $1 AND status = 'processing'`,
			[id],
		);
		return result.rowCount > 0;
	},

	async failPostEvent(eventId, error, retryAt = null) {
		const id = String(eventId ?? '');
		if (!/^\d+$/.test(id)) return false;
		const result = await this.pool.query(
			`UPDATE post_events
			 SET status = CASE WHEN $2::timestamptz IS NULL THEN 'failed' ELSE 'pending' END,
			     available_at = COALESCE($2::timestamptz, available_at), locked_at = NULL,
			     last_error = LEFT($3, 2000)
			 WHERE id = $1 AND status = 'processing'`,
			[id, toIsoString(retryAt), String(error?.message || error || 'Unknown error')],
		);
		return result.rowCount > 0;
	},
};

module.exports = { methods };
