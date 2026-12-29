'use strict';

const { rewardBadgeNotification } = require('../../../../utils/rewardBadgeNotification');
const { normalizeTarget, normalizeNotificationActors, mergeNotificationActors } = require('../../../../utils/notification');
const { parseJsonSafe, toIsoString } = require('./rowUtils');
const { postRowColumns, normalizePostRow } = require('./postRows');
const { normalizeUserRow } = require('./userRows');

const authorColumns = [
	'id', 'name', 'scid', 'handle', 'handle_id', 'icon_data', 'bio', 'header_image',
	'verify', 'admin', 'settings', 'reward_badges', 'block', 'created_at', 'shadow',
];
const senderColumns = [...authorColumns, 'auth_provider', 'external_id'];
const senderSelect = senderColumns.map((key) => `u.${key} AS from_user_${key}`).join(', ');
const authorSelect = authorColumns.map((key) => `a.${key} AS author_${key}`).join(', ');

const methods = {
	async getRewardBadgeNotificationEpoch() {
		const { rows } = await this.pool.query('SELECT started_at FROM reward_badge_notification_epoch WHERE id = 1');
		return rows[0]?.started_at;
	},

	async recordTenureBadgeNotification(userId, badge) {
		const event = rewardBadgeNotification(userId, badge);
		const { rows } = await this.pool.query(
			`WITH recorded AS (
				SELECT 1 FROM reward_tenure_notification_progress
				WHERE user_id = $1 AND months >= $2
			), earned AS (
				INSERT INTO reward_tenure_notification_progress(user_id, months)
				SELECT u.id, $2 FROM users u WHERE u.id = $1
				AND NOT EXISTS (SELECT 1 FROM recorded)
				AND NOT (u.reward_badges @> '[{"revoked_reward":"reward:months_with_nyaitter"}]'::jsonb)
				FOR UPDATE
				ON CONFLICT(user_id) DO UPDATE SET months = EXCLUDED.months
				WHERE reward_tenure_notification_progress.months < EXCLUDED.months RETURNING user_id
			), notified AS (
				INSERT INTO notifications(user_id, type, message, target)
				SELECT user_id, 'badge_earned', $3, $4::jsonb FROM earned
			)
			SELECT EXISTS (SELECT 1 FROM recorded) OR EXISTS (SELECT 1 FROM earned) AS recorded`,
			[Number(userId), badge.months, event.message, JSON.stringify(event.target)]);
		return rows[0].recorded;
	},

	async createNotification(notificationData) {
		return this._createNotificationWithClient(this.pool, notificationData);
	},

	// 通知を1件作る。queryable が pool なら従来どおりの単発書き込み、
	// トランザクション中の client ならそのトランザクション内で書く。
	async _createNotificationWithClient(queryable, notificationData) {
		const target = normalizeTarget(notificationData.target, {
			postId: notificationData.postId,
			open: notificationData.open,
		});
		const now = notificationData.createdAt ? toIsoString(notificationData.createdAt) : new Date().toISOString();
		const hasExplicitId = notificationData.id != null && Number.isSafeInteger(Number(notificationData.id)) && Number(notificationData.id) > 0;
		const userId = Number(notificationData.userId);
		const type = String(notificationData.type);
		const fromUserId = notificationData.fromUserId != null ? Number(notificationData.fromUserId) : null;
		const postId = target?.kind === 'post' ? Number(target.id) : (notificationData.postId != null ? Number(notificationData.postId) : null);

		const mapRow = (row) => ({
			id: Number(row.id),
			userId: Number(row.user_id),
			user_id: Number(row.user_id),
			type: row.type,
			fromUserId: row.from_user_id != null ? Number(row.from_user_id) : null,
			from_user_id: row.from_user_id != null ? Number(row.from_user_id) : null,
			postId: row.post_id != null ? Number(row.post_id) : null,
			post_id: row.post_id != null ? Number(row.post_id) : null,
			target: parseJsonSafe(row.target, null),
			actors: normalizeNotificationActors(row.actors),
			actorCount: row.actor_count != null ? Number(row.actor_count) : null,
			actor_count: row.actor_count != null ? Number(row.actor_count) : null,
			message: row.message || null,
			read: Boolean(row.read),
			clicked: Boolean(row.clicked),
			createdAt: toIsoString(row.created_at),
			created_at: toIsoString(row.created_at),
		});

		// いいね通知は同じポストへの既存の行に集約する。
		if (!hasExplicitId && type === 'like' && postId != null && fromUserId != null) {
			const { rows: existingRows } = await queryable.query(
				`SELECT * FROM notifications
				 WHERE user_id = $1 AND type = 'like' AND post_id = $2
				 ORDER BY created_at DESC, id DESC
				 LIMIT 1`,
				[userId, postId],
			);
			const existing = existingRows[0];
			if (existing) {
				const previousActors = normalizeNotificationActors(existing.actors);
				const previousCount = existing.actor_count != null
					? Number(existing.actor_count)
					: (previousActors.length || (existing.from_user_id != null ? 1 : 0));
				const merged = mergeNotificationActors(
					previousActors.length ? previousActors : (existing.from_user_id != null ? [Number(existing.from_user_id)] : []),
					previousCount,
					fromUserId,
				);
				const { rows } = await queryable.query(
					`UPDATE notifications
					 SET from_user_id = $2, actors = $3::jsonb, actor_count = $4,
					     read = false, clicked = false, created_at = $5
					 WHERE id = $1
					 RETURNING *`,
					[Number(existing.id), fromUserId, JSON.stringify(merged.actors), merged.actorCount, now],
				);
				return rows[0] ? mapRow(rows[0]) : null;
			}
		}

		let actors = null;
		let actorCount = null;
		if (notificationData.actors != null || notificationData.actorCount != null || notificationData.actor_count != null) {
			actors = normalizeNotificationActors(notificationData.actors);
			actorCount = Number(notificationData.actorCount ?? notificationData.actor_count);
			if (!Number.isInteger(actorCount) || actorCount < actors.length) actorCount = actors.length;
		} else if (type === 'like' && fromUserId != null) {
			actors = [fromUserId];
			actorCount = 1;
		}

		const values = [
			userId,
			type,
			fromUserId,
			postId,
			target ? JSON.stringify(target) : null,
			typeof notificationData.message === 'string' ? notificationData.message : null,
			now,
			actors ? JSON.stringify(actors) : null,
			actorCount,
		];

		const insertQuery = hasExplicitId
			? `INSERT INTO notifications
				 (id, user_id, type, from_user_id, post_id, target, message, read, clicked, created_at, actors, actor_count)
				 VALUES ($10, $1, $2, $3, $4, $5::jsonb, $6, false, false, $7, $8::jsonb, $9)
			   RETURNING *`
			: `INSERT INTO notifications
				 (user_id, type, from_user_id, post_id, target, message, read, clicked, created_at, actors, actor_count)
				 VALUES ($1, $2, $3, $4, $5::jsonb, $6, false, false, $7, $8::jsonb, $9)
			   RETURNING *`;

		if (hasExplicitId) {
			values.push(Number(notificationData.id));
		}

		const { rows } = await queryable.query(insertQuery, values);
		const row = rows[0];
		if (!row) return null;
		return mapRow(row);
	},

	// 通知をまとめて1トランザクションで作る。件ごとの失敗はその件だけを
	// 落とし、残りは作る。like の集約も同一トランザクション内で行う。
	// 対応しないアダプタではサービス側が従来の1件ずつの作成に後退する。
	async createNotifications(notificationDataList) {
		const items = Array.isArray(notificationDataList) ? notificationDataList : [];
		if (items.length === 0) return [];
		return this._withTransaction(async (client) => {
			const results = [];
			for (let index = 0; index < items.length; index += 1) {
				const savepoint = `r102_n${index}`;
				await client.query(`SAVEPOINT ${savepoint}`);
				try {
					results.push(await this._createNotificationWithClient(client, items[index]));
				} catch (error) {
					try {
						await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
						await client.query(`RELEASE SAVEPOINT ${savepoint}`);
					} catch (_) {
						throw error;
					}
					results.push(null);
					continue;
				}
				// 成功した分の SAVEPOINT は COMMIT 時にまとめて解放される。
			}
			return results;
		});
	},

	async getNotifications(userId, limit = 50, offset = 0, filters = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const values = [Number(userId)];
		// ミュートした相手起因の通知は表示しない。
		let where = 'n.user_id = $1 AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = $1 AND m.muted_user_id = n.from_user_id)';
		const types = Array.isArray(filters?.types)
			? [...new Set(filters.types.filter((type) => typeof type === 'string' && type))]
			: [];
		if (types.length) {
			values.push(types);
			where += ` AND n.type = ANY($${values.length})`;
		}
		const fromUserIds = Array.isArray(filters?.fromUserIds)
			? [...new Set(filters.fromUserIds.map(Number).filter((id) => Number.isInteger(id) && id > 0))]
			: [];
		if (fromUserIds.length) {
			values.push(fromUserIds);
			const idsParam = values.length;
			values.push(fromUserIds.map(String));
			where += ` AND (n.from_user_id = ANY($${idsParam})
				OR EXISTS (SELECT 1 FROM jsonb_array_elements_text(n.actors) AS a(v) WHERE a.v = ANY($${values.length})))`;
		}
		const cursor = filters?.cursor;
		let hasCursor = false;
		if (cursor && Number.isInteger(Number(cursor.id)) && Number(cursor.id) > 0) {
			const cursorCreatedAt = new Date(cursor.createdAt);
			if (!Number.isNaN(cursorCreatedAt.getTime())) {
				values.push(cursorCreatedAt.toISOString(), Number(cursor.id));
				where += ` AND (n.created_at, n.id) < ($${values.length - 1}, $${values.length})`;
				hasCursor = true;
			}
		}
		const since = filters?.since ? new Date(filters.since) : null;
		if (since && !Number.isNaN(since.getTime())) {
			values.push(since.toISOString());
			where += ` AND n.created_at > $${values.length}`;
		}
		values.push(safeLimit, hasCursor ? 0 : safeOffset);
		// 取得範囲の ID を新しい順の索引走査で先に絞ってから、本体と
		// 著者と対象ポストを結合する。見積もり次第では対象ユーザーの
		// 通知を全て集めて並べ替える計画になり、取得範囲が浅くても
		// 全件に比例するため、順序走査に固定する。結果は同じ。
		const rows = await this._withTransaction(async (client) => {
			await client.query('SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off');
			const result = await client.query(
				`WITH top_ids AS (
					SELECT n.id, n.created_at FROM notifications n
					WHERE ${where}
					ORDER BY n.created_at DESC, n.id DESC
					LIMIT $${values.length - 1} OFFSET $${values.length}
				 )
				 SELECT n.id AS notification_id, n.user_id AS recipient_id, n.type, n.post_id,
				        n.target, n.actors, n.actor_count, n.message, n.read, n.clicked,
				        n.created_at AS notification_created_at,
				        ${senderSelect}, ${postRowColumns('p')}, ${authorSelect}
				 FROM top_ids t
				 JOIN notifications n ON n.id = t.id
				 LEFT JOIN users u ON u.id = n.from_user_id
				 LEFT JOIN posts p ON p.id = n.post_id
				 LEFT JOIN users a ON a.id = p.user_id
				 ORDER BY t.created_at DESC, t.id DESC`,
				values,
			);
			return result.rows;
		});
		const postsById = new Map();
		for (const row of rows) {
			if (row.id != null) postsById.set(row.id, row);
		}
		await this._applyPostBodyArchive([...postsById.values()]);
		for (const [id, row] of postsById) postsById.set(id, normalizePostRow(row));

		return rows.map((r) => {
			const fromUser = r.from_user_id == null ? null : normalizeUserRow(
				Object.fromEntries(senderColumns.map((key) => [key, r[`from_user_${key}`]])),
			);
			return {
				id: Number(r.notification_id),
				userId: Number(r.recipient_id),
				user_id: Number(r.recipient_id),
				type: r.type,
				fromUserId: r.from_user_id != null ? Number(r.from_user_id) : null,
				from_user_id: r.from_user_id != null ? Number(r.from_user_id) : null,
				fromUser,
				postId: r.post_id != null ? Number(r.post_id) : null,
				post_id: r.post_id != null ? Number(r.post_id) : null,
				targetPost: postsById.get(r.id) ?? null,
				target: parseJsonSafe(r.target, null),
				actors: normalizeNotificationActors(r.actors),
				actorCount: r.actor_count != null ? Number(r.actor_count) : null,
				actor_count: r.actor_count != null ? Number(r.actor_count) : null,
				message: r.message || null,
				read: Boolean(r.read),
				clicked: Boolean(r.clicked),
				createdAt: toIsoString(r.notification_created_at),
				created_at: toIsoString(r.notification_created_at),
			};
		});
	},

	async markNotificationAsRead(notificationId) {
		await this.pool.query(
			'UPDATE notifications SET read = true WHERE id = $1',
			[Number(notificationId)],
		);
		return { success: true };
	},

	async markNotificationAsClicked(notificationId) {
		await this.pool.query(
			'UPDATE notifications SET clicked = true WHERE id = $1',
			[Number(notificationId)],
		);
		return { success: true };
	},

	async markNotificationAsReadAndClicked(notificationId) {
		await this.pool.query(
			`UPDATE notifications SET read = true, clicked = true
			 WHERE id = $1 AND (read IS NOT TRUE OR clicked IS NOT TRUE)`,
			[Number(notificationId)],
		);
	},

	async getNotificationById(notificationId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM notifications WHERE id = $1',
			[Number(notificationId)],
		);
		const r = rows[0];
		if (!r) return null;
		return {
			id: Number(r.id),
			userId: Number(r.user_id),
			user_id: Number(r.user_id),
			type: r.type,
			fromUserId: r.from_user_id != null ? Number(r.from_user_id) : null,
			from_user_id: r.from_user_id != null ? Number(r.from_user_id) : null,
			postId: r.post_id != null ? Number(r.post_id) : null,
			post_id: r.post_id != null ? Number(r.post_id) : null,
			target: parseJsonSafe(r.target, null),
			actors: normalizeNotificationActors(r.actors),
			actorCount: r.actor_count != null ? Number(r.actor_count) : null,
			actor_count: r.actor_count != null ? Number(r.actor_count) : null,
			message: r.message || null,
			read: Boolean(r.read),
			clicked: Boolean(r.clicked),
			createdAt: toIsoString(r.created_at),
			created_at: toIsoString(r.created_at),
		};
	},

	async markAllNotificationsAsRead(userId) {
		await this.pool.query(
			'UPDATE notifications SET read = true WHERE user_id = $1 AND read = false',
			[Number(userId)],
		);
		return { success: true };
	},

	async markAllNotificationsAsClicked(userId) {
		await this.pool.query(
			'UPDATE notifications SET read = true, clicked = true WHERE user_id = $1 AND (read = false OR clicked = false)',
			[Number(userId)],
		);
		return { success: true };
	},

	async markNotificationsAsReadByIds(userId, notificationIds) {
		await this.pool.query(
			'UPDATE notifications SET read = true WHERE user_id = $1 AND id = ANY($2::bigint[]) AND read IS NOT TRUE',
			[Number(userId), notificationIds],
		);
	},

	async markNotificationsAsReadByPostId(userId, postId) {
		const { rowCount } = await this.pool.query(
			`UPDATE notifications SET read = true, clicked = true
			 WHERE user_id = $1 AND (read = false OR clicked = false)
			   AND (post_id = $2 OR post_id IN (SELECT id FROM posts WHERE reply_to = $2 OR repost_to = $2))`,
			[Number(userId), Number(postId)],
		);
		return rowCount;
	},

	async deleteNotification(notificationId) {
		const { rowCount } = await this.pool.query(
			'DELETE FROM notifications WHERE id = $1',
			[Number(notificationId)],
		);
		return rowCount > 0;
	},

	async getUnreadNotificationCount(userId) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int as count FROM notifications n
			 WHERE n.user_id = $1 AND n.read = false
			   AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = $1 AND m.muted_user_id = n.from_user_id)`,
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	// 未読数を宛先ごとに1往復ずつ取らないための一括版。単体の条件式と同じ。
	async getUnreadNotificationCounts(userIds) {
		const ids = [...new Set((userIds || []).map(Number).filter((id) => Number.isInteger(id) && id > 0))];
		const counts = new Map(ids.map((id) => [id, 0]));
		if (ids.length === 0) return counts;
		const { rows } = await this.pool.query(
			`SELECT n.user_id, COUNT(*)::int as count FROM notifications n
			 WHERE n.user_id = ANY($1::int[]) AND n.read = false
			   AND NOT EXISTS (SELECT 1 FROM user_mutes m WHERE m.user_id = n.user_id AND m.muted_user_id = n.from_user_id)
			 GROUP BY n.user_id`,
			[ids],
		);
		for (const row of rows) counts.set(Number(row.user_id), Number(row.count || 0));
		return counts;
	},

	async upsertPushSubscription(userId, subscription) {
		const now = new Date().toISOString();
		const expTime = subscription.expirationTime ? new Date(Number(subscription.expirationTime)).toISOString() : null;
		const { rows } = await this.pool.query(
			`INSERT INTO push_subscriptions
				(user_id, endpoint, expiration_time, p256dh, auth, session_token, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, $6, $7, $7)
			 ON CONFLICT (user_id, endpoint)
			 DO UPDATE SET
				expiration_time = EXCLUDED.expiration_time,
				p256dh = EXCLUDED.p256dh,
				auth = EXCLUDED.auth,
				session_token = COALESCE(EXCLUDED.session_token, push_subscriptions.session_token),
				updated_at = EXCLUDED.updated_at
			 RETURNING *`,
			[
				Number(userId),
				String(subscription.endpoint),
				expTime,
				String(subscription.keys?.p256dh || ''),
				String(subscription.keys?.auth || ''),
				subscription.sessionToken ? String(subscription.sessionToken) : null,
				now,
			],
		);
		const r = rows[0];
		if (!r) return null;
		return {
			userId: Number(r.user_id),
			endpoint: r.endpoint,
			expirationTime: r.expiration_time ? new Date(r.expiration_time).getTime() : null,
			keys: { p256dh: r.p256dh, auth: r.auth },
			sessionToken: r.session_token || null,
		};
	},

	async getPushSubscriptions(userId) {
		const { rows } = await this.pool.query(
			`SELECT endpoint, expiration_time, p256dh, auth, session_token
			 FROM push_subscriptions
			 WHERE user_id = $1
			 ORDER BY created_at DESC`,
			[Number(userId)],
		);
		return rows.map((row) => ({
			endpoint: row.endpoint,
			expirationTime: row.expiration_time ? new Date(row.expiration_time).getTime() : null,
			keys: { p256dh: row.p256dh, auth: row.auth },
			sessionToken: row.session_token || null,
		}));
	},

	async countPushSubscriptions(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM push_subscriptions WHERE user_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	async hasPushSubscription(userId, endpoint) {
		const { rows } = await this.pool.query(
			'SELECT EXISTS(SELECT 1 FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2) AS exists',
			[Number(userId), String(endpoint)],
		);
		return Boolean(rows[0]?.exists);
	},

	async deletePushSubscription(userId, endpoint) {
		const result = await this.pool.query(
			'DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint = $2',
			[Number(userId), String(endpoint)],
		);
		return result.rowCount > 0;
	},

	async getUserPostSubscribers(authorUserId, { modes = null } = {}) {
		const authorKey = String(authorUserId);
		// 投稿の内容で決まる mode だけを DB 側で絞る。未指定時は従来どおり全 mode。
		const wantedModes = Array.isArray(modes) && modes.length > 0
			? modes.filter((mode) => ['important', 'media', 'all'].includes(mode))
			: ['important', 'media', 'all'];
		if (wantedModes.length === 0) return [];
		const conditions = wantedModes.map((_, index) => `(settings->'user_notifications') @> $${index + 2}::jsonb`);
		const { rows } = await this.pool.query(
			`SELECT id, settings->'user_notifications'->>$1 AS mode
			 FROM users
			 WHERE ${conditions.join(' OR ')}`,
			[
				authorKey,
				...wantedModes.map((mode) => JSON.stringify({ [authorKey]: mode })),
			],
		);
		return rows.map((r) => ({
			userId: Number(r.id),
			mode: r.mode,
		}));
	},
};

module.exports = { methods };
