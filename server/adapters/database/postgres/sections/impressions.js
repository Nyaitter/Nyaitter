'use strict';

const RoaringBitmap = require('../../../../utils/roaringBitmap');

const RECENT_VIEWS_MAX = 1000;

// インプレッションの書き込みは必ず投稿ID順にロックする。
async function lockExistingPostIds(client, ids) {
	const { rows } = await client.query(
		'SELECT id FROM posts WHERE id = ANY($1::int[]) ORDER BY id FOR KEY SHARE',
		[ids],
	);
	return rows.map(row => Number(row.id));
}

const methods = {
	async recordImpressions(userId, postIds, kind) {
		const result = await this.recordImpressionBatch([{ userId, postIds, kind }]);
		return result.recorded;
	},

	async recordImpressionBatch(events = [], rawIds = [], rawCounts = null) {
		const byPost = new Map();
		for (const event of events) {
			const viewerId = Number(event.userId);
			if (!Number.isSafeInteger(viewerId) || viewerId <= 0
				|| !['view', 'reaction', 'detail'].includes(event.kind)) continue;
			for (const postId of event.postIds || []) {
				const id = Number(postId);
				if (!Number.isSafeInteger(id) || id <= 0) continue;
				let entry = byPost.get(id);
				if (!entry) {
					entry = { view: new Set(), reaction: new Set(), detail: new Set() };
					byPost.set(id, entry);
				}
				entry[event.kind].add(viewerId);
			}
		}
		const rawById = new Map();
		(rawIds || []).forEach((postId, index) => {
			const id = Number(postId);
			if (!Number.isSafeInteger(id) || id <= 0 || rawById.has(id)) return;
			const delta = rawCounts ? Math.trunc(Number(rawCounts[index])) : 1;
			rawById.set(id, Number.isSafeInteger(delta) && delta > 0 ? delta : 1);
		});
		const ids = [...new Set([...byPost.keys(), ...rawById.keys()])];
		if (ids.length === 0) return { recorded: [], rawRecorded: [] };
		const { recorded, rawRecorded, changed } = await this._withTransaction(async (client) => {
			const lockedIds = await lockExistingPostIds(client, ids);
			if (lockedIds.length > 0) {
				const { rows: metricsRows } = await client.query('SELECT post_id FROM post_impression_metrics WHERE post_id = ANY($1::bigint[]) ORDER BY post_id FOR UPDATE', [lockedIds]);
				if (metricsRows.length !== lockedIds.length) throw new Error('Missing post impression metrics');
			}
			const locked = new Set(lockedIds);
			const sketchIds = lockedIds.filter(id => byPost.has(id));
			const countsById = new Map();
			const changed = [];
			const result = {
				recorded: [...byPost.keys()].filter(id => locked.has(id)),
				rawRecorded: [...rawById.keys()].filter(id => locked.has(id)), changed,
			};
			if (lockedIds.length === 0) return result;
			if (sketchIds.length === 0) {
				const {rows: updated} = await client.query(
					`UPDATE post_impression_metrics p SET impression_raw_count = impression_raw_count + d.delta
					 FROM unnest($1::int[], $2::int[]) AS d(id, delta) WHERE p.post_id = d.id
					 RETURNING p.post_id,p.impression_view_count,p.impression_reaction_count,p.impression_detail_count,p.impression_raw_count`,
					[lockedIds, lockedIds.map(id => rawById.get(id))],
				);
				changed.push(...updated);
				return result;
			}
			// ロック待ち中に確定したスケッチを読み、投稿ごとに全閲覧者をまとめる。
			const { rows: existingRows } = await client.query(
				`SELECT wanted.id, s.view_bitmap, s.reaction_bitmap, s.detail_bitmap
				 FROM unnest($1::int[]) AS wanted(id)
				 LEFT JOIN post_impression_sketches s ON s.post_id = wanted.id
				 ORDER BY wanted.id`,
				[sketchIds],
			);
			const sketch = { ids: [], view: [], reaction: [], detail: [] };
			for (const row of existingRows) {
				const id = Number(row.id);
				const counts = {};
				const entry = byPost.get(id);
				sketch.ids.push(id);
				for (const kind of ['view', 'reaction', 'detail']) {
					const bitmap = row[kind + '_bitmap']
						? RoaringBitmap.deserialize(row[kind + '_bitmap']) : new RoaringBitmap();
					for (const viewerId of entry[kind]) bitmap.add(viewerId);
					counts[kind] = bitmap.cardinality();
					sketch[kind].push(bitmap.serialize());
				}
				countsById.set(id, counts);
			}
			const {rows: updated} = await client.query(
				`UPDATE post_impression_metrics p
				 SET impression_view_count = COALESCE(d.view_count, p.impression_view_count),
				     impression_reaction_count = COALESCE(d.reaction_count, p.impression_reaction_count),
				     impression_detail_count = COALESCE(d.detail_count, p.impression_detail_count),
				     impression_raw_count = p.impression_raw_count + d.raw_delta
				 FROM unnest($1::int[], $2::int[], $3::int[], $4::int[], $5::int[])
				   AS d(id, view_count, reaction_count, detail_count, raw_delta)
				 WHERE p.post_id = d.id AND (d.raw_delta <> 0 OR
				   (p.impression_view_count, p.impression_reaction_count, p.impression_detail_count)
				   IS DISTINCT FROM (COALESCE(d.view_count,p.impression_view_count),
				     COALESCE(d.reaction_count,p.impression_reaction_count),COALESCE(d.detail_count,p.impression_detail_count)))
				 RETURNING p.post_id,p.impression_view_count,p.impression_reaction_count,p.impression_detail_count,p.impression_raw_count`,
				[lockedIds, lockedIds.map(id => countsById.get(id)?.view ?? null),
				 lockedIds.map(id => countsById.get(id)?.reaction ?? null),
				 lockedIds.map(id => countsById.get(id)?.detail ?? null),
				 lockedIds.map(id => rawById.get(id) || 0)],
			);
			changed.push(...updated);
			await client.query(
				`INSERT INTO post_impression_sketches (post_id, view_bitmap, reaction_bitmap, detail_bitmap)
				 SELECT * FROM unnest($1::int[], $2::bytea[], $3::bytea[], $4::bytea[])
				 ON CONFLICT (post_id) DO UPDATE
				 SET view_bitmap = EXCLUDED.view_bitmap, reaction_bitmap = EXCLUDED.reaction_bitmap,
				     detail_bitmap = EXCLUDED.detail_bitmap
				 WHERE (post_impression_sketches.view_bitmap,post_impression_sketches.reaction_bitmap,post_impression_sketches.detail_bitmap)
				 IS DISTINCT FROM (EXCLUDED.view_bitmap,EXCLUDED.reaction_bitmap,EXCLUDED.detail_bitmap)`,
				[sketch.ids, sketch.view, sketch.reaction, sketch.detail],
			);
			return result;
		});
		const postCache = this._getPostCache?.();
		const metricsCache = this._getPostMetricsCache?.();
		for (const row of changed) {
			const id = Number(row.post_id);
			const cachedPost = postCache?.get(id), cachedMetrics = metricsCache?.get(id);
			const merge = cached => Object.fromEntries(['view','reaction','detail','raw'].map(kind => {
				const key = `impression_${kind}_count`;
				// Concurrent commits must not move a monotonic count backwards.
				return [key,Math.max(Number(cached?.[key])||0,Number(row[key])||0)];
			}));
			if (cachedPost) {
				const metrics = merge(cachedPost);
				postCache.set(id,{...cachedPost,...metrics,impressionViewCount:metrics.impression_view_count,
					impressionReactionCount:metrics.impression_reaction_count,impressionDetailCount:metrics.impression_detail_count,
					impressionRawCount:metrics.impression_raw_count});
			}
			if (cachedMetrics) this._updateCachedPostMetrics?.(id,merge(cachedMetrics));
		}
		return { recorded, rawRecorded };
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
		await this.recordImpressionBatch([], postIds, counts);
	},

	async getImpressionCounts(postId) {
		const { rows } = await this.pool.query(
			'SELECT impression_view_count, impression_reaction_count, impression_detail_count, impression_raw_count FROM post_impression_metrics WHERE post_id = $1',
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
