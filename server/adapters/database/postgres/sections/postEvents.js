'use strict';

const { toIsoString } = require('./rowUtils');

// 待機中のイベントが追加されたことを受信側へ知らせるチャンネル。
const POST_EVENTS_CHANNEL = 'nyaitter_post_events';
const CLAIM_SQL = `WITH pending_candidates AS (
		SELECT id, 0 AS priority FROM post_events
		WHERE status = 'pending' AND available_at <= NOW()
		ORDER BY available_at ASC, id ASC
		LIMIT $1
		FOR UPDATE SKIP LOCKED
	), stale_candidates AS (
		SELECT id, 1 AS priority FROM post_events
		WHERE status = 'processing' AND locked_at < NOW() - INTERVAL '60 seconds'
		ORDER BY locked_at ASC, id ASC
		LIMIT $1
		FOR UPDATE SKIP LOCKED
	), candidates AS (
		SELECT id, priority FROM pending_candidates
		UNION ALL
		SELECT id, priority FROM stale_candidates
	), limited AS (
		SELECT id FROM candidates
		ORDER BY priority ASC, id ASC
		LIMIT $1
	)
	UPDATE post_events e
	SET status = 'processing', attempts = e.attempts + 1,
	    locked_at = NOW(), worker_id = $2
	FROM limited c
	WHERE e.id = c.id
	RETURNING e.*`;

const methods = {
	async processPostCreatedEvent(event) {
		const postId = Number(event?.post_id ?? event?.payload?.postId);
		if (!Number.isSafeInteger(postId) || postId <= 0) return;
		const eventId = String(event?.id ?? '');
		const hasEventId = /^\d+$/.test(eventId);
		const apply = async (client) => {
			// 完了への更新を親和度の加算と同じトランザクションで行う。
			// 途中で失敗して再試行された場合も、加算はイベントごとに一度だけになる。
			if (hasEventId) {
				const completed = await client.query(
					`UPDATE post_events
					 SET status = 'completed', locked_at = NULL, processed_at = NOW(), last_error = NULL
					 WHERE id = $1 AND status = 'processing'`,
					[eventId],
				);
				if (completed.rowCount === 0) return;
			}
			const post = await this.getPostById(postId);
			if (!post) return;
			await this._adjustUserKeywordAffinitiesForTags(client, post.userId, post.tags, 1);
			await this._adjustUserGenreAffinitiesForGenres(client, post.userId, post.genres, 1);
			return post.userId;
		};
		if (hasEventId) {
			const userId = await this._withTransaction(apply);
			if (userId != null) this._invalidateAffinityCaches(userId);
			// 完了の更新まで済ませたので、呼び出し側の完了処理は省く。
			return { postEventCompleted: true };
		}
		const userId = await apply(this.pool);
		if (userId != null) this._invalidateAffinityCaches(userId);
	},

	async enqueuePostEvent(eventType, payload, { postId = null, availableAt = null, client = null } = {}) {
		const executor = client || this.pool;
		const result = await executor.query(
			`INSERT INTO post_events (event_type, post_id, payload, available_at)
			 VALUES ($1, $2, $3::jsonb, COALESCE($4, NOW()))
			 RETURNING *`,
			[String(eventType), postId == null ? null : Number(postId), JSON.stringify(payload || {}), availableAt],
		);
		// 待機イベントの取得は通知で即起こす。トランザクション内なら COMMIT 時に届く。
		await executor.query('SELECT pg_notify($1, \'\')', [POST_EVENTS_CHANNEL]);
		return result.rows[0] || null;
	},

	async claimPostEvents(limit = 50, workerId = null) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		return this._withTransaction(async (client) => {
			const { rows } = await client.query(CLAIM_SQL, [safeLimit, workerId == null ? null : String(workerId)]);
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

module.exports = { methods, POST_EVENTS_CHANNEL };
