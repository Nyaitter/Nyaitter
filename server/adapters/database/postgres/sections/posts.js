'use strict';

const { readPostOptions } = require('../../../../utils/postOptions');

const { trackRemoval } = require('../AttachmentCleanup');
const appConfig = require('../../../../config');
const MemoryBoundedCache = require('../../../../utils/MemoryBoundedCache');
const { normalizePostGenres } = require('../../../../services/PostGenreService');
const { extractViewContent, EXTRACTION_VERSION } = require('../../../../utils/viewContent');
const { normalizeScheduledOrigin } = require('../../../../utils/scheduledPostOrigin');
const { encodePostCursor, decodePostCursor } = require('../../../../utils/postCursor');
const RoaringBitmap = require('../../../../utils/roaringBitmap');
const { relatedImpressionSumSql, relatedScoreSql, relatedScoreTimes3Sql, compareRelatedRows } = require('./recommendations');
const { toIsoString } = require('./rowUtils');
const { normalizePostTags, postRowColumns, postImpressionProjection, normalizePostRow } = require('./postRows');

const methods = {
	_normalizePost(post) {
		return normalizePostRow(post);
	},

	async createPost(postData) {
		const now = postData.createdAt ? toIsoString(postData.createdAt) : new Date().toISOString();
		const viewContent = postData.viewContent != null
			? String(postData.viewContent)
			: (postData.view_content != null ? String(postData.view_content) : extractViewContent(postData.content || ''));
		const replyControl = String(postData.replyControl ?? postData.reply_control ?? 'everyone');
		const hasExplicitId = postData.id != null && Number.isSafeInteger(Number(postData.id)) && Number(postData.id) > 0;
		// 主要語を生成済みの投稿は現行の定義の版、それ以外は未生成として記録する。
		const extractionVersion = Math.max(0, Math.trunc(Number(
			postData.extractionVersion ?? postData.extraction_version ?? (postData.tagsGeneratedAt ? EXTRACTION_VERSION : 0),
		)) || 0);
		const scheduledOrigin = normalizeScheduledOrigin(postData.scheduledOrigin ?? postData.scheduled_origin);

		const values = [
			Number(postData.userId),
			String(postData.content || ''),
			viewContent,
			postData.attachments ? JSON.stringify(postData.attachments) : null,
			Boolean(postData.mask),
			Boolean(postData.lock),
			Boolean(postData.announcement),
			(postData.replyTo ?? postData.reply_to ?? postData.reply_id) ? Number(postData.replyTo ?? postData.reply_to ?? postData.reply_id) : null,
			(postData.repostTo ?? postData.repost_to ?? postData.repost_id) ? Number(postData.repostTo ?? postData.repost_to ?? postData.repost_id) : null,
			JSON.stringify(normalizePostTags(postData.tags)),
			postData.tagsGeneratedAt ? toIsoString(postData.tagsGeneratedAt) : null,
			postData.groupId ?? postData.group_id ?? null,
			Boolean(postData.groupAnnouncement ?? postData.group_announcement),
			replyControl,
			now,
			postData.scheduledAt ?? null,
			(postData.maskReason ?? postData.mask_reason) ? String(postData.maskReason ?? postData.mask_reason) : null,
			postData.language ? String(postData.language) : null,
			JSON.stringify(normalizePostGenres(postData.genres)),
			extractionVersion,
			scheduledOrigin ? JSON.stringify(scheduledOrigin) : null,
			JSON.stringify(readPostOptions(postData)),
		];

		const insertQuery = hasExplicitId
			? `INSERT INTO posts (id, user_id, content, view_content, attachments, mask, lock, announcement, reply_to, repost_to, tags, tags_generated_at, group_id, group_announcement, reply_control, created_at, scheduled_at, mask_reason, language, genres, extraction_version, scheduled_origin, post_options)
			   VALUES ($23, $1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20, $21::jsonb, $22::jsonb)
			   RETURNING *`
			: `INSERT INTO posts (user_id, content, view_content, attachments, mask, lock, announcement, reply_to, repost_to, tags, tags_generated_at, group_id, group_announcement, reply_control, created_at, scheduled_at, mask_reason, language, genres, extraction_version, scheduled_origin, post_options)
			   VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7, $8, $9, $10::jsonb, $11, $12, $13, $14, $15, $16, $17, $18, $19::jsonb, $20, $21::jsonb, $22::jsonb)
			   RETURNING *`;

		if (hasExplicitId) {
			values.push(Number(postData.id));
		}

		const createdPost = await this._withTransaction(async (client) => {
			const { rows } = await client.query(insertQuery, values);
			const post = normalizePostRow(rows[0] || null);
			if (post) {
				const isScheduled = Boolean(post.scheduledAt ?? post.scheduled_at);
				if (!isScheduled) {
					await this.enqueuePostEvent(
						'post.created',
						{ postId: Number(post.id), userId: Number(post.userId) },
						{ postId: Number(post.id), client },
					);
					// reply/repost カウント更新は公開時だけ行う。
					await Promise.all([
						post.replyTo
							? client.query('UPDATE posts SET reply_count = reply_count + 1 WHERE id = $1', [Number(post.replyTo)])
							: null,
						post.repostTo
							? client.query('UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1', [Number(post.repostTo)])
							: null,
					].filter(Boolean));
				}
				if (!isScheduled && post.replyTo) {
					const parentId = Number(post.replyTo);
					const cachedParent = this._getPostCache()?.get(parentId);
					if (cachedParent) {
						const replyCount = (Number(cachedParent.reply_count ?? cachedParent.replyCount) || 0) + 1;
						this._getPostCache()?.set(parentId, {
							...cachedParent,
							reply_count: replyCount,
							replyCount,
						});
					}
					const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
					if (cachedMetrics) {
						this._updateCachedPostMetrics(parentId, {
							reply_count: (Number(cachedMetrics.reply_count) || 0) + 1,
						});
					}
				}
				if (!isScheduled && post.repostTo) {
					const parentId = Number(post.repostTo);
					const cachedParent = this._getPostCache()?.get(parentId);
					if (cachedParent) {
						const repostCount = (Number(cachedParent.repost_count ?? cachedParent.repostCount) || 0) + 1;
						this._getPostCache()?.set(parentId, {
							...cachedParent,
							repost_count: repostCount,
							repostCount,
						});
					}
					const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
					if (cachedMetrics) {
						this._updateCachedPostMetrics(parentId, {
							repost_count: (Number(cachedMetrics.repost_count) || 0) + 1,
						});
					}
				}
				this._getPostCache()?.set(post.id, post);
			}
			return post;
		});
		if (createdPost?.userId) {
			this._invalidateProfileStatsCache(createdPost.userId);
			this._invalidateNewReward(createdPost);
		}
		return createdPost;
	},

	_getPostCache() {
		if (!this._postCache) {
			const cacheCfg = appConfig.cache || {};
			if (cacheCfg.postCacheEnabled !== false) {
				this._postCache = new MemoryBoundedCache({
					maxSize: cacheCfg.postCacheMaxSize || 1000,
					ttlMs: cacheCfg.postCacheTtlMs || 1800000,
					maxHeapMb: cacheCfg.memoryCacheMaxHeapMb || 0,
				});
			}
		}
		return this._postCache;
	},

	_getPostMetricsCache() {
		if (!this._postMetricsCache) {
			this._postMetricsCache = new MemoryBoundedCache({
				maxSize: 4000,
				ttlMs: 3600000,
				maxHeapMb: appConfig.cache?.memoryCacheMaxHeapMb || 0,
			});
		}
		return this._postMetricsCache;
	},

	_getPostReactionCache() {
		if (!this._postReactionCache) {
			this._postReactionCache = new MemoryBoundedCache({
				maxSize: 8000,
				ttlMs: 3600000,
				maxHeapMb: appConfig.cache?.memoryCacheMaxHeapMb || 0,
			});
		}
		return this._postReactionCache;
	},

	_updateCachedPostMetrics(postId, metrics) {
		const cache = this._getPostMetricsCache();
		const normalizedPostId = Number(postId);
		if (!Number.isSafeInteger(normalizedPostId) || !cache) return;
		const cached = cache.get(normalizedPostId);
		if (!cached) return;
		cache.set(normalizedPostId, { ...cached, ...metrics, post_id: normalizedPostId });
	},

	_updateCachedPostReaction(postId, userId, type, active) {
		const cache = this._getPostMetricsCache();
		const normalizedPostId = Number(postId);
		const normalizedUserId = Number(userId);
		if (!Number.isSafeInteger(normalizedPostId) || !Number.isSafeInteger(normalizedUserId)) return;
		const reactionCache = this._getPostReactionCache();
		const reactionKey = `${normalizedPostId}:${normalizedUserId}`;
		const reaction = reactionCache?.get(reactionKey);
		if (reaction) {
			reactionCache.set(reactionKey, {
				liked: type === 'star' ? reaction.liked : Boolean(active),
				starred: type === 'star' ? Boolean(active) : reaction.starred,
			});
		}
		const cached = cache?.get(normalizedPostId);
		if (!cached || !cached.reactionStateReady) return;
		const key = type === 'star' ? 'starredBy' : 'likedBy';
		const users = new Set(cached[key] || []);
		if (active) users.add(normalizedUserId);
		else users.delete(normalizedUserId);
		cache.set(normalizedPostId, { ...cached, [key]: [...users] });
	},

	getPostForEmbed(id) {
		return this.getPostById(id, { fresh: true });
	},

	async getPostById(id, { fresh = false } = {}) {
		if (id == null) return null;
		const postId = Number(id);
		if (!Number.isSafeInteger(postId) || postId <= 0) return null;

		const cache = fresh ? null : this._getPostCache();
		const cached = cache?.get(postId);
		if (cached) return cached;

		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns('p')}, u.id AS author_id, u.name AS author_name, u.scid AS author_scid, u.handle AS author_handle, u.handle_id AS author_handle_id, u.icon_data AS author_icon_data, u.bio AS author_bio, u.header_image AS author_header_image, u.verify AS author_verify, u.admin AS author_admin, u.settings AS author_settings, u.reward_badges AS author_reward_badges, u.block AS author_block, u.created_at AS author_created_at, u.shadow AS author_shadow
			 ${fresh ? ', u.freeze AS author_freeze, u.account_operation AS author_account_operation' : ''}
			 FROM posts p
			 LEFT JOIN users u ON u.id = p.user_id
			 WHERE p.id = $1`,
			[postId],
		);
		await this._applyPostBodyArchive(rows);
		const post = normalizePostRow(rows[0] || null);
		if (fresh && post?.author) {
			post.author.freeze = rows[0].author_freeze;
			post.author.account_operation = rows[0].author_account_operation;
		}
		if (post) {
			cache?.set(postId, post);
		}
		return post;
	},

	// ID 指定でポスト本体と著者を引く。著者を結合すると、取得件数が多い場合に
	// 利用者全体を走査する結合が選ばれるため、著者は ID で分けて引く。
	// 返す行の形は結合した場合と同じ author_* 列を持つ。
	async _fetchPostRowsWithAuthors(postIds) {
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns()} FROM posts WHERE id = ANY($1::int[])`,
			[postIds],
		);
		if (rows.length === 0) return rows;
		const authorIds = [...new Set(rows.map((row) => Number(row.user_id))
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const authorById = new Map();
		const authorCache = this._getAuthorCache();
		const userCache = this._getUserCache();
		const missingAuthorIds = [];
		for (const authorId of authorIds) {
			const cachedAuthor = authorCache?.get(authorId);
			if (cachedAuthor) {
				authorById.set(authorId, cachedAuthor);
				continue;
			}
			const cachedUser = userCache?.get(authorId);
			if (cachedUser) {
				const author = this._projectPostAuthor(cachedUser);
				authorCache?.set(authorId, author);
				authorById.set(authorId, author);
				continue;
			}
			missingAuthorIds.push(authorId);
		}
		for (let offset = 0; offset < missingAuthorIds.length; offset += 500) {
			const { rows: authorRows } = await this.pool.query(
				`SELECT id, name, scid, handle, handle_id, icon_data, bio, header_image,
				        verify, admin, settings, reward_badges, block, created_at, shadow
				 FROM users WHERE id = ANY($1::int[])`,
				[missingAuthorIds.slice(offset, offset + 500)],
			);
			for (const author of authorRows) {
				authorById.set(Number(author.id), author);
				authorCache?.set(Number(author.id), this._projectPostAuthor(author));
			}
		}
		for (const row of rows) {
			const author = authorById.get(Number(row.user_id)) || null;
			row.author_id = author?.id ?? null;
			row.author_name = author?.name ?? null;
			row.author_scid = author?.scid ?? null;
			row.author_handle = author?.handle ?? null;
			row.author_handle_id = author?.handle_id ?? null;
			row.author_icon_data = author?.icon_data ?? null;
			row.author_bio = author?.bio ?? null;
			row.author_header_image = author?.header_image ?? null;
			row.author_verify = author?.verify ?? null;
			row.author_admin = author?.admin ?? null;
			row.author_settings = author?.settings ?? null;
			row.author_reward_badges = author?.reward_badges ?? null;
			row.author_block = author?.block ?? null;
			row.author_created_at = author?.created_at ?? null;
			row.author_shadow = author?.shadow ?? null;
		}
		return rows;
	},

	async getPostsByIds(postIds) {
		const ids = [...new Set((postIds || []).map(Number).filter(Number.isSafeInteger))];
		if (ids.length === 0) return [];

		const cache = this._getPostCache();
		const postMap = new Map();
		const missingIds = [];

		for (const id of ids) {
			const cached = cache?.get(id);
			if (cached) {
				postMap.set(id, cached);
			} else {
				missingIds.push(id);
			}
		}

		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const rows = await this._fetchPostRowsWithAuthors(missingIds.slice(offset, offset + 500));
			await this._applyPostBodyArchive(rows);
			for (const row of rows) {
				const post = normalizePostRow(row);
				if (post) {
					cache?.set(post.id, post);
					postMap.set(post.id, post);
				}
			}
		}

		return ids.map((id) => postMap.get(id)).filter(Boolean);
	},

	/**
	 * WITH RECURSIVE で 1 クエリで祖先ポストを全取得。
	 * 返り値は [直接の親, ..., ルートポスト] の配列。
	 * PostgreSQL・CockroachDB 両方互換。
	 */
	async getPostAncestors(postId, maxDepth = 20) {
		const rootId = Number(postId);
		if (!Number.isSafeInteger(rootId) || rootId <= 0) return [];
		const limit = Math.min(50, Math.max(1, Number(maxDepth) || 20));

		// WITH RECURSIVE: 起点を direct parent、JOIN で上方向に再帰
		// p.* に depth 計算列を含める形ではなく、depth は CTE の独立列として管理し
		// 外側 SELECT では posts の実カラムのみを取得
		const { rows } = await this.pool.query(
			`WITH RECURSIVE ancestors(post_id, anc_depth) AS (
			   SELECT reply_to, 1
			   FROM posts
			   WHERE id = $1 AND reply_to IS NOT NULL
			 UNION ALL
			   SELECT p.reply_to, a.anc_depth + 1
			   FROM posts p
			   JOIN ancestors a ON p.id = a.post_id
			   WHERE p.reply_to IS NOT NULL AND a.anc_depth < $2
			 )
			 SELECT ${postRowColumns('p')}, u.id AS author_id, u.name AS author_name, u.scid AS author_scid, u.handle AS author_handle, u.handle_id AS author_handle_id, u.icon_data AS author_icon_data, u.bio AS author_bio, u.header_image AS author_header_image, u.verify AS author_verify, u.admin AS author_admin, u.settings AS author_settings, u.reward_badges AS author_reward_badges, u.block AS author_block, u.created_at AS author_created_at, u.shadow AS author_shadow
			 FROM posts p
			 JOIN ancestors a ON p.id = a.post_id
			 LEFT JOIN users u ON u.id = p.user_id
			 ORDER BY a.anc_depth`,
			[rootId, limit],
		);
		await this._applyPostBodyArchive(rows);
		const cache = this._getPostCache();
		return rows.map((row) => {
			const post = normalizePostRow(row);
			if (post) {
				cache?.set(post.id, post);
			}
			return post;
		}).filter(Boolean);
	},

	async getPostReferencesByIds(postIds, maxDepth = 2) {
		const rootIds = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const normalizedMaxDepth = Math.min(4, Math.max(0, Number(maxDepth) || 0));
		if (rootIds.length === 0) return [];

		const cache = this._getPostCache();
		const resolved = new Map();
		let currentIds = rootIds;
		let depth = 0;

		while (currentIds.length > 0 && depth <= normalizedMaxDepth) {
			const nextIds = new Set();
			const uncachedIds = [];

			for (const id of currentIds) {
				if (resolved.has(id)) continue;
				const cached = cache?.get(id);
				if (cached) {
					resolved.set(cached.id, cached);
					if (depth < normalizedMaxDepth) {
						if (cached.replyTo && !resolved.has(cached.replyTo)) nextIds.add(cached.replyTo);
						if (cached.repostTo && !resolved.has(cached.repostTo)) nextIds.add(cached.repostTo);
					}
				} else {
					uncachedIds.push(id);
				}
			}

			if (uncachedIds.length > 0) {
				const rows = await this._fetchPostRowsWithAuthors(uncachedIds);
				await this._applyPostBodyArchive(rows);
				for (const row of rows) {
					const post = normalizePostRow(row);
					if (post) {
						cache?.set(post.id, post);
						resolved.set(post.id, post);
						if (depth < normalizedMaxDepth) {
							if (post.replyTo && !resolved.has(post.replyTo)) nextIds.add(post.replyTo);
							if (post.repostTo && !resolved.has(post.repostTo)) nextIds.add(post.repostTo);
						}
					}
				}
			}

			currentIds = [...nextIds];
			depth += 1;
		}

		return Array.from(resolved.values());
	},

	async auditAndHealPostCounters(postId) {
		const id = Number(postId);
		if (!Number.isSafeInteger(id) || id <= 0) return null;

		const repaired = await this._withTransaction(async (client) => {
			const exists = await client.query('SELECT id FROM posts WHERE id=$1 FOR UPDATE', [id]);
			if (!exists.rows.length) return null;
			await client.query('SELECT post_id FROM post_impression_metrics WHERE post_id=$1 FOR UPDATE', [id]);
			const { rows: sketchRows } = await client.query(
				'SELECT view_bitmap, reaction_bitmap, detail_bitmap FROM post_impression_sketches WHERE post_id = $1',
				[id],
			);
			const sketch = sketchRows[0] || null;
			const viewCount = sketch?.view_bitmap
				? RoaringBitmap.deserialize(sketch.view_bitmap).cardinality()
				: 0;
			const reactionCount = sketch?.reaction_bitmap
				? RoaringBitmap.deserialize(sketch.reaction_bitmap).cardinality()
				: 0;
			const detailCount = sketch?.detail_bitmap
				? RoaringBitmap.deserialize(sketch.detail_bitmap).cardinality()
				: 0;
			const { rows } = await client.query(
				`UPDATE posts
				 SET like_count = (SELECT COUNT(*)::int FROM likes WHERE post_id = $1),
				     star_count = (SELECT COUNT(*)::int FROM stars WHERE post_id = $1),
				     repost_count = (SELECT COUNT(*)::int FROM reposts WHERE post_id = $1),
				     reply_count = (SELECT COUNT(*)::int FROM posts WHERE reply_to = $1)
				 WHERE id = $1
				 RETURNING *`,
				[id],
			);
			const {rows: metrics} = await client.query(
				'UPDATE post_impression_metrics SET impression_view_count=$2,impression_reaction_count=$3,impression_detail_count=$4 WHERE post_id=$1 RETURNING impression_view_count,impression_reaction_count,impression_detail_count,impression_raw_count',
				[id,viewCount,reactionCount,detailCount],
			);
			const post = normalizePostRow({...rows[0],...metrics[0]});
			return post;
		});
		if (repaired) {
			this._getPostCache()?.delete(id);
			this._getPostMetricsCache()?.delete(id);
		}
		return repaired;
	},

	async getPostMetricsBatch(postIds, currentUserId = null) {
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length === 0) return [];

		const parsedViewerId = Number(currentUserId);
		const viewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0
			? parsedViewerId
			: null;

		const metricsCache = this._getPostMetricsCache();
		const reactionCache = this._getPostReactionCache();
		const metricsByPostId = new Map();
		const missingIds = [];
		const reactionOnlyIds = [];
		for (const id of ids) {
			const cached = metricsCache?.get(id);
			if (cached && viewerId == null) {
				metricsByPostId.set(id, {
					...cached,
					liked_by_me: false,
					starred_by_me: false,
				});
			} else if (cached?.reactionStateReady) {
				metricsByPostId.set(id, {
					...cached,
					liked_by_me: viewerId != null ? cached.likedBy?.includes(viewerId) : false,
					starred_by_me: viewerId != null ? cached.starredBy?.includes(viewerId) : false,
				});
			} else if (cached?.countersReady && viewerId != null) {
				const reaction = reactionCache?.get(`${id}:${viewerId}`);
				if (reaction) {
					metricsByPostId.set(id, {
						...cached,
						liked_by_me: Boolean(reaction.liked),
						starred_by_me: Boolean(reaction.starred),
					});
				} else {
					metricsByPostId.set(id, {
						...cached,
						liked_by_me: false,
						starred_by_me: false,
					});
					reactionOnlyIds.push(id);
				}
			} else {
				missingIds.push(id);
			}
		}

		if (reactionOnlyIds.length > 0) {
			const reactionQuery = `SELECT p.id AS post_id,
				(l_viewer.post_id IS NOT NULL) AS liked_by_me,
				(s_viewer.post_id IS NOT NULL) AS starred_by_me
				FROM posts p
				LEFT JOIN likes l_viewer ON l_viewer.post_id = p.id AND l_viewer.user_id = $2
				LEFT JOIN stars s_viewer ON s_viewer.post_id = p.id AND s_viewer.user_id = $2
				WHERE p.id = ANY($1::int[])`;
			for (let offset = 0; offset < reactionOnlyIds.length; offset += 500) {
				const chunk = reactionOnlyIds.slice(offset, offset + 500);
				const { rows: reactionRows } = await this.pool.query(reactionQuery, [chunk, viewerId]);
				for (const row of reactionRows) {
					const id = Number(row.post_id);
					const current = metricsByPostId.get(id);
					if (current) {
						metricsByPostId.set(id, {
							...current,
							liked_by_me: Boolean(row.liked_by_me),
							starred_by_me: Boolean(row.starred_by_me),
						});
					}
					reactionCache?.set(`${id}:${viewerId}`, {
						liked: Boolean(row.liked_by_me),
						starred: Boolean(row.starred_by_me),
					});
				}
			}
		}
		if (missingIds.length === 0) return ids.map((id) => metricsByPostId.get(id));

		const viewerReactionColumns = viewerId == null
			? `FALSE AS liked_by_me, FALSE AS starred_by_me`
			: `(l_viewer.post_id IS NOT NULL) AS liked_by_me,
				(s_viewer.post_id IS NOT NULL) AS starred_by_me`;
		const viewerReactionJoins = viewerId == null
			? ''
			: `LEFT JOIN likes l_viewer ON l_viewer.post_id = p.id AND l_viewer.user_id = $2
			   LEFT JOIN stars s_viewer ON s_viewer.post_id = p.id AND s_viewer.user_id = $2`;
		const query = `SELECT
				p.id AS post_id,
				COALESCE(p.like_count, 0)::int AS like_count,
				COALESCE(p.star_count, 0)::int AS star_count,
				COALESCE(p.repost_count, 0)::int AS repost_count,
				COALESCE(p.reply_count, 0)::int AS reply_count,
				COALESCE(m.impression_view_count, 0)::int AS impression_view_count,
				COALESCE(m.impression_reaction_count, 0)::int AS impression_reaction_count,
				COALESCE(m.impression_detail_count, 0)::int AS impression_detail_count,
				COALESCE(m.impression_raw_count, 0)::int AS impression_raw_count,
				${viewerReactionColumns}
			   FROM posts p JOIN post_impression_metrics m ON m.post_id=p.id
			   ${viewerReactionJoins}
			   WHERE p.id = ANY($1::int[])`;

		for (let offset = 0; offset < missingIds.length; offset += 500) {
			const chunk = missingIds.slice(offset, offset + 500);
			const params = viewerId == null ? [chunk] : [chunk, viewerId];
			const { rows } = await this.pool.query(query, params);
			const rowMap = new Map(rows.map((r) => [Number(r.post_id), r]));
			for (const id of chunk) {
				const row = rowMap.get(id);
				const value = {
					post_id: id,
					like_count: Math.max(0, Number(row?.like_count) || 0),
					star_count: Math.max(0, Number(row?.star_count) || 0),
					repost_count: Math.max(0, Number(row?.repost_count) || 0),
					reply_count: Math.max(0, Number(row?.reply_count) || 0),
					impression_view_count: Math.max(0, Number(row?.impression_view_count) || 0),
					impression_reaction_count: Math.max(0, Number(row?.impression_reaction_count) || 0),
					impression_detail_count: Math.max(0, Number(row?.impression_detail_count) || 0),
					impression_raw_count: Math.max(0, Number(row?.impression_raw_count) || 0),
					likedBy: [],
					starredBy: [],
					reactionStateReady: false,
					countersReady: true,
				};
				metricsByPostId.set(id, {
					...value,
					liked_by_me: viewerId != null ? Boolean(row?.liked_by_me) : false,
					starred_by_me: viewerId != null ? Boolean(row?.starred_by_me) : false,
				});
				metricsCache?.set(id, value);
				if (viewerId != null && row) {
					reactionCache?.set(`${id}:${viewerId}`, {
						liked: Boolean(row.liked_by_me),
						starred: Boolean(row.starred_by_me),
					});
				}
			}
		}
		return ids.map((id) => {
			return metricsByPostId.get(id);
		});
	},

	async getViewerPostReactions(postIds, currentUserId) {
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		const viewerId = Number(currentUserId);
		if (ids.length === 0 || !Number.isSafeInteger(viewerId) || viewerId <= 0) return [];
		const reactionCache = this._getPostReactionCache();
		const byId = new Map();
		const missingIds = [];
		for (const id of ids) {
			const cached = reactionCache?.get(`${id}:${viewerId}`);
			if (cached) {
				byId.set(id, {
					post_id: id,
					liked_by_me: Boolean(cached.liked),
					starred_by_me: Boolean(cached.starred),
				});
			} else {
				missingIds.push(id);
			}
		}
		if (missingIds.length > 0) {
			const { rows } = await this.pool.query(
				`SELECT requested.post_id,
					EXISTS (SELECT 1 FROM likes WHERE post_id = requested.post_id AND user_id = $2) AS liked_by_me,
					EXISTS (SELECT 1 FROM stars WHERE post_id = requested.post_id AND user_id = $2) AS starred_by_me
				 FROM unnest($1::int[]) AS requested(post_id)`,
				[missingIds, viewerId],
			);
			for (const row of rows) {
				const id = Number(row.post_id);
				byId.set(id, row);
				reactionCache?.set(`${id}:${viewerId}`, {
					liked: Boolean(row.liked_by_me),
					starred: Boolean(row.starred_by_me),
				});
			}
		}
		return ids.map((id) => byId.get(id)).filter(Boolean);
	},

	async getDueScheduledPosts(now = new Date().toISOString(), limit = 100) {
		// 発行前検証に要る項目まで返し、投稿ごとの取り直しを省く。
		const { rows } = await this.pool.query(
			'SELECT id, user_id, attachments, group_id, announcement, group_announcement, reply_to, repost_to, scheduled_origin FROM posts WHERE scheduled_at IS NOT NULL AND scheduled_at <= $1 ORDER BY scheduled_at ASC LIMIT $2',
			[now, limit],
		);
		return rows.map((row) => normalizePostRow(row));
	},

	async getStaleExtractionPostIds(currentVersion, limit = 100) {
		const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 1000);
		// 版が古い投稿と本文抽出がまだの投稿を、それぞれの索引で引いてから束ねる。
		// 1本の OR 条件にすると全表の走査になる。
		const { rows } = await this.pool.query(
			`SELECT id FROM (
			   (SELECT id FROM posts WHERE extraction_version < $1 ORDER BY id ASC LIMIT $2)
			   UNION
			   (SELECT id FROM posts WHERE view_content IS NULL ORDER BY id ASC LIMIT $2)
			 ) stale
			 ORDER BY id ASC LIMIT $2`,
			[Math.max(0, Math.trunc(Number(currentVersion)) || 0), safeLimit],
		);
		return rows.map((row) => Number(row.id));
	},

	_invalidateNewReward(post) {
		if (!post || post.scheduledAt || post.lock || post.groupId || post.replyTo || post.repostTo) return;
		const cached = this._userCache?.get(Number(post.userId)) || this._authorCache?.get(Number(post.userId));
		if (cached && !cached.reward_badges?.includes('reward:first_post')) this._invalidateUserCache(post.userId);
	},

	async publishScheduledPost(postId, now = new Date().toISOString()) {
		const published = await this._withTransaction(async client => {
			const { rows } = await client.query(`UPDATE posts SET created_at = scheduled_at, scheduled_at = NULL WHERE id = $1 AND scheduled_at IS NOT NULL AND scheduled_at <= $2 RETURNING *, ${postImpressionProjection()}`, [Number(postId), now]);
			const post = normalizePostRow(rows[0]);
			if (!post) return null;
			if (post.replyTo) await client.query('UPDATE posts SET reply_count = reply_count + 1 WHERE id = $1', [post.replyTo]);
			if (post.repostTo) await client.query('UPDATE posts SET repost_count = repost_count + 1 WHERE id = $1', [post.repostTo]);
			this._getPostCache()?.delete(Number(postId));
			await this.enqueuePostEvent('post.created', { postId: Number(postId), userId: post.userId }, { postId: Number(postId), client });
			return post;
		});
		if (published) this._invalidateProfileStatsCache(published.userId);
		this._invalidateNewReward(published);
		return published;
	},

	async updatePost(postId, fields) {

		const sets = [];
		const values = [];
		if (fields.content !== undefined) {
			values.push(fields.content);
			sets.push(`content = $${values.length}`);
			const viewContent = fields.viewContent != null
				? String(fields.viewContent)
				: (fields.view_content != null ? String(fields.view_content) : extractViewContent(fields.content || ''));
			values.push(viewContent);
			sets.push(`view_content = $${values.length}`);
		} else if (fields.viewContent !== undefined || fields.view_content !== undefined) {
			const viewContent = String(fields.viewContent ?? fields.view_content ?? '');
			values.push(viewContent);
			sets.push(`view_content = $${values.length}`);
		}
		if (fields.tags !== undefined) {
			values.push(JSON.stringify(normalizePostTags(fields.tags)));
			sets.push(`tags = $${values.length}::jsonb`);
		}
		if (fields.genres !== undefined) {
			values.push(JSON.stringify(normalizePostGenres(fields.genres)));
			sets.push(`genres = $${values.length}::jsonb`);
		}
		if (fields.tagsGeneratedAt !== undefined) {
			values.push(fields.tagsGeneratedAt ? toIsoString(fields.tagsGeneratedAt) : null);
			sets.push(`tags_generated_at = $${values.length}`);
		}
		if (fields.extractionVersion !== undefined || fields.extraction_version !== undefined) {
			values.push(Math.max(0, Math.trunc(Number(fields.extractionVersion ?? fields.extraction_version)) || 0));
			sets.push(`extraction_version = $${values.length}`);
		}
		if (fields.attachments !== undefined) {
			values.push(fields.attachments ? JSON.stringify(fields.attachments) : null);
			sets.push(`attachments = $${values.length}::jsonb`);
		}
		if (fields.mask !== undefined) {
			values.push(Boolean(fields.mask));
			sets.push(`mask = $${values.length}`);
		}
		if (fields.mask_reason !== undefined || fields.maskReason !== undefined) {
			const reason = fields.maskReason ?? fields.mask_reason;
			values.push(reason ? String(reason) : null);
			sets.push(`mask_reason = $${values.length}`);
		}
		if (fields.language !== undefined) {
			values.push(fields.language ? String(fields.language) : null);
			sets.push(`language = $${values.length}`);
		}
		if (fields.lock !== undefined) {
			values.push(Boolean(fields.lock));
			sets.push(`lock = $${values.length}`);
		}
		if (fields.age_rating !== undefined || fields.ageRating !== undefined) {
			values.push(Number(fields.ageRating ?? fields.age_rating ?? 0) || 0);
			sets.push(`age_rating = $${values.length}`);
		}
		if (fields.postOptions !== undefined) {
			values.push(JSON.stringify(fields.postOptions));
			sets.push(`post_options = $${values.length}::jsonb`);
		}

		if (fields.reply_control !== undefined || fields.replyControl !== undefined) {
			values.push(String(fields.reply_control ?? fields.replyControl ?? 'everyone'));
			sets.push(`reply_control = $${values.length}`);
		}
		const touchesBody = fields.content !== undefined
			|| fields.tags !== undefined
			|| fields.genres !== undefined
			|| fields.attachments !== undefined;
		if (touchesBody && this._postArchiveActive()) {
			values.push(String(Math.max(1, Math.trunc(Number(appConfig.postArchive?.coldAfterDays)) || 30)));
			sets.push(`archive_hold_until = NOW() + ($${values.length} || ' days')::interval`);
		}
		if (sets.length === 0) {
			return this.getPostById(postId);
		}
		const result = await this._withTransaction(async (client) => {
			const existingResult = await client.query(
				'SELECT user_id, tags, genres FROM posts WHERE id = $1 FOR UPDATE',
				[Number(postId)],
			);
			const existing = existingResult.rows[0];
			if (!existing) return null;
			if (fields.attachments !== undefined) await trackRemoval(client);
			const updateValues = [...values, Number(postId)];
			const { rows } = await client.query(
				`UPDATE posts SET ${sets.join(', ')} WHERE id = $${updateValues.length} RETURNING *, ${postImpressionProjection()}`,
				updateValues,
			);
			const updated = normalizePostRow(rows[0] || null);
			if (updated && touchesBody) {
				await this._invalidatePostBodyArchive(client, postId);
			}
			if (updated && fields.tags !== undefined) {
				await this._adjustUserKeywordAffinitiesForTags(client, existing.user_id, existing.tags, -1);
				await this._adjustUserKeywordAffinitiesForTags(client, existing.user_id, updated.tags, 1);
			}
			if (updated && fields.genres !== undefined) {
				await this._adjustUserGenreAffinitiesForGenres(client, existing.user_id, existing.genres, -1);
				await this._adjustUserGenreAffinitiesForGenres(client, existing.user_id, updated.genres, 1);
			}
			if (updated) {
				this._getPostCache()?.set(updated.id, updated);
			}
			return updated;
		});
		if (result && (fields.tags !== undefined || fields.genres !== undefined)) this._invalidateAffinityCaches(result.userId);
		if (result && (fields.attachments !== undefined || fields.postOptions !== undefined)) {
			this._invalidateProfileStatsCache(result.userId);
		}
		return result;
	},

	async deletePost(postId, userId) {
		const targetId = Number(postId);
		this._getPostCache()?.delete(targetId);
		this._getPostMetricsCache()?.delete(targetId);
		const deleted = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT user_id, reply_to, repost_to FROM posts WHERE id = $1 FOR UPDATE', [targetId]);
			if (!rows[0] || Number(rows[0].user_id) !== Number(userId)) {
				return false;
			}
			const post = rows[0];
			await client.query('DELETE FROM post_age_estimates WHERE post_id = $1', [targetId]);
			if (post.reply_to) {
				const parentId = Number(post.reply_to);
				await client.query('UPDATE posts SET reply_count = GREATEST(0, reply_count - 1) WHERE id = $1', [parentId]);
				const cachedParent = this._getPostCache()?.get(parentId);
				if (cachedParent) {
					const replyCount = Math.max(0, (Number(cachedParent.reply_count ?? cachedParent.replyCount) || 0) - 1);
					this._getPostCache()?.set(parentId, { ...cachedParent, reply_count: replyCount, replyCount });
				}
				const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
				if (cachedMetrics) {
					this._updateCachedPostMetrics(parentId, {
						reply_count: Math.max(0, (Number(cachedMetrics.reply_count) || 0) - 1),
					});
				}
			}
			if (post.repost_to) {
				const parentId = Number(post.repost_to);
				await client.query('UPDATE posts SET repost_count = GREATEST(0, repost_count - 1) WHERE id = $1', [parentId]);
				await client.query('DELETE FROM reposts WHERE user_id = $1 AND post_id = $2', [Number(userId), parentId]);
				const cachedParent = this._getPostCache()?.get(parentId);
				if (cachedParent) {
					const repostCount = Math.max(0, (Number(cachedParent.repost_count ?? cachedParent.repostCount) || 0) - 1);
					this._getPostCache()?.set(parentId, { ...cachedParent, repost_count: repostCount, repostCount });
				}
				const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
				if (cachedMetrics) {
					this._updateCachedPostMetrics(parentId, {
						repost_count: Math.max(0, (Number(cachedMetrics.repost_count) || 0) - 1),
					});
				}
			}
			await client.query('UPDATE posts SET repost_to = NULL WHERE repost_to = $1', [targetId]);
			await this._decrementLikeTotalsForPosts(client, [targetId]);
			await client.query('DELETE FROM likes WHERE post_id = $1', [targetId]);
			await client.query('DELETE FROM stars WHERE post_id = $1', [targetId]);
			await client.query('DELETE FROM reposts WHERE post_id = $1', [targetId]);
			await client.query('DELETE FROM pinned_posts WHERE post_id = $1', [targetId]);
			await trackRemoval(client);
			const result = await client.query('DELETE FROM posts WHERE id = $1', [targetId]);
			return result.rowCount > 0;
		});
		if (deleted) this._invalidateProfileStatsCache(userId);
		return deleted;
	},

	async adminDeletePost(postId) {
		const targetId = Number(postId);
		this._getPostCache()?.delete(targetId);
		this._getPostMetricsCache()?.delete(targetId);
		let authorId = null;
		const deleted = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT user_id, reply_to, repost_to FROM posts WHERE id = $1 FOR UPDATE', [targetId]);
			if (rows[0]) {
				const post = rows[0];
				authorId = post.user_id ? Number(post.user_id) : null;
				if (post.reply_to) {
					const parentId = Number(post.reply_to);
					await client.query('UPDATE posts SET reply_count = GREATEST(0, reply_count - 1) WHERE id = $1', [parentId]);
					const cachedParent = this._getPostCache()?.get(parentId);
					if (cachedParent) {
						const replyCount = Math.max(0, (Number(cachedParent.reply_count ?? cachedParent.replyCount) || 0) - 1);
						this._getPostCache()?.set(parentId, { ...cachedParent, reply_count: replyCount, replyCount });
					}
					const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
					if (cachedMetrics) {
						this._updateCachedPostMetrics(parentId, {
							reply_count: Math.max(0, (Number(cachedMetrics.reply_count) || 0) - 1),
						});
					}
				}
				if (post.repost_to) {
					const parentId = Number(post.repost_to);
					await client.query('UPDATE posts SET repost_count = GREATEST(0, repost_count - 1) WHERE id = $1', [parentId]);
					if (post.user_id) {
						await client.query('DELETE FROM reposts WHERE user_id = $1 AND post_id = $2', [Number(post.user_id), parentId]);
					}
					const cachedParent = this._getPostCache()?.get(parentId);
					if (cachedParent) {
						const repostCount = Math.max(0, (Number(cachedParent.repost_count ?? cachedParent.repostCount) || 0) - 1);
						this._getPostCache()?.set(parentId, { ...cachedParent, repost_count: repostCount, repostCount });
					}
					const cachedMetrics = this._getPostMetricsCache()?.get(parentId);
					if (cachedMetrics) {
						this._updateCachedPostMetrics(parentId, {
							repost_count: Math.max(0, (Number(cachedMetrics.repost_count) || 0) - 1),
						});
					}
				}
			}
			await client.query('UPDATE posts SET repost_to = NULL WHERE repost_to = $1', [Number(postId)]);
			await this._decrementLikeTotalsForPosts(client, [Number(postId)]);
			await client.query('DELETE FROM likes WHERE post_id = $1', [Number(postId)]);
			await client.query('DELETE FROM stars WHERE post_id = $1', [Number(postId)]);
			await client.query('DELETE FROM reposts WHERE post_id = $1', [Number(postId)]);
			await client.query('DELETE FROM pinned_posts WHERE post_id = $1', [Number(postId)]);
			await trackRemoval(client);
			const result = await client.query('DELETE FROM posts WHERE id = $1', [Number(postId)]);
			return result.rowCount > 0;
		});
		if (deleted && authorId != null) this._invalidateProfileStatsCache(authorId);
		return deleted;
	},

	async getRecentPosts(limit = 30) {
		const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns()} FROM posts WHERE group_id IS NULL AND reply_to IS NULL ORDER BY created_at DESC, id DESC LIMIT $1`,
			[safeLimit],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	},

	async getPostsByUserId(userId, limit = 50, _currentUserId = null, offset = 0) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT id, created_at FROM posts WHERE user_id = $1 AND group_id IS NULL
				ORDER BY created_at DESC, id DESC LIMIT $2 OFFSET $3
			)
			SELECT ${postRowColumns('p')} FROM top_ids t JOIN posts p ON p.id = t.id
			ORDER BY t.created_at DESC, t.id DESC`,
			[Number(userId), safeLimit, safeOffset],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	},

	async getScheduledPostsByUser(userId, now = new Date().toISOString(), { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT id, scheduled_at FROM posts WHERE user_id = $1 AND group_id IS NULL AND scheduled_at IS NOT NULL AND scheduled_at > $2
				ORDER BY scheduled_at ASC, id ASC LIMIT $3 OFFSET $4
			)
			SELECT ${postRowColumns('p')} FROM top_ids t JOIN posts p ON p.id = t.id
			ORDER BY t.scheduled_at ASC, t.id ASC`,
			[Number(userId), now, safeLimit, safeOffset],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	},

	async getReplyPostIds(parentPostId, limit = 50, offset = 0, options = {}) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 50, 100));
		const parsedViewerId = Number(options?.viewerId);
		const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;
		const viewerBlockIds = await this._getViewerBlockIds(validViewerId);
		const viewerFlags = {
			block: true, locked: true, scheduled: true, groupMember: true, muted: true,
			...(viewerBlockIds != null ? { viewerBlockIds } : {}),
		};
		if (options?.order === 'related') {
			// 関連順は、対象ポストとの共通タグ・ジャンルによる関係性と平均関与ユーザー数のバランスで並べる。
			const normalizedOffset = Math.max(0, Number(offset) || 0);
			const { rows: targetRows } = await this.pool.query(
				'SELECT tags, genres, reply_count FROM posts WHERE id = $1 LIMIT 1',
				[Number(parentPostId)],
			);
			const targetTags = targetRows.length > 0 ? normalizePostTags(targetRows[0].tags) : [];
			const targetGenreIds = targetRows.length > 0 ? normalizePostGenres(targetRows[0].genres).map((genre) => genre.id) : [];
			const parentId = Number(parentPostId);
			const want = normalizedOffset + normalizedLimit + 1;
			const sumSql = relatedImpressionSumSql('m');
			// スコアは共通タグ数×4＋共通ジャンル数×2＋関与数の合計÷3。
			// 共通分には上限があるため、関与数の合計の降順に辿れば、
			// 残りが取得範囲へ入り得なくなった時点で止められる。
			const maxBonus = targetTags.length * 4 + targetGenreIds.length * 2;
			let rows = null;
			if (maxBonus === 0) {
				// 共通分が無い場合は関与数の合計の降順と一致する。
				const values = [parentId];
				const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
					viewerFlags);
				({ rows } = await this.pool.query(
					`SELECT m.post_id AS id,m.created_at FROM post_impression_metrics m ${viewerClause?'JOIN posts p ON p.id=m.post_id':''} WHERE m.reply_to = $1${viewerClause?' AND p.reply_to=$1 AND '+viewerClause:''}
					 ORDER BY ${sumSql} DESC, m.created_at DESC, m.post_id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
					[...values, normalizedLimit + 1, normalizedOffset],
				));
			} else {
				const replyCount = Number(targetRows[0]?.reply_count) || 0;
				const scanCap = want + 8192;
				const scored = [];
				let cursor = null;
				let proven = false;
				let maxScore = -Infinity;
				let batchStep = 256;
				while (scored.length < scanCap) {
					// 取得範囲までは必ず辿るため、深い取得では1回の取得を
					// 大きくして往復を減らす。範囲を超えた分は少しずつ広げ、
					// 証明で止まれる位置を大きく行き過ぎない。
					const batchSize = Math.min(8192, Math.max(batchStep, want - scored.length));
					batchStep = Math.min(8192, batchStep * 2);
					const values = [parentId, batchSize];
					const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
						viewerFlags);
					const scoreSql = relatedScoreSql('p', targetTags, targetGenreIds, values,'m');
					let cursorSql = '';
					if (cursor) {
						values.push(cursor.sum, cursor.createdAt, cursor.id);
						cursorSql = ` AND (${sumSql}, m.created_at, m.post_id) < ($${values.length - 2}, $${values.length - 1}, $${values.length})`;
					}
					const { rows: batch } = await this.pool.query(
						`SELECT m.post_id AS id,m.created_at,${sumSql} AS impression_sum,${scoreSql} AS related_score
						FROM post_impression_metrics m JOIN posts p ON p.id=m.post_id
						WHERE m.reply_to = $1 AND p.reply_to = $1${viewerClause ? ' AND ' + viewerClause : ''}${cursorSql}
						ORDER BY ${sumSql} DESC,m.created_at DESC,m.post_id DESC LIMIT $2`,
						values,
					);
					if (batch.length === 0) { proven = true; break; }
					for (const row of batch) {
						row.related_score = Number(row.related_score);
						row.related_time = new Date(row.created_at).getTime();
						if (row.related_score > maxScore) maxScore = row.related_score;
					}
					scored.push(...batch);
					const last = batch[batch.length - 1];
					cursor = { sum: Number(last.impression_sum) || 0, createdAt: last.created_at, id: Number(last.id) };
					if (batch.length < batchSize) { proven = true; break; }
					const bound = cursor.sum / 3 + maxBonus;
					if (scored.length >= want && bound <= maxScore + 1e-9) {
						const scores = scored.map((row) => row.related_score).sort((x, y) => y - x);
						const threshold = scores[want - 1];
						if (bound < threshold - 1e-9) { proven = true; break; }
						if (bound <= threshold + 1e-9) {
							// 残りが上限と同点になるのは、共通分が最大で関与数が
							// 現在位置と同じ場合だけである。その場合、残りは
							// 現在位置より新しくならないため、同点で現在位置より
							// 新しい分と上限を超える分で取得範囲が埋まれば止められる。
							const cursorTime = new Date(cursor.createdAt).getTime();
							let preceding = 0;
							for (const row of scored) {
								if (row.related_score > threshold + 1e-9
									|| (row.related_score >= threshold - 1e-9
										&& (row.related_time > cursorTime
											|| (row.related_time === cursorTime && Number(row.id) > cursor.id)))) {
									preceding += 1;
									if (preceding >= want) break;
								}
							}
							if (preceding >= want) { proven = true; break; }
						}
					}
					// 返信が少ない場合は、残りを何度も辿るより全返信を
					// 一度に採点する方が軽い。最初の取得で絞り切れた
					// 場合はそのまま使う。
					if (!proven && replyCount > scored.length && replyCount <= 4096) break;
				}
				if (proven) {
					rows = [...scored].sort(compareRelatedRows)
						.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
				}
			}
			if (!rows) {
				// 絞り切れない場合は全返信を採点する。
				const values = [parentId];
				const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
					viewerFlags);
				const scoreSql = relatedScoreTimes3Sql('p', targetTags, targetGenreIds, values,'m');
				values.push(normalizedLimit + 1, normalizedOffset);
				({ rows } = await this.pool.query(
					`SELECT p.id, p.created_at
					FROM post_impression_metrics m JOIN posts p ON p.id=m.post_id
					WHERE m.reply_to = $1 AND p.reply_to = $1${viewerClause ? ' AND ' + viewerClause : ''}
					ORDER BY ${scoreSql} DESC, p.created_at DESC, p.id DESC
					LIMIT $${values.length - 1} OFFSET $${values.length}`,
					values,
				));
			}
			const selectedRows = rows.slice(0, normalizedLimit);
			return {
				ids: selectedRows.map((row) => Number(row.id)),
				has_more: rows.length > normalizedLimit,
				next_cursor: null,
			};
		}
		if (options?.order === 'popular') {
			// 好評順は平均関与ユーザー数（3経路の平均）の降順。オフセットでページングする。
			const normalizedOffset = Math.max(0, Number(offset) || 0);
			const values = [Number(parentPostId)];
			const viewerClause = this._viewerPostExclusionSql('p', values, options?.viewerId,
				viewerFlags);
			const { rows } = await this.pool.query(
				`SELECT m.post_id AS id,m.created_at FROM post_impression_metrics m ${viewerClause?'JOIN posts p ON p.id=m.post_id':''} WHERE m.reply_to = $1${viewerClause?' AND p.reply_to=$1 AND '+viewerClause:''}
				 ORDER BY ${relatedImpressionSumSql('m')} DESC,
				 m.created_at DESC, m.post_id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
				[...values, normalizedLimit + 1, normalizedOffset],
			);
			const selectedRows = rows.slice(0, normalizedLimit);
			return {
				ids: selectedRows.map((row) => Number(row.id)),
				has_more: rows.length > normalizedLimit,
				next_cursor: null,
			};
		}
		const cursor = options?.cursor || null;
		const cursorCreatedAt = options?.cursorCreatedAt || null;
		const cursorId = options?.cursorId || null;
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);

		if (decodedCursor) {
		const values = [Number(parentPostId), decodedCursor.createdAt, decodedCursor.id];
		const viewerClause = this._viewerPostExclusionSql('', values, options?.viewerId,
			viewerFlags);
		const { rows } = await this.pool.query(
			`SELECT id, created_at FROM posts
			 WHERE reply_to = $1 AND (created_at, id) < ($2, $3)${viewerClause ? ' AND ' + viewerClause : ''}
			 ORDER BY created_at DESC, id DESC LIMIT $${values.length + 1}`,
			[...values, normalizedLimit + 1],
		);
			const selectedRows = rows.slice(0, normalizedLimit);
			const ids = selectedRows.map((row) => Number(row.id));
			const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
			const nextCursor = rows.length > normalizedLimit && lastRow
				? (encodePostCursor(lastRow) || ids[ids.length - 1])
				: null;
			return {
				ids,
				has_more: rows.length > normalizedLimit,
				next_cursor: nextCursor,
			};
		}

	const normalizedOffset = Math.max(0, Number(offset) || 0);
	const values = [Number(parentPostId)];
	const viewerClause = this._viewerPostExclusionSql('', values, options?.viewerId,
		viewerFlags);
	const { rows } = await this.pool.query(
		`SELECT id, created_at FROM posts WHERE reply_to = $1${viewerClause ? ' AND ' + viewerClause : ''}
		 ORDER BY created_at DESC, id DESC LIMIT $${values.length + 1} OFFSET $${values.length + 2}`,
		[...values, normalizedLimit + 1, normalizedOffset],
	);
		const selectedRows = rows.slice(0, normalizedLimit);
		const ids = selectedRows.map((row) => Number(row.id));
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = rows.length > normalizedLimit && lastRow
			? (encodePostCursor(lastRow) || ids[ids.length - 1])
			: null;
		return {
			ids,
			has_more: rows.length > normalizedLimit,
			next_cursor: nextCursor,
		};
	},

	async getReplyCount(postId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM posts WHERE reply_to = $1',
			[Number(postId)],
		);
		return Number(rows[0]?.count || 0);
	},

	async getThreadReplyPostIds(parentPostId, limit = 50, offset = 0) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 50, 500));
		const normalizedOffset = Math.max(0, Number(offset) || 0);
		// 深さ優先の反復走査は取得範囲までの分だけを辿る。深い鎖の
		// ように1件ずつ問い合わせが続く形では走査を打ち切り、木全体を
		// 列挙する再帰 CTE に落とす。
		const walked = await this._getThreadReplyPostIdsWalk(parentPostId, normalizedLimit, normalizedOffset);
		if (walked) return walked;
		const { rows } = await this.pool.query(
			`WITH RECURSIVE reply_tree AS (
				SELECT id, reply_to, 0 AS depth, ARRAY[id] AS path
				FROM posts
				WHERE reply_to = $1
				UNION ALL
				SELECT child.id, child.reply_to, tree.depth + 1, tree.path || child.id
				FROM posts child
				JOIN reply_tree tree ON child.reply_to = tree.id
				WHERE NOT child.id = ANY(tree.path)
			)
			SELECT id FROM reply_tree
			ORDER BY path
			LIMIT $2 OFFSET $3`,
			[Number(parentPostId), normalizedLimit + 1, normalizedOffset],
		);
		return {
			ids: rows.slice(0, normalizedLimit).map((row) => Number(row.id)),
			has_more: rows.length > normalizedLimit,
		};
	},

	async _getThreadReplyPostIdsWalk(parentPostId, normalizedLimit, normalizedOffset) {
		const rootId = Number(parentPostId);
		const want = normalizedOffset + normalizedLimit + 1;
		const ids = [];
		// 子リストは親ごとに、走査で要る上限までだけ id 順に取る。
		// 上限に達した親は、実際に辿り切ったときだけ続きを取り直す。
		const childCache = new Map();
		let fetchQueries = 0;
		const fetchChildren = async (parentIds, perParentLimit = want) => {
			const targets = parentIds.filter((id) => !childCache.has(id));
			if (targets.length === 0) return;
			fetchQueries += 1;
			const { rows } = await this.pool.query(
				`SELECT a.reply_to, c.id
				 FROM unnest($1::int[]) AS a(reply_to)
				 JOIN LATERAL (
					SELECT id FROM posts WHERE reply_to = a.reply_to ORDER BY id ASC LIMIT $2
				 ) c ON TRUE`,
				[targets, perParentLimit],
			);
			for (const id of targets) childCache.set(id, { ids: [], complete: true, limitUsed: perParentLimit });
			for (const row of rows) childCache.get(Number(row.reply_to)).ids.push(Number(row.id));
			for (const id of targets) {
				const entry = childCache.get(id);
				entry.ids.sort((a, b) => a - b);
				entry.complete = entry.ids.length < entry.limitUsed;
			}
		};
		const fetchMoreChildren = async (id) => {
			fetchQueries += 1;
			const entry = childCache.get(id);
			const { rows } = await this.pool.query(
				'SELECT id FROM posts WHERE reply_to = $1 ORDER BY id ASC LIMIT $2 OFFSET $3',
				[id, want, entry.ids.length],
			);
			for (const row of rows) entry.ids.push(Number(row.id));
			entry.complete = rows.length < want;
			return rows.length;
		};
		const spineCovered = new Set();
		// 子が1件だけの鎖は、親ごとに問い合わせると鎖の長さだけ往復する。
		// 鎖の続きをまとめて辿り、各親の子リストとして保持する。最後の
		// 親の子リストは保持せず、実際に辿るときに取る。
		// 開始IDは posts.id の列型に合わせる。行が消えていても、子が
		// 残っていれば辿れるように、ID自体は失わない。
		const fetchSpine = async (startId) => {
			fetchQueries += 1;
			const cap = Math.min(4096, want - ids.length);
			const { rows } = await this.pool.query(
				`WITH RECURSIVE spine(id, depth) AS (
					SELECT COALESCE((SELECT id FROM posts WHERE id = $1), $1), 0
					UNION ALL
					SELECT nxt.id, s.depth + 1
					FROM spine s
					JOIN LATERAL (
						SELECT (array_agg(id ORDER BY id))[1] AS id, count(*) AS n
						FROM (SELECT id FROM posts WHERE reply_to = s.id ORDER BY id ASC LIMIT 2) t
					) nxt ON nxt.n = 1
					WHERE s.depth < $2
				)
				SELECT id FROM spine ORDER BY depth ASC`,
				[startId, cap],
			);
			const spineIds = rows.map((row) => Number(row.id));
			for (let i = 0; i + 1 < spineIds.length; i += 1) {
				childCache.set(spineIds[i], { ids: [spineIds[i + 1]], complete: true, limitUsed: 1 });
				spineCovered.add(spineIds[i]);
			}
		};
		// 深さ優先の前順走査。子は id 順、祖先と重なる子は辿らない。
		// 兄弟の子リストはまとめて先読みし、親ごとの件数を抑える。
		// 実際に辿る親だけ続きを取り直す。問い合わせの割に進まない
		// 形は走査を打ち切って呼び出し側の再帰 CTE に任せる。
		await fetchChildren([rootId]);
		const path = new Set();
		const stack = [{ id: rootId, i: 0 }];
		let singleChildStreak = 0;
		while (stack.length > 0 && ids.length < want) {
			// 問い合わせの割に進まない形は深い鎖か細い木で、
			// 木全体を列挙する再帰 CTE の方が速い。
			if (fetchQueries > 48 && fetchQueries * 16 > ids.length + 128 && want - ids.length > 128) return null;
			const frame = stack[stack.length - 1];
			const entry = childCache.get(frame.id);
			if (frame.i >= entry.ids.length) {
				if (!entry.complete && ids.length < want && await fetchMoreChildren(frame.id) > 0) continue;
				stack.pop();
				if (frame.id !== rootId) path.delete(frame.id);
				continue;
			}
			if (frame.i % 4096 === 0) {
				const chunk = Math.min(4096, want - ids.length);
				await fetchChildren(entry.ids.slice(frame.i, frame.i + chunk), Math.min(want, 64));
			}
			const childId = entry.ids[frame.i];
			frame.i += 1;
			if (path.has(childId)) continue;
			ids.push(childId);
			if (ids.length >= want) break;
			path.add(childId);
			if (!childCache.has(childId)) {
				await fetchChildren([childId]);
			}
			const childEntry = childCache.get(childId);
			singleChildStreak = childEntry.complete && childEntry.ids.length === 1 && !spineCovered.has(childId)
				? singleChildStreak + 1
				: 0;
			if (singleChildStreak >= 4 && want - ids.length > 16) {
				singleChildStreak = 0;
				await fetchSpine(childId);
			}
			stack.push({ id: childId, i: 0 });
		}
		const window = ids.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
		return {
			ids: window.slice(0, normalizedLimit),
			has_more: window.length > normalizedLimit,
		};
	},

	async getPostDetail(id, currentUserId = null) {
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns('p')},
				author.id AS author_id,
				author.name AS author_name,
				author.scid AS author_scid,
				author.handle AS author_handle, author.handle_id AS author_handle_id,
				author.icon_data AS author_icon_data,
				author.bio AS author_bio,
				author.header_image AS author_header_image,
				author.verify AS author_verify,
				author.admin AS author_admin,
				author.settings AS author_settings, author.reward_badges AS author_reward_badges,
				author.block AS author_block,
				author.created_at AS author_created_at, author.shadow AS author_shadow,
				parent.id AS parent_id,
				parent.content AS parent_content,
				parent_author.id AS parent_author_id,
				parent_author.name AS parent_author_name
			 FROM posts p
			 LEFT JOIN users author ON author.id = p.user_id
			 LEFT JOIN posts parent ON parent.id = p.reply_to
			 LEFT JOIN users parent_author ON parent_author.id = parent.user_id
			 WHERE p.id = $1`,
			[Number(id)],
		);
		await this._applyPostBodyArchive(rows);
		const detail = rows[0];
		if (!detail) return null;
		const [metric] = await this.getPostMetricsBatch([Number(id)], currentUserId);

		const normalized = normalizePostRow(detail);
		return {
			...normalized,
			author: normalized.author,
			like_count: Number(metric?.like_count || 0),
			star_count: Number(metric?.star_count || 0),
			liked_by_me: Boolean(metric?.liked_by_me),
			starred_by_me: Boolean(metric?.starred_by_me),
			parent_post: detail.parent_id == null
				? null
				: {
					id: Number(detail.parent_id),
					content: detail.parent_content ? String(detail.parent_content).substring(0, 100) : '',
					author: detail.parent_author_id == null
						? null
						: { id: Number(detail.parent_author_id), name: detail.parent_author_name || '' },
				},
		};
	},

	async getPostCount(userId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int AS count FROM posts WHERE user_id = $1',
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	async getMediaCount(userId) {
		// search_flags の添付ビットは添付配列が空でないことと等しい。
		// 候補の ID を部分索引で先に絞り、添付の中身は候補だけを見る。
		const { rows } = await this.pool.query(
			`WITH media_ids AS MATERIALIZED (
				SELECT id FROM posts WHERE user_id = $1 AND (search_flags & 1) <> 0
			 )
			 SELECT COUNT(*)::int AS count FROM media_ids m
			 JOIN posts p ON p.id = m.id
			 WHERE p.attachments IS NOT NULL
			   AND jsonb_typeof(p.attachments) = 'array'
			   AND EXISTS (
					SELECT 1 FROM jsonb_array_elements(p.attachments) AS attachment(file)
					WHERE COALESCE(attachment.file->>'type', 'file') IN ('image', 'video')
			   )`,
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	async getMediaPosts(userId, limit = 15, offset = 0, type = null, options = {}) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 15, 100));
		const cursor = options?.cursor || null;
		const cursorCreatedAt = options?.cursorCreatedAt || null;
		const cursorId = options?.cursorId || null;
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId), position: options?.cursorPosition != null ? Number(options.cursorPosition) : null }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);

		let query = `SELECT p.id AS post_id,
				p.created_at,
				attachment.position,
				COALESCE(NULLIF(attachment.file->>'key', ''), attachment.file->>'id') AS file_id,
				COALESCE(attachment.file->>'type', 'file') AS file_type
		 FROM posts p
		 CROSS JOIN LATERAL jsonb_array_elements(p.attachments) WITH ORDINALITY AS attachment(file, position)
		 WHERE p.user_id = $1
		   AND (p.search_flags & 1) <> 0
		   AND p.attachments IS NOT NULL
		   AND jsonb_typeof(p.attachments) = 'array'
		   AND jsonb_array_length(p.attachments) > 0`;
		const params = [Number(userId)];
		const viewerClause = this._viewerPostExclusionSql('p', params, options?.viewerId,
			{ block: true, locked: true, scheduled: true, groupMember: true });
		if (viewerClause) query += ` AND ${viewerClause}`;
		if (type && (type === 'image' || type === 'video')) {
			query += ` AND COALESCE(attachment.file->>'type', 'file') = $${params.length + 1}`;
			params.push(type);
		} else {
			query += ` AND COALESCE(attachment.file->>'type', 'file') IN ('image', 'video')`;
		}
		if (decodedCursor) {
			if (decodedCursor.position != null) {
				query += ` AND (p.created_at < $${params.length + 1} OR (p.created_at = $${params.length + 1} AND p.id < $${params.length + 2}) OR (p.created_at = $${params.length + 1} AND p.id = $${params.length + 2} AND attachment.position > $${params.length + 3}))`;
				params.push(decodedCursor.createdAt, decodedCursor.id, decodedCursor.position);
			} else {
				query += ` AND (p.created_at < $${params.length + 1} OR (p.created_at = $${params.length + 1} AND p.id < $${params.length + 2}))`;
				params.push(decodedCursor.createdAt, decodedCursor.id);
			}
			query += ` ORDER BY p.created_at DESC, p.id DESC, attachment.position ASC LIMIT $${params.length + 1}`;
			params.push(normalizedLimit + 1);
		} else {
			const normalizedOffset = Math.max(0, Number(offset) || 0);
			query += ` ORDER BY p.created_at DESC, p.id DESC, attachment.position ASC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
			params.push(normalizedLimit + 1, normalizedOffset);
		}

		// メディアだけの部分索引を新しい順に辿り、取得範囲で止める。
		// 見積もり次第では全メディア投稿を集めて並べ替える計画になり、
		// 深い取得ほど無駄が増えるため、順序走査に固定する。
		const rows = await this._withTransaction(async (client) => {
			await client.query('SET LOCAL enable_bitmapscan = off; SET LOCAL enable_seqscan = off');
			const result = await client.query(query, params);
			return result.rows;
		});
		const selectedRows = rows.slice(0, normalizedLimit);
		const lastRow = selectedRows.length > 0 ? selectedRows[selectedRows.length - 1] : null;
		const nextCursor = rows.length > normalizedLimit && lastRow
			? encodePostCursor({ createdAt: lastRow.created_at, id: lastRow.post_id, position: lastRow.position })
			: null;

		const items = selectedRows.map((row) => ({
			post_id: Number(row.post_id),
			file_id: row.file_id,
			file_type: row.file_type || 'file',
			type: row.file_type || 'file',
		}));

		if (options?.withNextCursor || decodedCursor) {
			return {
				media_items: items,
				has_more: rows.length > normalizedLimit,
				next_cursor: nextCursor,
			};
		}
		items.next_cursor = nextCursor;
		items.has_more = rows.length > normalizedLimit;
		return items;
	},

	async togglePin(userId, postId) {
		const uId = Number(userId);
		const pId = Number(postId);
		const now = new Date().toISOString();

		const sql = `
			WITH post_check AS (
				SELECT id FROM posts WHERE id = $1 AND user_id = $2
			),
			del AS (
				DELETE FROM pinned_posts
				WHERE user_id = $2 AND post_id = $1 AND EXISTS (SELECT 1 FROM post_check)
				RETURNING 1
			),
			ins AS (
				INSERT INTO pinned_posts (user_id, post_id, created_at)
				SELECT $2, $1, $3
				WHERE EXISTS (SELECT 1 FROM post_check) AND NOT EXISTS (SELECT 1 FROM del)
				ON CONFLICT DO NOTHING
				RETURNING 1
			)
			SELECT
				EXISTS (SELECT 1 FROM post_check) AS post_exists,
				EXISTS (SELECT 1 FROM ins) AS pinned;
		`;
		const { rows } = await this.pool.query(sql, [pId, uId, now]);
		if (!rows[0]?.post_exists) {
			throw Object.assign(new Error('Cannot pin a post you do not own'), { statusCode: 400 });
		}
		this._invalidateProfileStatsCache(uId);
		return { pinned: Boolean(rows[0]?.pinned) };
	},

	async getPinnedPosts(userId) {
		const { rows } = await this.pool.query(
			`SELECT ${postRowColumns('p')} FROM posts p
			 JOIN pinned_posts pp ON pp.post_id = p.id
			 WHERE pp.user_id = $1
			 ORDER BY pp.created_at DESC`,
			[Number(userId)],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	},

	async getPinnedPostId(userId) {
		const { rows } = await this.pool.query(
			`SELECT post_id FROM pinned_posts
			 WHERE user_id = $1
			 ORDER BY created_at DESC
			 LIMIT 1`,
			[Number(userId)],
		);
		return rows.length > 0 ? Number(rows[0].post_id) : null;
	},

	async getQuotesOfPost(postId, limit = 50, offset = 0, options = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const values = [Number(postId)];
		const viewerClause = this._viewerPostExclusionSql('', values, options?.viewerId,
			{ block: true, locked: true, scheduled: true, groupMember: true });
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT id, created_at FROM posts
				WHERE repost_to = $1 AND content IS NOT NULL AND content != ''${viewerClause ? ' AND ' + viewerClause : ''}
				ORDER BY created_at DESC, id DESC
				LIMIT $${values.length + 1} OFFSET $${values.length + 2}
			)
			SELECT ${postRowColumns('p')} FROM top_ids t JOIN posts p ON p.id = t.id
			ORDER BY t.created_at DESC, t.id DESC`,
			[...values, safeLimit, safeOffset],
		);
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	},

	async getQuoteCount(postId) {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int as count FROM posts
			 WHERE repost_to = $1 AND content IS NOT NULL AND content != ''`,
			[Number(postId)],
		);
		return Number(rows[0]?.count || 0);
	},

	async getRepostCount(postId) {
		const { rows } = await this.pool.query(
			'SELECT COUNT(*)::int as count FROM reposts WHERE post_id = $1',
			[Number(postId)],
		);
		return Number(rows[0]?.count || 0);
	},
};

module.exports = { methods };
