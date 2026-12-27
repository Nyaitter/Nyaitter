'use strict';

const { parseJsonSafe } = require('./rowUtils');
const { visibilityDependencies } = require('../../../../utils/postOptions');

const { toIsoString } = require('./rowUtils');
const { postRowColumns, normalizePostRow } = require('./postRows');

const methods = {
	// 直近90日のいいね総数カウンタ（user_like_totals）の有無。
	// 期限切れの差し引き位置が無いDBではカウンタが維持されないため、
	// マイグレーション前のDBとあわせて従来の数え直しに落とす。
	async _likeTotalsReady(client) {
		const cached = this._likeTotalsTableState;
		if (cached && (cached.ready || Date.now() - cached.checkedAt < 60000)) return cached.ready;
		let ready = false;
		try {
			const { rows } = await client.query(
				`SELECT count(*)::int AS n FROM information_schema.tables
				 WHERE table_name IN ('user_like_totals', 'user_like_totals_state')`,
			);
			if (rows[0]?.n >= 2) {
				const { rows: stateRows } = await client.query(
					'SELECT 1 FROM user_like_totals_state WHERE id = 1 LIMIT 1',
				);
				ready = stateRows.length > 0;
			}
		} catch (_) {
			ready = false;
		}
		this._likeTotalsTableState = { ready, checkedAt: Date.now() };
		return ready;
	},

	// いいね1件分の増減をカウンタと日次内訳へ反映する。
	// 期限切れの差し引き済みの日（swept_through_day 以前）の分は
	// カウンタに含まれていないため、減らすときも触らない。
	async _adjustLikeTotal(client, userId, delta, likeCreatedAt) {
		if (!(await this._likeTotalsReady(client))) return;
		await client.query(
			`WITH bounds AS (
				SELECT swept_through_day FROM user_like_totals_state WHERE id = 1
			), adjusted AS (
				INSERT INTO user_like_daily_counts (user_id, day, count)
				SELECT $1, ($3::timestamptz AT TIME ZONE 'UTC')::date, GREATEST(0, $2)
				FROM bounds
				WHERE ($3::timestamptz AT TIME ZONE 'UTC')::date > bounds.swept_through_day
				ON CONFLICT (user_id, day)
				DO UPDATE SET count = GREATEST(0, user_like_daily_counts.count + $2)
				RETURNING user_id
			)
			INSERT INTO user_like_totals (user_id, total)
			SELECT user_id, GREATEST(0, $2) FROM adjusted
			ON CONFLICT (user_id)
			DO UPDATE SET total = GREATEST(0, user_like_totals.total + $2)`,
			[userId, delta, likeCreatedAt],
		);
	},

	// ポスト削除で消えるいいねの分を、付けた人ごとにまとめて差し引く。
	// likes の削除より前に呼ぶこと。
	async _decrementLikeTotalsForPosts(client, postIds, excludeUserId = null) {
		if (!postIds.length || !(await this._likeTotalsReady(client))) return;
		await client.query(
			`WITH removed AS (
				SELECT user_id, (created_at AT TIME ZONE 'UTC')::date AS day, COUNT(*)::int AS n
				FROM likes
				WHERE post_id = ANY($1::int[]) AND ($2::int IS NULL OR user_id <> $2)
				GROUP BY user_id, (created_at AT TIME ZONE 'UTC')::date
			), bucketed AS (
				UPDATE user_like_daily_counts b
				SET count = GREATEST(0, b.count - r.n)
				FROM removed r
				WHERE b.user_id = r.user_id AND b.day = r.day
				RETURNING b.user_id
			)
			UPDATE user_like_totals t
			SET total = GREATEST(0, t.total - c.n)
			FROM (
				SELECT user_id, SUM(n)::int AS n FROM removed
				WHERE day > (SELECT swept_through_day FROM user_like_totals_state WHERE id = 1)
				GROUP BY user_id
			) c
			WHERE t.user_id = c.user_id`,
			[postIds, excludeUserId],
		);
	},

	// 90日を過ぎた日の内訳をカウンタから差し引いて消す。
	// 保持期間の定期掃除から1日1回呼ばれる想定で、遅れても
	// 次回にまとめて追いつく。
	async expireLikeTotals() {
		if (!(await this._likeTotalsReady(this.pool))) return 0;
		return this._withTransaction(async (client) => {
			const { rows } = await client.query(
				`SELECT swept_through_day,
				        (NOW() AT TIME ZONE 'UTC')::date - 90 AS target_day
				 FROM user_like_totals_state WHERE id = 1 FOR UPDATE`,
			);
			if (!rows[0]) return 0;
			const swept = new Date(rows[0].swept_through_day).getTime();
			const target = new Date(rows[0].target_day).getTime();
			if (!(target > swept)) return 0;
			const expired = await client.query(
				`WITH expired AS (
					DELETE FROM user_like_daily_counts
					WHERE day <= $1::date
					RETURNING user_id, count
				)
				UPDATE user_like_totals t
				SET total = GREATEST(0, t.total - c.n)
				FROM (SELECT user_id, SUM(count)::int AS n FROM expired GROUP BY user_id) c
				WHERE t.user_id = c.user_id`,
				[rows[0].target_day],
			);
			await client.query(
				'UPDATE user_like_totals_state SET swept_through_day = $1::date WHERE id = 1',
				[rows[0].target_day],
			);
			return expired.rowCount || 0;
		});
	},

	async toggleLike(userId, postId) {
		const uId = Number(userId);
		const pId = Number(postId);
		const now = new Date().toISOString();

		const { liked, unliked, count, tags, genres } = await this._withTransaction(async (client) => {
			const removed = await client.query(
				'DELETE FROM likes WHERE user_id = $1 AND post_id = $2 RETURNING created_at',
				[uId, pId],
			);
			let added = false;
			if (removed.rowCount === 0) {
				const inserted = await client.query(
					'INSERT INTO likes (user_id, post_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1',
					[uId, pId, now],
				);
				added = inserted.rowCount > 0;
			}
			const delta = removed.rowCount > 0 ? -1 : (added ? 1 : 0);
			if (delta !== 0) {
				await this._adjustLikeTotal(client, uId, delta, removed.rows[0]?.created_at || now);
			}
			const updated = await client.query(
				`UPDATE posts
				 SET like_count = GREATEST(0, like_count + $1)
				 WHERE id = $2
				 RETURNING like_count, tags, genres`,
				[delta, pId],
			);
			return {
				liked: added,
				unliked: removed.rowCount > 0,
				count: Math.max(0, Number(updated.rows[0]?.like_count) || 0),
				tags: updated.rows[0]?.tags,
				genres: updated.rows[0]?.genres,
			};
		});

		if (tags && (liked || unliked)) {
			const delta = liked ? 1 : -1;
			this._adjustUserKeywordAffinitiesForTags(this.pool, uId, tags, delta)
				.then(() => this._affinityCache?.delete(uId))
				.catch(() => {});
		}
		if (liked || unliked) {
			const delta = liked ? 1 : -1;
			this._adjustUserGenreAffinitiesForGenres(this.pool, uId, genres, delta)
				.then(() => this._genreAffinityCache?.delete(uId))
				.catch(() => {});
		}
		this._reactionCache?.delete(uId);
		this._likeWeightCache?.delete(pId);

		const result = { liked, count };
		const cachedPost = this._getPostCache()?.get(pId);
		if (cachedPost) {
			this._getPostCache()?.set(pId, {
				...cachedPost,
				like_count: result.count,
				likeCount: result.count,
			});
		}
		this._updateCachedPostMetrics(pId, { like_count: result.count });
		this._updateCachedPostReaction(pId, uId, 'like', result.liked);
		return result;
	},

	async getLikeCount(postId) {
		const { rows } = await this.pool.query(
			'SELECT like_count FROM posts WHERE id = $1',
			[Number(postId)],
		);
		return Number(rows[0]?.like_count || 0);
	},

	async hasUserLikedPost(userId, postId) {
		const { rows } = await this.pool.query(
			'SELECT 1 FROM likes WHERE user_id = $1 AND post_id = $2 LIMIT 1',
			[Number(userId), Number(postId)],
		);
		return rows.length > 0;
	},

	async getLikeIds(userId, options = {}) {
		const limit = Number(options?.limit);
		const offset = Number(options?.offset);
		const values = [Number(userId)];
		const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
			{ block: true, locked: true, scheduled: true, groupMember: true });
		const joinClause = viewerClause
			? ` JOIN posts p ON p.id = likes.post_id AND ${viewerClause}` : '';
		if (Number.isSafeInteger(limit) && limit > 0) {
			const { rows } = await this.pool.query(
				`SELECT likes.post_id FROM likes${joinClause} WHERE likes.user_id = $1 ORDER BY likes.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
				[...values, limit, Number.isSafeInteger(offset) && offset > 0 ? offset : 0],
			);
			return rows.map((row) => Number(row.post_id));
		}
		const { rows } = await this.pool.query(
			`SELECT likes.post_id FROM likes${joinClause} WHERE likes.user_id = $1 ORDER BY likes.created_at DESC`,
			values,
		);
		return rows.map((row) => Number(row.post_id));
	},

	async toggleStar(userId, postId) {
		const uId = Number(userId);
		const pId = Number(postId);
		const now = new Date().toISOString();

		const { starred, unstarred, count, tags, genres } = await this._withTransaction(async (client) => {
			const removed = await client.query(
				'DELETE FROM stars WHERE user_id = $1 AND post_id = $2 RETURNING 1',
				[uId, pId],
			);
			let added = false;
			if (removed.rowCount === 0) {
				const inserted = await client.query(
					'INSERT INTO stars (user_id, post_id, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING 1',
					[uId, pId, now],
				);
				added = inserted.rowCount > 0;
			}
			const delta = removed.rowCount > 0 ? -1 : (added ? 1 : 0);
			const updated = await client.query(
				`UPDATE posts
				 SET star_count = GREATEST(0, star_count + $1)
				 WHERE id = $2
				 RETURNING star_count, tags, genres`,
				[delta, pId],
			);
			return {
				starred: added,
				unstarred: removed.rowCount > 0,
				count: Math.max(0, Number(updated.rows[0]?.star_count) || 0),
				tags: updated.rows[0]?.tags,
				genres: updated.rows[0]?.genres,
			};
		});

		if (tags && (starred || unstarred)) {
			const delta = starred ? 3 : -3;
			this._adjustUserKeywordAffinitiesForTags(this.pool, uId, tags, delta)
				.then(() => this._affinityCache?.delete(uId))
				.catch(() => {});
		}
		if (starred || unstarred) {
			const delta = starred ? 3 : -3;
			this._adjustUserGenreAffinitiesForGenres(this.pool, uId, genres, delta)
				.then(() => this._genreAffinityCache?.delete(uId))
				.catch(() => {});
		}
		this._reactionCache?.delete(uId);

		const result = { starred, count };
		const cachedPost = this._getPostCache()?.get(pId);
		if (cachedPost) {
			this._getPostCache()?.set(pId, {
				...cachedPost,
				star_count: result.count,
				starCount: result.count,
			});
		}
		this._updateCachedPostMetrics(pId, { star_count: result.count });
		this._updateCachedPostReaction(pId, uId, 'star', result.starred);
		return result;
	},

	async getStarCount(postId) {
		const { rows } = await this.pool.query(
			'SELECT star_count FROM posts WHERE id = $1',
			[Number(postId)],
		);
		return Number(rows[0]?.star_count || 0);
	},

	async hasUserStarredPost(userId, postId) {
		const { rows } = await this.pool.query(
			'SELECT 1 FROM stars WHERE user_id = $1 AND post_id = $2 LIMIT 1',
			[Number(userId), Number(postId)],
		);
		return rows.length > 0;
	},

	async getStarIds(userId, options = {}) {
		const limit = Number(options?.limit);
		const offset = Number(options?.offset);
		const values = [Number(userId)];
		const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
			{ block: true, locked: true, scheduled: true, groupMember: true });
		const joinClause = viewerClause
			? ` JOIN posts p ON p.id = stars.post_id AND ${viewerClause}` : '';
		if (Number.isSafeInteger(limit) && limit > 0) {
			const { rows } = await this.pool.query(
				`SELECT stars.post_id FROM stars${joinClause} WHERE stars.user_id = $1 ORDER BY stars.created_at DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
				[...values, limit, Number.isSafeInteger(offset) && offset > 0 ? offset : 0],
			);
			return rows.map((row) => Number(row.post_id));
		}
		const { rows } = await this.pool.query(
			`SELECT stars.post_id FROM stars${joinClause} WHERE stars.user_id = $1 ORDER BY stars.created_at DESC`,
			values,
		);
		return rows.map((row) => Number(row.post_id));
	},

	async repostPost(userId, postId, knownOriginal = null) {
		const normalizedUserId = Number(userId);
		const repost = await this._withTransaction(async (client) => {
			// 呼び出し元が取得済みの元投稿を渡した場合は再取得しない。
			// 存在は reposts への INSERT の外部キーで担保される。
			let origRow = null;
			if (knownOriginal) {
				origRow = {
					...knownOriginal,
					mask: knownOriginal.mask,
					lock: knownOriginal.lock,
					mask_reason: knownOriginal.mask_reason ?? knownOriginal.maskReason ?? null,
					group_id: knownOriginal.groupId ?? knownOriginal.group_id ?? null,
				};
			} else {
				const original = await client.query('SELECT * FROM posts WHERE id = $1', [Number(postId)]);
				if (!original.rows[0]) throw Object.assign(new Error('Post not found'), { statusCode: 400 });
				origRow = original.rows[0];
			}

			const existing = await client.query(
				'SELECT 1 FROM reposts WHERE user_id = $1 AND post_id = $2',
				[Number(userId), Number(postId)],
			);
			if (existing.rows.length > 0) throw Object.assign(new Error('Already reposted'), { statusCode: 400 });

			const now = new Date().toISOString();
			try {
				await client.query(
					'INSERT INTO reposts (user_id, post_id, created_at) VALUES ($1, $2, $3)',
					[Number(userId), Number(postId), now],
				);
			} catch (error) {
				if (knownOriginal && error?.code === '23503') throw Object.assign(new Error('Post not found'), { statusCode: 400 });
				throw error;
			}
			await client.query(
				'UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1',
				[Number(postId)],
			);

			// 純粋なリポスト行は content を空・attachments を NULL のままにする。
			// 元投稿の本文/添付をコピーすると、クライアントが content の有無で
			// リポストを引用ポストと誤判定してしまうため。
			const { rows: created } = await client.query(
				`INSERT INTO posts (user_id, content, attachments, mask, lock, repost_to, created_at, mask_reason, group_id, post_options)
				 VALUES ($1, $2, $3::jsonb, $4, $5, $6, $7, $8, $9, $10::jsonb)
				 RETURNING *`,
				[
					Number(userId),
					'',
					null,
					origRow.mask,
					origRow.lock,
					Number(postId),
					now,
					origRow.mask_reason ?? null,
					origRow.group_id ?? origRow.groupId ?? null,
					JSON.stringify({ visibilityTargets: visibilityDependencies([{ ...origRow, ...parseJsonSafe(origRow.post_options, {}), id: postId }]) }),
				],
			);
			const post = normalizePostRow(created[0]);
			if (post) {
				this._getPostCache()?.set(post.id, post);
			}
			const parentId = Number(postId);
			const cachedParent = this._getPostCache()?.get(parentId);
			if (cachedParent) {
				const repostCount = (Number(cachedParent.repost_count ?? cachedParent.repostCount) || 0) + 1;
				this._getPostCache()?.set(parentId, { ...cachedParent, repost_count: repostCount, repostCount });
			}
			const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
			if (cachedMetrics) {
				this._updateCachedPostMetrics(parentId, {
					repost_count: (Number(cachedMetrics.repost_count) || 0) + 1,
				});
			}
			return post;
		});
		this._reactionCache?.delete(normalizedUserId);
		return repost;
	},

	async getReposts(userId) {
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns('p')} FROM posts p
			 JOIN reposts r ON r.post_id = p.repost_to
			 WHERE r.user_id = $1
			 ORDER BY r.created_at DESC`,
			[Number(userId)],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	},

	async hasRepostedPost(userId, postId) {
		const { rows } = await this.pool.query(
			'SELECT 1 AS hit FROM reposts WHERE user_id = $1 AND post_id = $2 LIMIT 1',
			[Number(userId), Number(postId)],
		);
		return rows.length > 0;
	},

	async getRepostsOfPost(postId, limit = 50, offset = 0, options = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const values = [Number(postId)];
		const viewerClause = this._viewerUserExclusionSql('u', values, options?.viewerId);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT r.user_id, r.created_at FROM reposts r
				${viewerClause ? `JOIN users u ON u.id = r.user_id AND ${viewerClause}` : ''}
				WHERE r.post_id = $1
				ORDER BY r.created_at DESC, r.user_id DESC
				LIMIT $${values.length + 1} OFFSET $${values.length + 2}
			)
			SELECT u.id as user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, t.created_at as reposted_at
			FROM top_ids t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.created_at DESC, t.user_id DESC`,
			[...values, safeLimit, safeOffset],
		);
		return rows.map((r) => ({
			user_id: Number(r.user_id),
			id: Number(r.user_id),
			name: r.name,
			handle: r.handle,
			icon_data: r.icon_data,
			verify: Boolean(r.verify),
			admin: Boolean(r.admin),
			bio: r.bio,
			reposted_at: toIsoString(r.reposted_at),
		}));
	},

	async getLikesOfPost(postId, limit = 50, offset = 0) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT user_id, created_at FROM likes
				WHERE post_id = $1
				ORDER BY created_at DESC, user_id DESC
				LIMIT $2 OFFSET $3
			)
			SELECT u.id as user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, t.created_at as liked_at
			FROM top_ids t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.created_at DESC, t.user_id DESC`,
			[Number(postId), safeLimit, safeOffset],
		);
		return rows.map((r) => ({
			user_id: Number(r.user_id),
			id: Number(r.user_id),
			name: r.name,
			handle: r.handle,
			icon_data: r.icon_data,
			verify: Boolean(r.verify),
			admin: Boolean(r.admin),
			bio: r.bio,
			liked_at: toIsoString(r.liked_at),
		}));
	},

	async getStarsOfPost(postId, limit = 50) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT user_id, created_at FROM stars
				WHERE post_id = $1
				ORDER BY created_at DESC, user_id DESC
				LIMIT $2
			)
			SELECT u.id as user_id, u.name, u.handle, u.icon_data, u.verify, u.admin, u.bio, t.created_at as starred_at
			FROM top_ids t
			JOIN users u ON u.id = t.user_id
			ORDER BY t.created_at DESC, t.user_id DESC`,
			[Number(postId), safeLimit],
		);
		return rows.map((r) => ({
			user_id: Number(r.user_id),
			id: Number(r.user_id),
			name: r.name,
			handle: r.handle,
			icon_data: r.icon_data,
			verify: Boolean(r.verify),
			admin: Boolean(r.admin),
			bio: r.bio,
			starred_at: toIsoString(r.starred_at),
		}));
	},
};

module.exports = { methods };
