'use strict';

const { extractViewContent } = require('../../../../utils/viewContent');
const { buildTrendingTags } = require('../../../../utils/trendingTags');
const { isHashtagQuery, searchHashtagsInRows } = require('../../../../utils/hashtagSearch');
const { parseJsonSafe } = require('./rowUtils');
const { postRowColumns, normalizePostRow } = require('./postRows');

const methods = {
	async getTrendingPosts(limit = 20, { idsOnly = false } = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
		const projection = idsOnly
			? 'SELECT t.id FROM top_posts t'
			: `SELECT ${postRowColumns('p')}, t.score
			   FROM top_posts t JOIN posts p ON p.id = t.id`;
		// 順位は ID と作成日時だけで決め、本文は取得分だけを引く。
		const { rows } = await this.pool.query(
			`WITH recent_posts AS (
				SELECT id, created_at
				FROM posts
				WHERE group_id IS NULL
				  AND reply_to IS NULL
				  AND created_at >= NOW() - INTERVAL '3 days'
				ORDER BY created_at DESC, id DESC
				LIMIT 500
			), recent_ids AS (
				SELECT array_agg(id) AS ids FROM recent_posts
			), reaction_agg AS (
				SELECT post_id, SUM(weight)::int AS score
				FROM (
					SELECT l.post_id, 1 AS weight
					FROM likes l, recent_ids
					WHERE l.post_id = ANY(recent_ids.ids)
					  AND l.created_at >= NOW() - INTERVAL '3 days'
					UNION ALL
					SELECT s.post_id, 2 AS weight
					FROM stars s, recent_ids
					WHERE s.post_id = ANY(recent_ids.ids)
					  AND s.created_at >= NOW() - INTERVAL '3 days'
					UNION ALL
					SELECT r.post_id, 3 AS weight
					FROM reposts r, recent_ids
					WHERE r.post_id = ANY(recent_ids.ids)
					  AND r.created_at >= NOW() - INTERVAL '3 days'
				) reactions
				GROUP BY post_id
			), top_posts AS (
				SELECT rp.id, rp.created_at, COALESCE(ra.score, 0) AS score
				FROM recent_posts rp
				LEFT JOIN reaction_agg ra ON ra.post_id = rp.id
				ORDER BY score DESC, rp.created_at DESC, rp.id DESC
				LIMIT $1
			)
			${projection}
			ORDER BY t.score DESC, t.created_at DESC, t.id DESC`,
			[safeLimit],
		);
		if (idsOnly) return rows;
		await this._applyPostBodyArchive(rows);
		return rows.map(normalizePostRow);
	},

	async getTrendingHashtags(limit = 10, options = {}) {
		// 表示本文がある投稿は元の本文を読まない。
		const { rows } = await this.pool.query(
			`SELECT user_id,
				CASE WHEN view_content IS NOT NULL AND view_content <> ''
					THEN view_content ELSE content END AS body,
				(view_content IS NULL OR view_content = '') AS needs_extract,
				tags
			 FROM posts
			 WHERE group_id IS NULL
			   AND COALESCE(post_options->>'visibility', 'public') = 'public'
			   AND COALESCE(jsonb_array_length(post_options->'visibilityTargets'), 0) = 0
			   AND NOT COALESCE(lock, false)
			   AND NOT COALESCE(mask, false)
			   AND COALESCE(age_rating, 0) <= 0
			   AND scheduled_at IS NULL
			   AND NOT EXISTS (
				 SELECT 1 FROM users
				 WHERE users.id = posts.user_id
				   AND (COALESCE(users.shadow, false)
					 OR COALESCE((users.settings ->> 'lock')::boolean, false))
			   )
			   AND created_at >= NOW() - INTERVAL '3 days'
			 ORDER BY created_at DESC
			 LIMIT 500`,
		);
		return buildTrendingTags(rows.map((row) => ({
			userId: row.user_id || 'anonymous',
			content: row.needs_extract ? extractViewContent(row.body || '') : row.body,
			tags: Array.isArray(row.tags)
				? row.tags
				: (typeof row.tags === 'string' ? parseJsonSafe(row.tags, []) : []),
		})), limit, options);
	},

	async searchHashtags(prefix, limit = 10, viewerId = null) {
		const query = isHashtagQuery(prefix);
		if (!query) return [];
		const viewer = Number(viewerId);
		const hasViewer = Number.isInteger(viewer) && viewer > 0;
		// ブロック関係のある著者の投稿は数えない。閲覧者が著者をブロック、
		// 著者が閲覧者をブロック、どちらも対象。閲覧者側のブロック一覧は
		// このリクエストで1回だけ取り直し、ANY 形で判定する。キャッシュ済み
		// の一覧は使わないため、ブロック直後の候補にも反映される。
		// 著者側の判定は行数が少ないため従来の形のままにする。
		const viewerBlockIds = hasViewer
			? await this.pool.query('SELECT block FROM users WHERE id = $1 LIMIT 1', [viewer])
				.then(({ rows }) => (Array.isArray(rows[0]?.block) ? rows[0].block : [])
					.map(Number).filter(Number.isInteger))
				.catch(() => [])
			: [];
		const blockConditions = hasViewer ? `
		   AND NOT (posts.user_id = ANY($3::int[]))
		   AND NOT EXISTS (
			 SELECT 1 FROM users author_user
			 WHERE author_user.id = posts.user_id
			   AND (author_user."block" @> $1::jsonb
				 OR author_user."block" @> $2::jsonb)
		   )` : '';
		const { rows } = await this.pool.query(
			`SELECT posts.user_id,
				CASE WHEN posts.view_content IS NOT NULL AND posts.view_content <> ''
				THEN posts.view_content ELSE posts.content END AS body,
				(posts.view_content IS NULL OR posts.view_content = '') AS needs_extract
			 FROM posts
			 WHERE posts.group_id IS NULL
			   AND COALESCE(posts.post_options->>'visibility', 'public') = 'public'
			   AND COALESCE(jsonb_array_length(posts.post_options->'visibilityTargets'), 0) = 0
			   AND NOT COALESCE(posts.lock, false)
			   AND NOT COALESCE(posts.mask, false)
			   AND posts.scheduled_at IS NULL
			   AND NOT EXISTS (
				 SELECT 1 FROM users
				 WHERE users.id = posts.user_id
				   AND (COALESCE(users.shadow, false)
					 OR COALESCE((users.settings ->> 'lock')::boolean, false))
			   )${blockConditions}
			   AND posts.created_at >= NOW() - INTERVAL '30 days'
			 ORDER BY posts.created_at DESC
			 LIMIT 2000`,
			hasViewer ? [JSON.stringify([viewer]), JSON.stringify([String(viewer)]), viewerBlockIds] : [],
		);
		return searchHashtagsInRows(rows.map((row) => ({
			userId: row.user_id || 'anonymous',
			content: row.needs_extract ? extractViewContent(row.body || '') : row.body,
		})), query, limit);
	},
};

module.exports = { methods };
