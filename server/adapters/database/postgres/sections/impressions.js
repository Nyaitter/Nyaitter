'use strict';

const RoaringBitmap = require('../../../../utils/roaringBitmap');

const RECENT_VIEWS_MAX = 1000;

// インプレッションの書き込みは必ず投稿ID順にロックする。
async function lockExistingPostIds(client, ids) {
	const { rows } = await client.query(
		'SELECT id FROM posts WHERE id = ANY($1::int[]) ORDER BY id FOR UPDATE',
		[ids],
	);
	return rows.map(row => Number(row.id));
}

const methods = {
	async recordImpressions(userId, postIds, kind) {
		const viewerId = Number(userId);
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (!['view', 'reaction', 'detail'].includes(kind)
			|| !Number.isSafeInteger(viewerId) || viewerId <= 0 || ids.length === 0) return [];
		const { recorded, countsById } = await this._withTransaction(async (client) => {
			const lockedIds = await lockExistingPostIds(client, ids);
			if (lockedIds.length === 0) return { recorded: [], countsById: new Map() };
			// ロック待ちの間に確定したスケッチも取得する。
			const { rows: existingRows } = await client.query(
				`SELECT wanted.id, s.view_bitmap, s.reaction_bitmap, s.detail_bitmap
				 FROM unnest($1::int[]) AS wanted(id)
				 LEFT JOIN post_impression_sketches s ON s.post_id = wanted.id
				 ORDER BY wanted.id`,
				[lockedIds],
			);
			const postIdsOut = [];
			const viewCounts = [];
			const reactionCounts = [];
			const detailCounts = [];
			const sketchIds = [];
			const viewBitmaps = [];
			const reactionBitmaps = [];
			const detailBitmaps = [];
			const countsById = new Map();
			for (const row of existingRows) {
				const postId = Number(row.id);
				const view = row.view_bitmap
					? RoaringBitmap.deserialize(row.view_bitmap)
					: new RoaringBitmap();
				const reaction = row.reaction_bitmap
					? RoaringBitmap.deserialize(row.reaction_bitmap)
					: new RoaringBitmap();
				const detail = row.detail_bitmap
					? RoaringBitmap.deserialize(row.detail_bitmap)
					: new RoaringBitmap();
				const bitmapByKind = { view, reaction, detail };
				bitmapByKind[kind].add(viewerId);
				const viewCount = view.cardinality();
				const reactionCount = reaction.cardinality();
				const detailCount = detail.cardinality();
				countsById.set(postId, { view: viewCount, reaction: reactionCount, detail: detailCount });
				postIdsOut.push(postId);
				viewCounts.push(viewCount);
				reactionCounts.push(reactionCount);
				detailCounts.push(detailCount);
				sketchIds.push(postId);
				viewBitmaps.push(view.serialize());
				reactionBitmaps.push(reaction.serialize());
				detailBitmaps.push(detail.serialize());
			}
			await client.query(
				`UPDATE posts p
				 SET impression_view_count = d.view_count,
				     impression_reaction_count = d.reaction_count,
				     impression_detail_count = d.detail_count
				 FROM unnest($1::int[], $2::int[], $3::int[], $4::int[])
				   AS d(id, view_count, reaction_count, detail_count)
				 WHERE p.id = d.id`,
				[postIdsOut, viewCounts, reactionCounts, detailCounts],
			);
			await client.query(
				`INSERT INTO post_impression_sketches (post_id, view_bitmap, reaction_bitmap, detail_bitmap)
				 SELECT * FROM unnest($1::int[], $2::bytea[], $3::bytea[], $4::bytea[])
				 ON CONFLICT (post_id) DO UPDATE
				 SET view_bitmap = EXCLUDED.view_bitmap,
				     reaction_bitmap = EXCLUDED.reaction_bitmap,
				     detail_bitmap = EXCLUDED.detail_bitmap`,
				[sketchIds, viewBitmaps, reactionBitmaps, detailBitmaps],
			);
			// 返す順序は従来どおり呼び出し側の入力順にする。
			const existing = new Set(postIdsOut);
			return { recorded: ids.filter((id) => existing.has(id)), countsById };
		});
		const postCache = this._getPostCache?.();
		for (const id of recorded) {
			const counts = countsById.get(Number(id));
			if (!counts) continue;
			const cachedPost = postCache?.get(Number(id));
			if (cachedPost) {
				postCache.set(Number(id), {
					...cachedPost,
					impression_view_count: counts.view,
					impressionViewCount: counts.view,
					impression_reaction_count: counts.reaction,
					impressionReactionCount: counts.reaction,
					impression_detail_count: counts.detail,
					impressionDetailCount: counts.detail,
				});
			}
			this._updateCachedPostMetrics?.(id, {
				impression_view_count: counts.view,
				impression_reaction_count: counts.reaction,
				impression_detail_count: counts.detail,
			});
		}
		return recorded;
	},

	async getViewedPostIds(userId, postIds) {
		const viewerId = Number(userId);
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (!Number.isSafeInteger(viewerId) || viewerId <= 0 || ids.length === 0) return new Set();
		const { rows } = await this.pool.query(
			'SELECT post_id FROM user_recent_views WHERE user_id = $1 AND post_id = ANY($2::int[])',
			[viewerId, ids],
		);
		return new Set((rows || []).map((row) => Number(row.post_id)));
	},

	async recordRecentViews(userId, postIds) {
		const viewerId = Number(userId);
		const ids = [...new Set((postIds || []).map(Number)
			.filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (!Number.isSafeInteger(viewerId) || viewerId <= 0 || ids.length === 0) return [];
		await this.pool.query(
			`WITH upserted AS (
				INSERT INTO user_recent_views (user_id, post_id, viewed_at)
				SELECT $1, unnest($2::int[]), NOW()
				ON CONFLICT (user_id, post_id) DO UPDATE SET viewed_at = EXCLUDED.viewed_at
				RETURNING post_id
			)
			DELETE FROM user_recent_views
			WHERE user_id = $1
			  AND post_id NOT IN (
				SELECT post_id FROM user_recent_views
				WHERE user_id = $1
				ORDER BY viewed_at DESC, post_id DESC
				LIMIT $3
			)`,
			[viewerId, ids, RECENT_VIEWS_MAX],
		);
		return ids;
	},

	async addRawImpressions(postIds, counts = null) {
		const seen = new Set();
		const ids = [];
		const deltas = [];
		(postIds || []).forEach((postId, index) => {
			const id = Number(postId);
			if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) return;
			seen.add(id);
			ids.push(id);
			const delta = counts ? Math.trunc(Number(counts[index])) : 1;
			deltas.push(Number.isSafeInteger(delta) && delta > 0 ? delta : 1);
		});
		if (ids.length === 0) return;
		const deltaById = new Map(ids.map((id, i) => [id, deltas[i]]));
		await this._withTransaction(async client => {
			const lockedIds = await lockExistingPostIds(client, ids);
			if (lockedIds.length === 0) return;
			await client.query(
				`UPDATE posts p SET impression_raw_count = impression_raw_count + d.delta
				 FROM unnest($1::int[], $2::int[]) AS d(id, delta)
				 WHERE p.id = d.id`,
				[lockedIds, lockedIds.map(id => deltaById.get(id))],
			);
		});
	},

	async getImpressionCounts(postId) {
		const { rows } = await this.pool.query(
			'SELECT impression_view_count, impression_reaction_count, impression_detail_count, impression_raw_count FROM posts WHERE id = $1',
			[Number(postId)],
		);
		return {
			view: Math.max(0, Number(rows[0]?.impression_view_count) || 0),
			reaction: Math.max(0, Number(rows[0]?.impression_reaction_count) || 0),
			detail: Math.max(0, Number(rows[0]?.impression_detail_count) || 0),
			raw: Math.max(0, Number(rows[0]?.impression_raw_count) || 0),
		};
	},
};

module.exports = { methods };
