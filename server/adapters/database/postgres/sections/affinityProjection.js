'use strict';

// Posting lists are only an ordered access path. Every hit is verified with the
// existing JSON predicate and the caller's ACL/exclusions before it counts.
const SCAN_BATCH = 256;
// This is an access-path crossover, NOT a candidate cap. A pathological dense
// but ACL-denied term can make random ordered seeks slower than the old
// chronological scan. Four full batches are already >5x the 200-hit channel
// budget; if any list still needs hits, discard *all* partial results and use
// the original complete query.
const MAX_POSTING_BATCHES = 4;
// Physically small projections benefit from collecting the complete bounded
// posting-list union before touching source posts. Size is only an access-path
// hint; the sentinel guarantees the normal ordered path on overflow.
const COMPACT_PROJECTION_BYTES = 2 * 1024 * 1024;
const COMPACT_SCAN_LIMIT = 8192;
const PROJECTION_PROBE_TTL_MS = 5 * 60_000;

function affinityMatchClauses(keywordParam, genreParam) {
	const clauses = [];
	if (keywordParam) clauses.push(`p.tags ?| $${keywordParam}::text[]`);
	if (genreParam) clauses.push(`p.genres @> ANY($${genreParam}::jsonb[])`);
	return clauses;
}

function buildAffinityProjectionQuery({ keywordParam, genreParam, limitParam, scope, cutoff, fields, compact = false }) {
	const termSources = [], prefixMatches = affinityMatchClauses(keywordParam, genreParam);
	if (keywordParam) termSources.push(`SELECT 'tag'::text AS kind, term FROM unnest($${keywordParam}::text[]) AS input(term)`);
	if (genreParam) termSources.push(`SELECT 'genre'::text AS kind, value->0->>'id' AS term FROM unnest($${genreParam}::jsonb[]) AS input(value)`);
	const batch = source => `CROSS JOIN LATERAL (
		WITH raw AS MATERIALIZED (
			SELECT f.post_id,f.created_at
			FROM post_affinity_features f
			WHERE f.feature_key=${source}.feature_key AND f.created_at>${cutoff}
			AND (f.created_at,f.post_id)<(${source}.last_time,${source}.last_id)
			ORDER BY f.created_at DESC,f.post_id DESC LIMIT ${SCAN_BATCH}
		), visible AS MATERIALIZED (
			SELECT p.id,p.created_at
			FROM raw JOIN posts p ON p.id=raw.post_id AND p.created_at=raw.created_at
			LEFT JOIN users u ON u.id=p.user_id
			WHERE CASE WHEN ${source}.kind='tag' THEN p.tags ? ${source}.term
				ELSE p.genres @> jsonb_build_array(jsonb_build_object('id',${source}.term)) END
				AND ${scope} AND p.created_at>${cutoff}
		), tail AS (
			SELECT created_at,post_id FROM raw ORDER BY created_at,post_id LIMIT 1
		)
		SELECT (SELECT created_at FROM tail) AS last_time,(SELECT post_id FROM tail) AS last_id,
			(SELECT count(*)::int FROM raw) AS scanned,count(*)::int AS hits,
			COALESCE(array_agg(id),ARRAY[]::int[]) AS ids,
			COALESCE(array_agg(created_at),ARRAY[]::timestamptz[]) AS times
		FROM visible
	) next`;
	// A bounded chronological prefix uses the existing covering index. Dense
	// interests often fill the global budget here, so do not touch *every*
	// posting list just because the viewer has many interests. Otherwise seek
	// below the real prefix tail (no artificial timestamp/id ceiling), and
	// seek below each subsequent tail through denied or mismatched rows.
	// Any row in the remaining union's top N must be in the top N of at
	// least one term. The original global ordering and budget are unchanged.
	const common = `WITH RECURSIVE state AS MATERIALIZED (
		SELECT COALESCE((
			SELECT ready AND enabled AND retained_after<=${cutoff}
			FROM post_affinity_projection_state WHERE singleton
		),false) AS projection_ready
	), prefix_raw AS MATERIALIZED (
		SELECT p.id,p.created_at,p.user_id,p.group_id,p.lock,p.tags,p.genres,NULL::int AS reply_to,
			p.repost_to,p.like_count,p.star_count,p.repost_count,p.reply_count,p.recommendation_penalty
		FROM posts p WHERE p.reply_to IS NULL AND p.created_at>${cutoff}
		AND (SELECT projection_ready FROM state)
		ORDER BY p.created_at DESC,p.id DESC LIMIT ${SCAN_BATCH}
	), prefix_visible AS MATERIALIZED (
		SELECT ${fields} FROM prefix_raw p LEFT JOIN users u ON u.id=p.user_id
		WHERE (${prefixMatches.join(' OR ')}) AND ${scope}
		ORDER BY p.created_at DESC,p.id DESC LIMIT $${limitParam}
	), prefix_tail AS (
		SELECT created_at AS last_time,id AS last_id FROM prefix_raw ORDER BY created_at,id LIMIT 1
	)`;
	if (compact) return `${common}, terms AS MATERIALIZED (
		SELECT DISTINCT input.kind,input.term,post_affinity_feature_key(input.kind,input.term) AS feature_key
		FROM (${termSources.join(' UNION ALL ')}) input WHERE input.term IS NOT NULL
	), scan_needed AS MATERIALIZED (
		SELECT (SELECT count(*) FROM prefix_raw)=${SCAN_BATCH}
			AND (SELECT count(*) FROM prefix_visible)<$${limitParam} AS needed
	), compact_raw AS MATERIALIZED (
		-- Per-key indexed seeks prevent an ANY-array plan from scanning the
		-- whole relation for absent interests. Both limits are sentinels.
		SELECT f.post_id,f.created_at,keys.feature_key
		FROM (SELECT DISTINCT feature_key FROM terms WHERE (SELECT needed FROM scan_needed)) keys
		CROSS JOIN LATERAL (
			SELECT f.post_id,f.created_at FROM post_affinity_features f
			WHERE f.feature_key=keys.feature_key AND f.created_at>${cutoff}
			AND (f.created_at,f.post_id)<(SELECT last_time,last_id FROM prefix_tail)
			ORDER BY f.created_at DESC,f.post_id DESC LIMIT ${COMPACT_SCAN_LIMIT+1}
		) f LIMIT ${COMPACT_SCAN_LIMIT+1}
	), complete AS MATERIALIZED (
		SELECT state.projection_ready AND NOT overflow AS projection_ready,
			state.projection_ready AND overflow AS compact_overflow
		FROM state CROSS JOIN (SELECT (SELECT count(*) FROM compact_raw)>${COMPACT_SCAN_LIMIT} AS overflow) o
	), matched AS MATERIALIZED (
		SELECT p.id,p.created_at FROM (
			SELECT post_id,created_at,array_agg(DISTINCT feature_key) AS keys FROM compact_raw
			WHERE (SELECT projection_ready FROM complete) GROUP BY post_id,created_at
		) raw JOIN posts p ON p.id=raw.post_id AND p.created_at=raw.created_at
		LEFT JOIN users u ON u.id=p.user_id
		WHERE EXISTS (
			SELECT 1 FROM terms t WHERE t.feature_key=ANY(raw.keys)
			AND CASE WHEN t.kind='tag' THEN p.tags ? t.term
				ELSE p.genres @> jsonb_build_array(jsonb_build_object('id',t.term)) END
		) AND ${scope} AND p.created_at>${cutoff}
		ORDER BY p.created_at DESC,p.id DESC
		LIMIT GREATEST(0,$${limitParam}-(SELECT count(*) FROM prefix_visible))
	)
	SELECT complete.projection_ready,complete.compact_overflow,selected.*
	FROM complete LEFT JOIN (
		SELECT * FROM prefix_visible
		UNION ALL
		SELECT ${fields} FROM matched JOIN posts p ON p.id=matched.id
	) selected ON complete.projection_ready
	ORDER BY selected.created_at DESC,selected.id DESC`;
	return `${common}, wanted AS (
		SELECT DISTINCT input.kind,input.term,post_affinity_feature_key(input.kind,input.term) AS feature_key,
			prefix_tail.last_time,prefix_tail.last_id,$${limitParam}-(SELECT count(*)::int FROM prefix_visible) AS remaining
		FROM (${termSources.join(' UNION ALL ')}) input CROSS JOIN prefix_tail
		WHERE (SELECT count(*) FROM prefix_raw)=${SCAN_BATCH}
			AND (SELECT count(*) FROM prefix_visible)<$${limitParam} AND input.term IS NOT NULL
	), batches(kind,term,feature_key,remaining,last_time,last_id,scanned,hit_count,batch_no,ids,times) AS (
		SELECT w.kind,w.term,w.feature_key,w.remaining,next.last_time,next.last_id,next.scanned,next.hits,1,next.ids,next.times
		FROM wanted w ${batch('w')}
		UNION ALL
		SELECT b.kind,b.term,b.feature_key,b.remaining,next.last_time,next.last_id,next.scanned,
			b.hit_count+next.hits,b.batch_no+1,next.ids,next.times
		FROM batches b ${batch('b')}
		WHERE b.scanned=${SCAN_BATCH} AND b.hit_count<b.remaining AND b.batch_no<${MAX_POSTING_BATCHES}
	), complete AS MATERIALIZED (
		SELECT state.projection_ready AND NOT EXISTS (
			SELECT 1 FROM batches b WHERE b.batch_no=${MAX_POSTING_BATCHES}
			AND b.scanned=${SCAN_BATCH} AND b.hit_count<b.remaining
		) AS projection_ready FROM state
	), matched AS MATERIALIZED (
		SELECT DISTINCT hit.id,hit.created_at FROM batches b CROSS JOIN LATERAL unnest(b.ids,b.times) AS hit(id,created_at)
		ORDER BY created_at DESC,id DESC LIMIT GREATEST(0,$${limitParam}-(SELECT count(*)::int FROM prefix_visible))
	)
	SELECT complete.projection_ready, selected.*
	FROM complete LEFT JOIN (
		SELECT * FROM prefix_visible
		UNION ALL
		SELECT ${fields} FROM matched JOIN posts p ON p.id=matched.id
	) selected ON complete.projection_ready
	ORDER BY selected.created_at DESC,selected.id DESC`;
}

const ABSENT_PROBE_TTL_MS = 60_000;
function projectionMissing(error) {
	return error?.code === '42P01' || error?.code === '42883';
}

// Old databases, incomplete installs and test fixtures must continue to use the
// old query. Cache only the schema capability, never the coverage/readiness:
// the latter is checked in the posting-list query's very same MVCC snapshot.
async function affinityProjectionAvailable(adapter) {
	const now = Date.now();
	const cached = adapter._affinityProjectionProbe;
	if (cached && cached.expiresAt > now) return cached.promise;
	const entry = { expiresAt: Infinity, compact: false };
	entry.promise = adapter.pool.query(`SELECT
		to_regclass('post_affinity_features') IS NOT NULL
		AND to_regclass('post_affinity_projection_state') IS NOT NULL AS available,
		COALESCE(pg_total_relation_size(to_regclass('post_affinity_features'))<=${COMPACT_PROJECTION_BYTES},false) AS compact`)
		.then(({ rows }) => {
			const available = rows[0]?.available === true;
			entry.compact = available && rows[0]?.compact === true;
			entry.expiresAt = Date.now() + (available ? PROJECTION_PROBE_TTL_MS : ABSENT_PROBE_TTL_MS);
			return available;
		}).catch(error => {
			if (adapter._affinityProjectionProbe === entry) adapter._affinityProjectionProbe = null;
			throw error;
		});
	adapter._affinityProjectionProbe = entry;
	return entry.promise;
}

function markProjectionAbsent(adapter) {
	adapter._affinityProjectionProbe = {
		expiresAt: Date.now() + ABSENT_PROBE_TTL_MS,
		promise: Promise.resolve(false),
	};
}

async function readAffinityProjection(adapter, query, params, compactQuery = null) {
	if (!await affinityProjectionAvailable(adapter)) return null;
	try {
		let rows;
		const probe = adapter._affinityProjectionProbe;
		if (compactQuery && probe?.compact) {
			({ rows } = await adapter.pool.query(compactQuery, params));
			if (rows[0]?.compact_overflow === true) {
				// Suppress repeated failed guesses until the size hint is refreshed.
				if (adapter._affinityProjectionProbe === probe) probe.compact = false;
				// The hint may be stale after writes. Do not return partial results
				// or take the expensive legacy path solely because of this access-path choice.
				({ rows } = await adapter.pool.query(query, params));
			}
		} else ({ rows } = await adapter.pool.query(query, params));
		if (rows[0]?.projection_ready !== true) return null;
		return rows.filter(row => row.id != null).map(({ projection_ready, compact_overflow, ...row }) => row);
	} catch (error) {
		if (!projectionMissing(error)) throw error;
		markProjectionAbsent(adapter);
		return null;
	}
}

async function pruneAffinityProjection(adapter, limit) {
	if (!await affinityProjectionAvailable(adapter)) return 0;
	let total = 0;
	try {
		for (;;) {
			const { rows } = await adapter.pool.query('SELECT prune_post_affinity_features($1) AS deleted', [limit]);
			const deleted = Number(rows[0]?.deleted) || 0;
			total += deleted;
			if (deleted < limit) return total;
		}
	} catch (error) {
		if (!projectionMissing(error)) throw error;
		markProjectionAbsent(adapter);
		return total;
	}
}

module.exports = { affinityMatchClauses, buildAffinityProjectionQuery, readAffinityProjection, pruneAffinityProjection };
