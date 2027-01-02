'use strict';

const { readAuthorExposure, readCandidateReactionIds, opportunityAuthors, LOW_EXPOSURE_REFERENCE } = require('../../../../utils/authorOpportunity');
const { readValueEvidence } = require('../../../../utils/recommendationValue');
const appConfig = require('../../../../config');
const RefreshAheadCache = require('../../../../utils/RefreshAheadCache');
const MemoryBoundedCache = require('../../../../utils/MemoryBoundedCache');
const { normalizeBlockList } = require('../../../../utils/blockList');
const { scoreRecommendedPosts, buildAffinityProfile, recommendationTrustScore } = require('../../../../utils/recommendation');
const { TRUST_DECAY_TAU_DAYS } = require('../../../../utils/reputationPolicy');
const { targetFeatures, rankSql, rankTimeSql, relatedWindow } = require('../../../../utils/relatedPostRank');
const { normalizePostGenres, genreAffinityKeys } = require('../../../../services/PostGenreService');
const { isAgeFeaturesActive } = require('../../../../services/AgeEstimateService');
const { encodePostCursor, decodePostCursor } = require('../../../../utils/postCursor');
const { extractPostKeywords } = require('../../../../services/PostKeywordService');
const { normalizeUserRow } = require('./userRows');
const { normalizePostTags, normalizePostRow } = require('./postRows');
const { affinityMatchClauses, buildAffinityProjectionQuery, readAffinityProjection } = require('./affinityProjection');

const FORYOU_RELATIONSHIP_BATCH_COOLDOWN_MS = 60 * 1000;
// フォロー補完・親和性チャネルの結果は30秒を新しさの目安にし、期限切れ直後は
// 前回結果を返して裏で引き直す（stale-while-revalidate）。入力の署名が
// 変わったときは従来どおりその場で引き直す。
const CHANNEL_ROWS_FRESH_MS = 30 * 1000;
const CHANNEL_ROWS_STALE_MS = 5 * 60 * 1000;
const AFFINITY_HALF_LIFE_HOURS = 48;
// 反応（いいね・スター）による親和度の増減はまとめてから書き込む。
// 連打や取り消しを処理内で合算し、同じ行への UPDATE 回数を抑える。
const AFFINITY_FLUSH_INTERVAL_MS = Math.max(1000, Math.min(300000, Number(process.env.NYAITTER_AFFINITY_FLUSH_INTERVAL_MS) || 30000));
const AFFINITY_FLUSH_MAX_ENTRIES = 2000;

// 関連スコアの式。対象タグは重複を取り除いてあるため、タグごとの
// 存在判定の合計が共通タグ数と一致する。ジャンルも対象ごとに
// 包含判定で数え、候補側の重複を数えない。
function relatedCommonScoreSql(alias, targetTags, targetGenreIds, values) {
	const tagScore = targetTags.length > 0
		? targetTags.map((tag) => {
			values.push(tag);
			return `(${alias}.tags ? $${values.length})::int`;
		}).join(' + ')
		: '0';
	// ジャンルは対象ごとに包含判定で数える。候補側に同じジャンルが
	// 重複していても1件として数え、展開して数える形と一致する。
	const genreScore = targetGenreIds.length > 0
		? targetGenreIds.map((id) => {
			values.push(JSON.stringify([{ id }]));
			return `(${alias}.genres @> $${values.length}::jsonb)::int`;
		}).join(' + ')
		: '0';
	return `((${tagScore}) * 2 + ${genreScore})`;
}

const plainShare = a => `${a}.repost_to IS NOT NULL AND ${a}.id<>${a}.repost_to AND ${a}.scheduled_at IS NULL
	AND trim(COALESCE(${a}.content,''))='' AND COALESCE(${a}.attachments, 'null'::jsonb) IN ('null'::jsonb,'[]'::jsonb)
	AND COALESCE(${a}.post_options->>'isArticle','false') <> 'true'`;
const publicForValue = a => `${a}.group_id IS NULL AND ${a}.scheduled_at IS NULL AND NOT COALESCE(${a}.lock,false)
	AND COALESCE(${a}.post_options->>'visibility','public')='public'
	AND COALESCE(${a}.post_options->'visibilityTargets','[]'::jsonb)='[]'::jsonb`;
const publicValueAuthor = a => `${a}.id>0 AND NOT COALESCE(${a}.shadow,false)
	AND COALESCE(${a}."freeze",'')='' AND ${a}.account_operation IS NULL
	AND COALESCE(${a}.settings->>'lock','false') NOT IN ('true','1')`;

function relatedImpressionSumSql(alias) {
	return `(COALESCE(${alias}.impression_view_count, 0) + COALESCE(${alias}.impression_reaction_count, 0) + COALESCE(${alias}.impression_detail_count, 0))`;
}

function relatedScoreSql(alias, targetTags, targetGenreIds, values, metricAlias = alias) {
	return `(${relatedCommonScoreSql(alias, targetTags, targetGenreIds, values)} * 2`
		+ ` + ${relatedImpressionSumSql(metricAlias)} / 3.0)`;
}

// 並び替えだけに使う場合は、スコアを3倍した整数で比べると順序が一致し、
// 候補ごとの小数演算を避けられる。
function relatedScoreTimes3Sql(alias, targetTags, targetGenreIds, values, metricAlias = alias) {
	return `(${relatedCommonScoreSql(alias, targetTags, targetGenreIds, values)} * 6`
		+ ` + ${relatedImpressionSumSql(metricAlias)})`;
}

// 関連順の並び。スコア降順、同点は新しい順、最後は ID 降順。
function compareRelatedRows(a, b) {
	const scoreDiff = Number(b.related_score) - Number(a.related_score);
	if (scoreDiff !== 0) return scoreDiff;
	const timeDiff = (b.related_time ?? new Date(b.created_at).getTime())
		- (a.related_time ?? new Date(a.created_at).getTime());
	if (timeDiff !== 0) return timeDiff;
	return Number(b.id) - Number(a.id);
}

// The score window, follow supplement and affinity supplement hydrate the same columns.
const candidateFields = (timestamp = 'p.created_at') => `p.id, p.user_id, ${timestamp}, p.tags, p.genres, p.repost_to,
	COALESCE(p.like_count, 0)::int AS like_count,
	COALESCE(p.star_count, 0)::int AS star_count,
	COALESCE(p.repost_count, 0)::int AS repost_count,
	COALESCE(p.reply_count, 0)::int AS reply_count,
	COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty`;
const candidateOrder = 'ORDER BY p.created_at DESC, p.id DESC';
const seenAuthorJoin = 'LEFT JOIN users u ON u.id = p.user_id';
const deepOffsetThreshold = 16384;

// A group membership grants access to locked posts, not to shadowed authors.
// A missing author row is deliberately treated like the existing left join.
function candidateScope(viewerId, lockText = "(u.settings ->> 'lock')") {
	const shadow = 'COALESCE(u.shadow, false)';
	const locked = `(COALESCE(p.lock, false) OR COALESCE(${lockText}::boolean, false))`;
	if (viewerId == null) return `p.group_id IS NULL AND p.reply_to IS NULL AND NOT (${shadow} OR ${locked})`;
	return `p.reply_to IS NULL AND p.user_id != $1
		AND (p.group_id IS NULL OR EXISTS (SELECT 1 FROM group_memberships gm
			WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'))
		AND (EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.user_id)
			OR NOT (${shadow} OR (p.group_id IS NULL AND ${locked})))`;
}

function candidateWindow(viewerId, cursor, beforeId, limit, offset, excludedIds, presentIds) {
	const params = [];
	const bind = value => `$${params.push(value)}`;
	if (viewerId != null) bind(viewerId);
	const deep = viewerId != null && !cursor && beforeId == null && offset >= deepOffsetThreshold;
	// Deep OFFSET must still count every eligible row. Project only indexed fields while
	// counting and let PG memoize the access flags of authors actually encountered.
	// Scanning all users to build denied-ID sets regresses badly on sparse author populations.
	const authorJoin = deep ? `LEFT JOIN LATERAL (
		SELECT a.shadow, a.settings ->> 'lock' AS lock_text FROM users a
		WHERE a.id = p.user_id OFFSET 0
	) u ON true` : seenAuthorJoin;
	let scope = candidateScope(viewerId, deep ? 'u.lock_text' : undefined);
	if (cursor) scope += ` AND (p.created_at, p.id) < (${bind(cursor.createdAt)}, ${bind(cursor.id)})`;
	else if (beforeId != null) scope += ` AND p.id < ${bind(beforeId)}`;
	const tail = `LIMIT ${bind(limit)}` + (!cursor && beforeId == null ? ` OFFSET ${bind(offset)}` : '');
	if (excludedIds.length) scope += ` AND p.user_id <> ALL(${bind(excludedIds)}::int[])`;
	if (presentIds?.size) scope += ` AND p.id <> ALL(${bind([...presentIds])}::int[])`;
	const window = `FROM posts p ${authorJoin} WHERE ${scope} ${candidateOrder} ${tail}`;
	// Keep PG's exact microseconds for an internal continuation; pg's Date parser
	// otherwise drops them. This single timestamp column still feeds the same scorer.
	const fields = candidateFields('p.created_at::text AS created_at');
	const query = deep
		? `WITH page AS MATERIALIZED (SELECT p.id ${window})
		   SELECT ${fields} FROM page JOIN posts p ON p.id = page.id ${candidateOrder}`
		: `SELECT ${fields} ${window}`;
	return { query, params };
}

function firstPositiveIds(values, limit) {
	const ids = [];
	for (const id of values) {
		if (!Number.isSafeInteger(id) || id <= 0) continue;
		ids.push(id);
		if (ids.length === limit) break;
	}
	return ids;
}

// 配列の上限を超えたら切り捨てず、DB側でフォロー関係をたどる。
function extendedFollowRows(pool, viewerId, follows, candidateIds, useGraph = false) {
	const arrayLimit = 20000;
	const followIds = firstPositiveIds(follows, arrayLimit + 1);
	if (!followIds.length) return { rows: [] };
	if (useGraph || followIds.length > arrayLimit) {
		return pool.query(
			`SELECT cand.id AS user_id
			 FROM unnest($2::int[]) AS cand(id)
			 WHERE EXISTS (
			   SELECT 1 FROM follows f2
			   JOIN follows f1 ON f1.follower_id = $1 AND f1.following_id = f2.follower_id
			   WHERE f2.following_id = cand.id
			 )`,
			[viewerId, candidateIds],
		);
	}
	return pool.query(
		`SELECT cand.id AS user_id
		 FROM unnest($2::int[]) AS cand(id)
		 WHERE EXISTS (
		   SELECT 1 FROM follows f2
		   WHERE f2.follower_id = ANY($1::int[]) AND f2.following_id = cand.id
		 )`,
		[followIds, candidateIds],
	);
}

// ゲストの先頭窓だけ番兵込みで共有する。小さい窓で末尾まで読めた場合は大きい窓にも足りる。
async function guestCandidateRows(cache, limit, now, load) {
	if (cache.expiresAt > now && cache.rows.length && (cache.limit >= limit || cache.rows.length < cache.limit)) {
		return cache.rows;
	}
	if (cache.pending?.limit >= limit) return cache.pending.promise;
	const pending = { limit, promise: load() };
	cache.pending = pending;
	try {
		const rows = await pending.promise;
		if (cache.pending === pending) {
			cache.rows = rows;
			cache.limit = limit;
			cache.expiresAt = now + 30000;
		}
		return rows;
	} finally {
		if (cache.pending === pending) cache.pending = null;
	}
}

// 閲覧者別に共有するのはフォロー補完と親和性だけ。主窓・可視性・採点は要求ごとに扱う。
function recommendationChannels(cache, viewerId, inputs, now, load) {
	const signature = JSON.stringify(inputs);
	let entry = cache.get(viewerId);
	if (entry?.signature !== signature) {
		if (!entry && cache.size >= 256) cache.delete(cache.keys().next().value);
		entry = { signature, rows: null, expiresAt: 0, pending: null };
		cache.set(viewerId, entry);
	}
	if (entry.rows && entry.expiresAt > now) return entry.rows;
	const usable = entry.rows && entry.expiresAt > now - CHANNEL_ROWS_STALE_MS;
	if (!entry.pending) {
		// Only the caller who starts a blocking miss owns the per-channel waits;
		// coalesced callers observe the shared wait, stale refreshes are detached.
		const pending = Promise.resolve().then(() => load(!usable)).then(({ rows, cacheable }) => {
			if (cacheable && cache.get(viewerId) === entry) {
				entry.rows = rows;
				entry.expiresAt = now + CHANNEL_ROWS_FRESH_MS;
			}
			return rows;
		}).finally(() => {
			entry.pending = null;
			if (!entry.rows && cache.get(viewerId) === entry) cache.delete(viewerId);
		});
		entry.pending = pending;
		// Detached refreshes have no waiting HTTP request to receive a rejection.
		if (usable) pending.catch(() => {});
	}
	return usable ? entry.rows : entry.pending;
}

// 同じ本文を並行して扱う間だけ抽出を共有する。結果や本文は処理後に保持しない。
const pendingFeedbackKeywords = new Map();
function feedbackKeywords(body) {
	let pending = pendingFeedbackKeywords.get(body);
	if (!pending) {
		pending = extractPostKeywords(body).then(normalizePostTags).finally(() => pendingFeedbackKeywords.delete(body));
		pendingFeedbackKeywords.set(body, pending);
	}
	return pending;
}

const methods = {
	async getRecommendedUsers(limit = 3, excludedUserId = null) {
		const normalizedLimit = Math.min(Math.max(Number(limit) || 3, 1), 100);
		const values = [normalizedLimit];
		const conditions = ["id > 0", "(shadow IS NULL OR shadow = false)", "(COALESCE(\"freeze\", '') = '')", "(auth_provider IS NULL OR auth_provider <> 'imposter')"];
		if (excludedUserId != null && Number.isSafeInteger(Number(excludedUserId))) {
			conditions.push(`id <> $${values.push(Number(excludedUserId))}`);
		}
		const { rows } = await this.pool.query(
			`SELECT *
			 FROM users
			 WHERE ${conditions.join(' AND ')}
			 ORDER BY created_at DESC, id ASC
			 LIMIT $1`,
			values,
		);
		return rows.map(normalizeUserRow);
	},

	// フォローの集合を1回で取得する（配信・候補の判定に使うため切り捨てない）。
	// 極端な件数でも1回の取得量が膨らみすぎないよう安全上限を置く。
	async _getAllFollowIdRows(userId, startOffset = 0, maxRows = 50000) {
		const FOLLOW_ID_ROWS_MAX = 50000;
		const offset = Math.max(0, Math.trunc(Number(startOffset)) || 0);
		const remaining = Math.min(maxRows, FOLLOW_ID_ROWS_MAX - offset);
		if (remaining <= 0) return [];
		const { rows } = await this.pool.query(
			'SELECT following_id FROM follows WHERE follower_id = $1 ORDER BY created_at DESC, following_id ASC LIMIT $2 OFFSET $3',
			[Number(userId), remaining, offset],
		);
		return rows;
	},

	_invalidateAffinityCaches(userId = null, kind = null) {
		const caches = kind === 'keyword' ? [this._affinityCache]
			: kind === 'genre' ? [this._genreAffinityCache] : [this._affinityCache,this._genreAffinityCache];
		for (const cache of caches) {
			if (userId == null) cache?.clear();
			else cache?.invalidate(Number(userId));
		}
	},

	_getTopAffinityRows(userId, kind) {
		const genre = kind === 'genre';
		const field = genre ? '_genreAffinityCache' : '_affinityCache';
		const cache = this[field] || (this[field] = new RefreshAheadCache({freshMs:60000, staleMs:60000, maxEntries:256}));
		const sql = genre
			? 'SELECT genre, score, updated_at FROM user_genre_affinities WHERE user_id = $1 ORDER BY score DESC LIMIT 200'
			: 'SELECT keyword, score, updated_at FROM user_keyword_affinities WHERE user_id = $1 ORDER BY score DESC LIMIT 200';
		return cache.get(Number(userId), async () => {
			const {rows} = await this.pool.query(sql, [Number(userId)]);
			return {rows};
		});
	},

	async getUserRecommendationProfile(userId, options = {}) {
		const id = Number(userId);
		if (!Number.isSafeInteger(id) || id <= 0) {
			return {
				affinities: [], genreAffinities: [], follows: [], extendedFollows: [], reacted: [],
				dislikedPostIds: [], dislikedAuthors: [], blockedAuthors: [],
			};
		}
		const includeGenreAffinities = options.includeGenreAffinities !== false;
		await this._flushPendingAffinityForUser(id, includeGenreAffinities ? null : 'keyword');
		const followPromise = this._getAllFollowIdRows(id).then(rows => rows.map(row => Number(row.following_id)));
		// 拡張フォローは候補の著者についてだけ判定する。全二段先を
		// 列挙するとフォロー先の数に比例して重くなり、上限で切り捨てると
		// 候補の著者が偶然外れる。候補が渡されない呼び出しでは従来どおり
		// 上限付きで列挙する。空の候補では判定自体を行わない。
		// 判定はフォロー先の一覧を渡し、候補のフォロワーの中にいるかで
		// 行う。見つかった時点で止められるため、二段先の全列挙より軽い。
		const extendedPromise = Array.isArray(options?.extendedCandidateIds)
			? (async () => {
				const candidateIds = [...new Set(options.extendedCandidateIds.map(Number)
					.filter((candidateId) => Number.isSafeInteger(candidateId) && candidateId > 0 && candidateId !== id))];
				if (candidateIds.length === 0) return { rows: [] };
				return extendedFollowRows(this.pool, id, await followPromise, candidateIds);
			})()
			: this.pool.query(
				`SELECT DISTINCT f2.following_id AS user_id
				 FROM follows f1
				 JOIN follows f2 ON f2.follower_id = f1.following_id
				 WHERE f1.follower_id = $1 AND f2.following_id <> $1
				 LIMIT 1000`,
				[id],
			);
		const [affinityResult, genreAffinityResult, follows, extendedResult, reactionResult, feedback, user, muteIds] = await Promise.all([
			this._getTopAffinityRows(id, 'keyword'),
			includeGenreAffinities ? this._getTopAffinityRows(id, 'genre').catch(() => ({rows: []})) : { rows: [] },
			followPromise,
			extendedPromise,
			this.pool.query(
				`SELECT post_id FROM (
					(SELECT post_id, created_at FROM likes WHERE user_id = $1 AND created_at IS NOT NULL ORDER BY created_at DESC NULLS LAST LIMIT 100)
					UNION ALL
					(SELECT post_id, created_at FROM stars WHERE user_id = $1 AND created_at IS NOT NULL ORDER BY created_at DESC NULLS LAST LIMIT 100)
					UNION ALL
					(SELECT post_id, created_at FROM reposts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
				) _r`,
				[id],
			),
			this.getPostFeedbackForUser(id).catch(() => ({ postIds: [], authorIds: [] })),
			this.getUserById(id).catch(() => null),
			this.getMuteIds(id).catch(() => []),
		]);
		const directFollows = new Set(follows);
		const extendedFollows = new Set();
		for (const row of extendedResult.rows || []) {
			const candidateId = Number(row.user_id);
			if (Number.isSafeInteger(candidateId) && !directFollows.has(candidateId)) extendedFollows.add(candidateId);
		}
		return {
			affinities: (affinityResult.rows || []).map((row) => ({
				keyword: row.keyword,
				score: Number(row.score) || 0,
				updated_at: row.updated_at,
			})),
			genreAffinities: (genreAffinityResult.rows || []).map((row) => ({
				genre: row.genre,
				score: Number(row.score) || 0,
				updated_at: row.updated_at,
			})),
			follows,
			extendedFollows: [...extendedFollows],
			reacted: [...new Set((reactionResult.rows || []).map((row) => Number(row.post_id)).filter(Number.isSafeInteger))],
			dislikedPostIds: feedback?.postIds || [],
			dislikedAuthors: feedback?.authorIds || [],
			dislikedAuthorCounts: feedback?.authorCounts || new Map(),
			negativeTagCounts: feedback?.tagCounts || new Map(),
			blockedAuthors: normalizeBlockList(user?.block, id),
			mutedAuthors: muteIds || [],
		};
	},

	// おすすめ合図の判定だけに使う軽量プロファイル。反応・評価・ミュートは読まない。
	async getForyouRelevanceProfile(userId) {
		return this._getForyouRelevanceProfile(userId);
	},

	// 発行元が同じ合図で必要とする閲覧者だけ。同点の並び順が結果に影響する
	// 親和性2系統のSQLはまとめず、決定的なフォロー1ページ目とブロックだけを読む。
	getForyouRelevanceProfiles(userIds) {
		const ids = [...new Set(userIds.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (ids.length > 8) throw new RangeError('Too many foryou relevance profiles');
		const retryAt = this.foryouRelationshipBatchRetryAt;
		if (ids.length < 2 || retryAt > Date.now() || this.foryouRelationshipBatchProbePending) {
			return new Map(ids.map((id) => [id, this.getForyouRelevanceProfile(id)]));
		}
		// 復旧確認の間は他のバッチを積まず、通常の閲覧者別クエリを使う。
		const probing = retryAt > 0;
		if (probing) this.foryouRelationshipBatchProbePending = true;
		const relationships = Promise.resolve().then(() => this.pool.query(
			`SELECT viewer.id,
				(SELECT block FROM users WHERE users.id = viewer.id LIMIT 1) AS block,
				ARRAY(SELECT following_id FROM follows WHERE follower_id = viewer.id
				ORDER BY created_at DESC, following_id ASC LIMIT 500
				) AS following_ids
			FROM unnest($1::integer[]) AS viewer(id)`,
			[ids],
		)).then(({ rows }) => new Map(rows.map((row) => [Number(row.id), row])))
			.then((rows) => {
				// 発生済みの別バッチの遅い成功や、新しい障害で延長された待機を消さない。
				if (probing && retryAt === this.foryouRelationshipBatchRetryAt) {
					this.foryouRelationshipBatchRetryAt = 0;
				}
				return rows;
			})
			.catch(() => {
				this.foryouRelationshipBatchRetryAt = Math.max(
					this.foryouRelationshipBatchRetryAt,
					Date.now() + FORYOU_RELATIONSHIP_BATCH_COOLDOWN_MS,
				);
				return null;
			})
			.finally(() => {
				if (probing) this.foryouRelationshipBatchProbePending = false;
			});
		return new Map(ids.map((id) => [
			id, this._getForyouRelevanceProfile(id, relationships),
		]));
	},

	async _getForyouRelevanceProfile(userId, relationships = null) {
		const id = Number(userId);
		if (!Number.isSafeInteger(id) || id <= 0) {
			return { follows: [], affinities: [], genreAffinities: [], blockedAuthors: [] };
		}
		await this._flushPendingAffinityForUser(id);
		const fallbackFollows = (offset = 0) => this._getAllFollowIdRows(id, offset)
			.then((rows) => rows.map((row) => Number(row.following_id)));
		// ブロックが確認できなければおすすめ合図を送らない。空リストとして扱わない。
		const fallbackBlocks = () => this.pool.query('SELECT block FROM users WHERE id = $1 LIMIT 1', [id])
			.then(({ rows }) => rows[0]?.block);
		const relationship = relationships?.then((rows) => rows?.get(id));
		const [follows, affinityResult, genreAffinityResult, block] = await Promise.all([
			relationship ? relationship.then(async (row) => {
				if (!Array.isArray(row?.following_ids)) return fallbackFollows();
				const firstPage = row.following_ids.map(Number);
				if (firstPage.length < 500) return firstPage;
				return firstPage.concat(await fallbackFollows(500));
			}) : fallbackFollows(),
			this._getTopAffinityRows(id, 'keyword'),
			this._getTopAffinityRows(id, 'genre').catch(() => ({rows: []})),
			relationship ? relationship.then((row) => (
				row && Object.hasOwn(row, 'block') ? row.block : fallbackBlocks()
			)) : fallbackBlocks(),
		]);
		return {
			follows,
			affinities: (affinityResult.rows || []).map((row) => ({
				keyword: row.keyword,
				score: Number(row.score) || 0,
				updated_at: row.updated_at,
			})),
			genreAffinities: (genreAffinityResult.rows || []).map((row) => ({
				genre: row.genre,
				score: Number(row.score) || 0,
				updated_at: row.updated_at,
			})),
			blockedAuthors: normalizeBlockList(block, id),
		};
	},

	// 親和度を現在の投稿・いいね・スター・「興味なし」から再導出して置き換える。
	// 集計は SQL 側で行い、投稿や反応をメモリに載せない。
	// 加算規則は通常経路と同一で、削除済み投稿への反応や消えた投稿の分は残らない。
	async recomputeUserAffinities({ dryRun = false } = {}) {
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			await client.query(
				'CREATE TEMP TABLE _affinity_contrib (kind text, user_id int, key text, delta numeric, at timestamptz) ON COMMIT DROP',
			);
			const postTagKeys = `SELECT DISTINCT p.id, p.user_id, t AS key, p.created_at AS at
				FROM posts p, jsonb_array_elements_text(COALESCE(p.tags, '[]'::jsonb)) t`;
			const postGenreKeys = `SELECT DISTINCT id, user_id, key, at FROM (
					SELECT p.id, p.user_id, g->>'id' AS key, p.created_at AS at
					FROM posts p, jsonb_array_elements(COALESCE(p.genres, '[]'::jsonb)) g
					WHERE g->>'id' IS NOT NULL
					UNION ALL
					SELECT p.id, p.user_id, (g->>'id') || '/' || (m->>'id') AS key, p.created_at AS at
					FROM posts p, jsonb_array_elements(COALESCE(p.genres, '[]'::jsonb)) g,
						jsonb_array_elements(COALESCE(g->'minis', '[]'::jsonb)) m
					WHERE g->>'id' IS NOT NULL AND m->>'id' IS NOT NULL
				) genre_keys`;
			// 投稿ごとのキーは一度だけ展開して使い回す。
			await client.query(
				'CREATE TEMP TABLE _post_keys (post_id bigint, author_id int, kind text, key text, at timestamptz) ON COMMIT DROP',
			);
			await client.query(
				`INSERT INTO _post_keys (post_id, author_id, kind, key, at)
				 SELECT id, user_id, 'keyword', key, at FROM (${postTagKeys}) tag_keys`,
			);
			await client.query(
				`INSERT INTO _post_keys (post_id, author_id, kind, key, at)
				 SELECT id, user_id, 'genre', key, at FROM (${postGenreKeys}) genre_key_rows`,
			);
			await client.query('CREATE INDEX _post_keys_post_id_idx ON _post_keys (post_id)');
			await client.query(
				`INSERT INTO _affinity_contrib (kind, user_id, key, delta, at)
				 SELECT kind, author_id, key, COUNT(*)::numeric, MAX(at) FROM _post_keys GROUP BY kind, author_id, key`,
			);
			const insertContrib = async (kind, sourceSql, deltaExpr) => {
				await client.query(
					`INSERT INTO _affinity_contrib (kind, user_id, key, delta, at)
					 SELECT $1, s.user_id, k.key, ${deltaExpr}, MAX(s.at)
					 FROM _post_keys k JOIN (${sourceSql}) s ON s.post_id = k.post_id
					 WHERE k.kind = $1
					 GROUP BY s.user_id, k.key`,
					[kind],
				);
			};
			await insertContrib('keyword', 'SELECT post_id, user_id, created_at AS at FROM likes WHERE created_at IS NOT NULL', 'COUNT(*)::numeric');
			await insertContrib('genre', 'SELECT post_id, user_id, created_at AS at FROM likes WHERE created_at IS NOT NULL', 'COUNT(*)::numeric');
			await insertContrib('keyword', 'SELECT post_id, user_id, created_at AS at FROM stars WHERE created_at IS NOT NULL', '(3 * COUNT(*))::numeric');
			await insertContrib('genre', 'SELECT post_id, user_id, created_at AS at FROM stars WHERE created_at IS NOT NULL', '(3 * COUNT(*))::numeric');
			// 本文から補うキーは「興味なし」だけで使う。投稿・いいね・スターには加算しない。
			await client.query(
				`DECLARE affinity_tagless NO SCROLL CURSOR FOR
				 SELECT p.id, COALESCE(NULLIF(p.view_content, ''), p.content, '') AS body
				 FROM posts p WHERE jsonb_array_length(COALESCE(p.tags, '[]'::jsonb)) = 0
				   AND EXISTS (SELECT 1 FROM post_feedback pf WHERE pf.post_id = p.id AND pf.kind = 'not_interested')`,
			);
			while (true) {
				const { rows } = await client.query('FETCH FORWARD 64 FROM affinity_tagless');
				if (!rows.length) break;
				const ids = [];
				const keys = [];
				for (const post of rows) {
					for (const key of await feedbackKeywords(post.body)) {
						ids.push(post.id);
						keys.push(key);
					}
				}
				if (keys.length) {
					await client.query(
						`INSERT INTO _post_keys (post_id, kind, key)
						 SELECT post_id, 'keyword', key FROM unnest($1::bigint[], $2::text[]) AS t(post_id, key)`,
						[ids, keys],
					);
				}
			}
			await client.query('CLOSE affinity_tagless');
			await insertContrib('keyword', "SELECT post_id, user_id, created_at AS at FROM post_feedback WHERE kind = 'not_interested'", '(-15 * COUNT(*))::numeric');
			await insertContrib('genre', "SELECT post_id, user_id, created_at AS at FROM post_feedback WHERE kind = 'not_interested'", '(-15 * COUNT(*))::numeric');

			await client.query(
				`CREATE TEMP TABLE _affinity_derived (kind text, user_id int, key text, score numeric, updated_at timestamptz) ON COMMIT DROP`,
			);
			await client.query(
				`INSERT INTO _affinity_derived
				 SELECT kind, user_id, key, SUM(delta), MAX(at) FROM _affinity_contrib
				 GROUP BY kind, user_id, key HAVING SUM(delta) > 0`,
			);

			const diffFor = async (table, keyColumn, kind) => {
				const { rows } = await client.query(
					`SELECT
						(SELECT COUNT(*)::int FROM ${table}) AS rows_before,
						(SELECT COUNT(*)::int FROM _affinity_derived WHERE kind = $1) AS rows_after,
						(SELECT COUNT(*)::int FROM _affinity_derived d WHERE d.kind = $1
							AND NOT EXISTS (SELECT 1 FROM ${table} c WHERE c.user_id = d.user_id AND c.${keyColumn} = d.key)) AS added,
						(SELECT COUNT(*)::int FROM ${table} c WHERE NOT EXISTS
							(SELECT 1 FROM _affinity_derived d WHERE d.kind = $1 AND d.user_id = c.user_id AND d.key = c.${keyColumn})) AS removed,
						(SELECT COUNT(*)::int FROM _affinity_derived d JOIN ${table} c
							ON c.user_id = d.user_id AND c.${keyColumn} = d.key WHERE d.kind = $1 AND c.score <> d.score) AS changed,
						(SELECT COALESCE(MAX(score), 0) FROM ${table}) AS max_before,
						(SELECT COALESCE(MAX(score), 0) FROM _affinity_derived WHERE kind = $1) AS max_after`,
					[kind],
				);
				const row = rows[0];
				return {
					rowsBefore: row.rows_before,
					rowsAfter: row.rows_after,
					added: row.added,
					removed: row.removed,
					changed: row.changed,
					maxScoreBefore: Number(row.max_before) || 0,
					maxScoreAfter: Number(row.max_after) || 0,
				};
			};
			const summary = {
				dryRun: Boolean(dryRun),
				keyword: await diffFor('user_keyword_affinities', 'keyword', 'keyword'),
				genre: await diffFor('user_genre_affinities', 'genre', 'genre'),
			};

			if (dryRun) {
				await client.query('ROLLBACK');
				return summary;
			}
			await client.query('DELETE FROM user_keyword_affinities');
			await client.query(
				`INSERT INTO user_keyword_affinities (user_id, keyword, score, updated_at)
				 SELECT user_id, key, score, COALESCE(updated_at, NOW()) FROM _affinity_derived WHERE kind = 'keyword'`,
			);
			await client.query('DELETE FROM user_genre_affinities');
			await client.query(
				`INSERT INTO user_genre_affinities (user_id, genre, score, updated_at)
				 SELECT user_id, key, score, COALESCE(updated_at, NOW()) FROM _affinity_derived WHERE kind = 'genre'`,
			);
			await client.query('COMMIT');
			this._invalidateAffinityCaches();
			return summary;
		} catch (error) {
			try { await client.query('ROLLBACK'); } catch (_) { /* 接続側の失敗時は無視する */ }
			throw error;
		} finally {
			client.release();
		}
	},

	async withRecommendationPosts(ids, consume, { lock = false, generation } = {}) {
		const query = `SELECT p.id, p.content, p.lock, p.age_rating, p.mask, p.group_id, p.scheduled_at,
			p.reply_to, p.repost_to, p.user_id, p.created_at, u.settings, u.shadow, u."freeze", u.account_operation,
			u.auth_provider, f.revision AS feature_revision, f.feature
			FROM posts p JOIN users u ON u.id = p.user_id
			LEFT JOIN post_recommendation_features f ON f.post_id = p.id AND f.generation = $2
				AND f.expires_at > now() WHERE p.id = ANY($1::int[])
			  AND ${publicForValue('p')} AND ${publicValueAuthor('u')}`;
		const read = async (client, suffix, store) => {
			const { rows } = await client.query(query + suffix, [ids, generation]);
			return consume(rows.map(row => ({
				post: row,
				author: {
					settings: row.settings, shadow: row.shadow, freeze: row.freeze,
					account_operation: row.account_operation, auth_provider: row.auth_provider,
				},
				stored: row.feature_revision != null ? { revision: row.feature_revision, feature: row.feature } : null,
			})), store);
		};
		if (!lock) return read(this.pool, '');
		const client = await this.pool.connect();
		try {
			await client.query('BEGIN');
			await client.query("SET LOCAL lock_timeout = '250ms'");
			const store = async (entries, ttl, capacity) => {
				if (!entries.length) return;
				await client.query(`
					INSERT INTO post_recommendation_features (post_id, generation, revision, feature, expires_at)
					SELECT id, $2, revision, feature, clock_timestamp() + $3 * INTERVAL '1 millisecond'
					FROM jsonb_to_recordset($1::jsonb) AS entry(id integer, revision text, feature jsonb)
					ON CONFLICT (post_id) DO UPDATE SET generation = EXCLUDED.generation, revision = EXCLUDED.revision,
						feature = EXCLUDED.feature, expires_at = EXCLUDED.expires_at`, [JSON.stringify(entries), generation, ttl]);
				await client.query(`
					DELETE FROM post_recommendation_features WHERE post_id IN (
						SELECT post_id FROM post_recommendation_features
						WHERE expires_at <= clock_timestamp() OR (expires_at, post_id) <= (
							SELECT expires_at, post_id FROM post_recommendation_features
							ORDER BY expires_at DESC, post_id DESC OFFSET $1 LIMIT 1
						) FOR UPDATE SKIP LOCKED
					)`, [capacity]);
			};
			const result = await read(client, ' ORDER BY p.id FOR NO KEY UPDATE OF p NOWAIT FOR SHARE OF u NOWAIT', store);
			await client.query('COMMIT');
			return result;
		} catch (error) {
			await client.query('ROLLBACK');
			throw error;
		} finally {
			client.release();
		}
	},

	// おすすめ採点用に、採点が読む列だけを返す。
	async getRecentPostScoringRows(limit = 30) {
		const safeLimit = Math.min(Math.max(Number(limit) || 30, 1), 100);
		// Walk recent roots in index order. Check the author only for eligible posts;
		// driving from users and sorting every author's posts scales with the whole corpus.
		const { rows } = await this.pool.query(
			`SELECT p.id, p.user_id, p.created_at, p.like_count, p.star_count, p.repost_count, p.reply_count,
				p.tags, p.genres, p.recommendation_penalty
			 FROM posts p
			 WHERE p.group_id IS NULL AND p.reply_to IS NULL
			   AND CASE WHEN p.repost_to IS NULL AND ${publicForValue('p')} THEN EXISTS (
			       SELECT 1 FROM users u WHERE u.id=p.user_id AND ${publicValueAuthor('u')}
			         AND u.auth_provider IS DISTINCT FROM 'imposter'
			   ) ELSE false END
			 ORDER BY p.created_at DESC, p.id DESC LIMIT $1`,
			[safeLimit],
		);
		return rows.map(normalizePostRow);
	},

	_invalidateRepostEvidence(postId) {
		if (!this._repostEvidenceCache) return;
		this._repostEvidenceCache.delete(Number(postId));
		this._repostEvidenceEpoch = (this._repostEvidenceEpoch || 0) + 1;
	},

	async getRecommendationValueEvidence(posts) {
		const epoch = this._repostEvidenceEpoch;
		const authors = new Map();
		const sample = new Map();
		const repostCounts = new Map();
		const saved = new Map();
		const inspect = [];
		this._repostEvidenceCache ||= new MemoryBoundedCache({ maxSize: 4096, ttlMs: 15000 });
		for (const p of posts) {
			const id = Number(p.id);
			if (!Number.isSafeInteger(id) || id <= 0 || authors.has(id)) continue;
			const author = Number(p.user_id ?? p.userId) || 0;
			const declared = p.repost_count ?? p.repostCount;
			const total = declared == null ? null : Number(declared);
			authors.set(id, author);
			repostCounts.set(id, total);
			const entry = this._repostEvidenceCache.get(id);
			if (entry && entry.total === total && entry.author === author) saved.set(id, entry.reposts);
			else sample.set(id, author);
			if ((p.repost_to ?? p.repostTo) != null || (!Object.hasOwn(p,'repost_to') && !Object.hasOwn(p,'repostTo'))
				|| saved.get(id)?.length) inspect.push(id);
		}
		if (!authors.size) return new Map();
		// A recent verified empty endorsement sample on known non-wrappers needs
		// only live impression metrics. A missing/deferred projection never qualifies.
		const ids = [...authors.keys()];
		const { rows } = !sample.size && !inspect.length ? await this.pool.query(`
			/* cached_empty_public_reposts */
			SELECT req.id,m.impression_view_count,m.impression_reaction_count,m.impression_detail_count
			FROM unnest($1::int[]) req(id) LEFT JOIN LATERAL (
				SELECT impression_view_count,impression_reaction_count,impression_detail_count
				FROM post_impression_metrics WHERE post_id=req.id LIMIT 1
			) m ON true`, [ids]) : await this.pool.query(`
			WITH sampled AS MATERIALIZED (
				SELECT c.id,c.author,r.* FROM unnest($2::int[], $3::int[]) c(id, author)
				CROSS JOIN LATERAL (SELECT r.id AS event,r.user_id,r.created_at,${plainShare('r')} AND ${publicForValue('r')} AS eligible
					FROM posts r WHERE r.repost_to=c.id ORDER BY r.created_at DESC,r.id DESC LIMIT 32) r
			), candidates AS MATERIALIZED (
				SELECT candidate.id, p.user_id, CASE WHEN ${plainShare('p')} THEN p.repost_to END AS source,
					${publicForValue('p')} AND ${publicValueAuthor('au')} AS public
				FROM (SELECT id FROM sampled UNION SELECT unnest($4::int[])) candidate
				JOIN LATERAL (SELECT p.id,p.user_id,p.repost_to,p.content,p.attachments,p.scheduled_at,p.post_options,p.group_id,p.lock
					FROM posts p WHERE p.id=candidate.id LIMIT 1) p ON true LEFT JOIN users au ON au.id=p.user_id
			), distinct_shares AS (
				SELECT DISTINCT ON(s.id,s.user_id) s.id,s.user_id,s.created_at,s.event
				FROM sampled s JOIN users u ON u.id=s.user_id JOIN candidates c ON c.id=s.id
				WHERE s.eligible AND c.public AND s.user_id<>s.author AND ${publicValueAuthor('u')}
				ORDER BY s.id,s.user_id,s.created_at DESC,s.event DESC
			), endorsements AS MATERIALIZED (
				SELECT * FROM (SELECT d.*,row_number() OVER(PARTITION BY id ORDER BY created_at DESC,event DESC) AS r
					FROM distinct_shares d) ranked WHERE r<=8
			), share_actor_ids AS MATERIALIZED (
				SELECT user_id FROM endorsements UNION SELECT user_id FROM candidates WHERE source IS NOT NULL
			), actor_history AS MATERIALIZED (
				SELECT a.user_id,h.repost_to,h.eligible FROM share_actor_ids a
				CROSS JOIN LATERAL (SELECT p.repost_to,${plainShare('p')} AND ${publicForValue('p')} AS eligible
					FROM posts p WHERE p.user_id=a.user_id AND p.created_at>now()-interval '30 days'
					ORDER BY p.created_at DESC,p.id DESC LIMIT 64) h
			), frequency AS MATERIALIZED (
				SELECT v.user_id,LEAST(32,count(DISTINCT v.repost_to))::int AS n FROM actor_history v
				JOIN posts src ON src.id=v.repost_to JOIN users su ON su.id=src.user_id JOIN users ru ON ru.id=v.user_id
				WHERE v.eligible AND v.user_id<>src.user_id AND ${publicForValue('src')} AND ${publicValueAuthor('su')} AND ${publicValueAuthor('ru')}
				GROUP BY v.user_id
			), repost_value AS (
				SELECT e.id,json_agg(json_build_array(e.user_id,f.n) ORDER BY e.user_id) AS actors
				FROM endorsements e LEFT JOIN frequency f USING(user_id) GROUP BY e.id
			)
			SELECT req.id,c.public,c.source,w.n AS sharer_count,m.impression_view_count,m.impression_reaction_count,
				m.impression_detail_count,v.actors FROM unnest($1::int[]) req(id) LEFT JOIN candidates c ON c.id=req.id LEFT JOIN LATERAL (
				SELECT impression_view_count,impression_reaction_count,impression_detail_count
				FROM post_impression_metrics WHERE post_id=req.id LIMIT 1
			) m ON true LEFT JOIN repost_value v ON v.id=c.id
			LEFT JOIN frequency w ON c.source IS NOT NULL AND w.user_id=c.user_id`,
			[ids, [...sample.keys()], [...sample.values()], inspect],
		);
		return new Map(rows.map(row => {
			const id = Number(row.id);
			const reposts = !row.public ? [] : saved.get(id) ?? (row.actors || []).map(([actorId, recentCount]) => ({ actorId: Number(actorId), recentCount }));
			if (!saved.has(id) && epoch === this._repostEvidenceEpoch) this._repostEvidenceCache.set(id, { total: repostCounts.get(id), author: authors.get(id), reposts });
			return [id, { reach: Number(row.impression_view_count) || 0, reactors: Number(row.impression_reaction_count) || 0,
				details: Number(row.impression_detail_count) || 0, sourceId: Number(row.source) || null,
				sharerRecentCount: Number(row.sharer_count) || 0, reposts }];
		}));
	},

	async getRecommendedPostIds({ recommendationHead = null, viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, candidateTrace = null } = {}) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const normalizedOffset = decodedCursor ? 0 : Math.max(0, Number(offset) || 0);
		const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
			? Number(beforeId)
			: null;
		const parsedViewerId = Number(viewerId);
		const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;
		candidateTrace?.step('affinity_flush');
		if (validViewerId != null) await this._flushPendingAffinityForUser(validViewerId);
		candidateTrace?.step('viewer_profile');
		const observe = (name, task) => candidateTrace ? candidateTrace.observe(name, task) : task;

		// Score a wider, bounded recent window. This keeps DB work predictable while
		// giving personalization enough candidates to make a meaningful difference.
		const candidateLimit = Math.min(800, Math.max(240, normalizedLimit * 8)) + 1;

		if (!this._followCache) this._followCache = new Map();
		if (!this._feedbackCache) this._feedbackCache = new Map();
		if (!this._blockCache) this._blockCache = new Map();
		if (!this._muteCache) this._muteCache = new Map();
		if (!this._popularPostsCache) this._popularPostsCache = { posts: [], expiresAt: 0 };
		const now = Date.now();

		let keywordProfile = new Map();
		let genreProfile = new Map();
		let directFollows = new Set();
		const followWindowSize = 300; // existing supplemental channel budget
		let hasMoreFollows = false;
		let extendedFollows = new Set();
		let dislikedPostIds = new Set();
		let dislikedAuthors = new Set();
		let dislikedAuthorCounts = new Map();
		let negativeTagCounts = new Map();
		let blockedAuthors = new Set();
		let mutedAuthors = new Set();

		if (validViewerId != null) {
			const cachedFollows = this._followCache.get(validViewerId);
			const cachedFeedback = this._feedbackCache.get(validViewerId);
			const cachedBlock = this._blockCache.get(validViewerId);
			const cachedMute = this._muteCache.get(validViewerId);

			if (cachedFollows && cachedFollows.expiresAt > now) {
				directFollows = cachedFollows.follows;
				hasMoreFollows = cachedFollows.hasMore === true;
			}
			if (cachedFeedback && cachedFeedback.expiresAt > now) {
				dislikedPostIds = cachedFeedback.postIds;
				dislikedAuthors = cachedFeedback.authorIds;
				dislikedAuthorCounts = cachedFeedback.authorCounts || new Map();
				negativeTagCounts = cachedFeedback.tagCounts || new Map();
			}
			if (cachedBlock && cachedBlock.expiresAt > now) blockedAuthors = cachedBlock.blocks;
			if (cachedMute && cachedMute.expiresAt > now) mutedAuthors = cachedMute.mutes;

			const needsFollows = !cachedFollows || cachedFollows.expiresAt <= now;
			const needsFeedback = !cachedFeedback || cachedFeedback.expiresAt <= now;
			const needsBlock = !cachedBlock || cachedBlock.expiresAt <= now;
			const needsMute = !cachedMute || cachedMute.expiresAt <= now;

			const [
				affinityRows,
				genreAffinityRows,
				followRows,
				feedbackRows,
				viewer,
				muteIds,
			] = await Promise.all([
				observe('viewer_keyword', this._getTopAffinityRows(validViewerId, 'keyword')),
				observe('viewer_genre', this._getTopAffinityRows(validViewerId, 'genre').catch(() => ({rows: []}))),
				needsFollows
					? observe('viewer_follow', this._getAllFollowIdRows(validViewerId, 0, followWindowSize + 1).then((rows) => ({ rows })))
					: Promise.resolve({ rows: [] }),
				(needsFeedback && typeof this.getPostFeedbackForUser === 'function')
					? observe('viewer_feedback', this.getPostFeedbackForUser(validViewerId).catch(() => ({ postIds: [], authorIds: [] })))
					: Promise.resolve(null),
				needsBlock
					? observe('viewer_block', this.getUserById(validViewerId).catch(() => null))
					: Promise.resolve(null),
				needsMute
					? observe('viewer_mute', this.getMuteIds(validViewerId).catch(() => []))
					: Promise.resolve([]),
			]);

			// 時間減衰と上位件数の計算は共通取得した元スコアに適用する。
			keywordProfile = buildAffinityProfile(affinityRows.rows, { now, limit: 25 });
			genreProfile = buildAffinityProfile(
				(genreAffinityRows.rows || []).map(row => ({keyword:row.genre,score:row.score,updated_at:row.updated_at})),
				{now,limit:40},
			);
			if (needsFollows) {
				directFollows = new Set((followRows.rows || []).map((r) => Number(r.following_id)));
				if (this._followCache.size >= 2000) this._followCache.clear();
				hasMoreFollows = directFollows.size > followWindowSize;
				this._followCache.set(validViewerId, { follows: directFollows, hasMore: hasMoreFollows, expiresAt: Date.now() + 60000 });
			}
			if (needsFeedback && feedbackRows) {
				dislikedPostIds = new Set((feedbackRows.postIds || []).map(Number).filter(Number.isInteger));
				dislikedAuthors = new Set((feedbackRows.authorIds || []).map(Number).filter(Number.isInteger));
				dislikedAuthorCounts = feedbackRows.authorCounts instanceof Map ? feedbackRows.authorCounts : new Map();
				negativeTagCounts = feedbackRows.tagCounts instanceof Map ? feedbackRows.tagCounts : new Map();
				if (this._feedbackCache.size >= 2000) this._feedbackCache.clear();
				this._feedbackCache.set(validViewerId, {
					postIds: dislikedPostIds,
					authorIds: dislikedAuthors,
					authorCounts: dislikedAuthorCounts,
					tagCounts: negativeTagCounts,
					expiresAt: Date.now() + 60000,
				});
			}
			if (needsBlock) {
				blockedAuthors = new Set(Array.isArray(viewer?.block) ? viewer.block.map(Number).filter(Number.isInteger) : []);
				if (this._blockCache.size >= 2000) this._blockCache.clear();
				this._blockCache.set(validViewerId, { blocks: blockedAuthors, expiresAt: Date.now() + 60000 });
			}
			if (needsMute) {
				mutedAuthors = new Set((muteIds || []).map(Number).filter(Number.isInteger));
				if (this._muteCache.size >= 2000) this._muteCache.clear();
				this._muteCache.set(validViewerId, { mutes: mutedAuthors, expiresAt: Date.now() + 60000 });
			}
		}

		candidateTrace?.step('candidate_windows');
		// ミュート著者もブロック著者と同じく候補から除く。
		if (mutedAuthors.size > 0) blockedAuthors = new Set([...blockedAuthors, ...mutedAuthors]);
		// ブロック著者を候補クエリの段階で除外し、候補枠の浪費を防ぐ。
		// 「関連性が低いと評価」の著者は除外せず、採点側のペナルティで扱う。
		// 除外著者は配列パラメータで渡し、組み合わせごとに SQL 文字列が変わって
		// プランキャッシュが膨らむのを防ぐ。件数は従来どおり300件上限で有界化する。
		const excludedAuthorIds = firstPositiveIds(blockedAuthors, 300);
		const omitPresent = recommendationHead?.presentIds.size > 0;
		const { query, params } = candidateWindow(validViewerId, decodedCursor, normalizedBeforeId,
			candidateLimit, normalizedOffset, excludedAuthorIds, recommendationHead?.presentIds);
		const shareCandidateWindow = !omitPresent && validViewerId == null && !decodedCursor
			&& normalizedBeforeId == null && normalizedOffset === 0;
		const loadCandidates = async () => (await this.pool.query(query, params)).rows;
		const candidateTask = shareCandidateWindow
			? guestCandidateRows(this._candidatePostsCache ||= {}, candidateLimit, now, loadCandidates)
			: loadCandidates();
		candidateTrace?.observe('main_window', candidateTask);

		// フォロー補完と親和性の2チャネルは閲覧者ごとに30秒保持する。
		// 入力（フォロー先・キーワード・ジャンル・ブロック）が
		// 変われば署名が変わって引き直す。候補上限は署名に入れない。
		// フォロー補完は上限の最大値300件で引き、使うときに要求ごとの
		// followLimit で切る。主窓とマージ時の切り捨ては要求ごとの
		// candidateLimit のまま変えない。主窓と人気チャネルは従来どおり
		// 毎回引くため、新着の反映は主窓側で保たれる。
		const channelsApplicable = validViewerId != null && !decodedCursor && normalizedBeforeId == null && normalizedOffset === 0;
		const channelFollowIds = channelsApplicable ? firstPositiveIds(directFollows, followWindowSize) : [];
		const channelKeywords = channelsApplicable
			? [...keywordProfile.keys()].filter((key) => typeof key === 'string' && key.length > 0).slice(0, 25)
			: [];
		const channelGenreIds = channelsApplicable
			? [...new Set([...genreProfile.keys()].map((key) => String(key || '').split('/')[0]).filter(Boolean))].slice(0, 40)
			: [];
		if (!this._channelRowsCache) this._channelRowsCache = new Map();
		let channelFetchOk = true;
		// 要求ごとのフォロー補完の上限。取得は常に最大値 300 件で行い、
		// ここで切る。マージの後で切ると、121〜300 位のフォロー行が
		// 主窓の古い行を押し出してしまう。
		const followLimit = Math.min(300, Math.max(60, Math.floor(candidateLimit / 2)));

		// 直近窓だけでは取りこぼす「フォロー中ユーザーの投稿」を補完チャネルとして合流する。
		// 全体の上位に入る投稿はその著者の上位にも必ず入るため、著者ごとの上限は
		// 置かず、フォロー先全体から新しい順に上限件数を取る1本の問い合わせで同じ結果になる。
		const fetchFollowChannelRows = async (followIds) => {
			if (followIds.length === 0) return [];
			try {
				const { rows } = await this.pool.query(
					`SELECT ${candidateFields()}
					 FROM posts p
					 WHERE p.group_id IS NULL AND p.reply_to IS NULL
					   AND ${hasMoreFollows
							? 'EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.user_id)'
							: 'p.user_id = ANY($1::int[])'}
					   AND p.created_at > NOW() - INTERVAL '30 days'
					 ORDER BY p.created_at DESC, p.id DESC
					 LIMIT $2`,
					[hasMoreFollows ? validViewerId : followIds, followWindowSize],
				);
				return rows;
			} catch (_) {
				channelFetchOk = false;
				return [];
			}
		};


		// 親和性チャネル: 新しい順の主窓では届かない、閲覧者の上位キーワード・ジャンルに
		// 一致する過去の投稿を合流する。絞り込みはタグ・ジャンルの GIN 索引が効く形で
		// アダプタ側で行い、可視性と除外の条件は主窓と完全に揃える。古い投稿は
		// 採点側の親和性の鮮度減衰で割り引かれるため、窓は90日まで広く取る。
		const affinityBudget = 200;
		const fetchAffinityRows = async (keywords, genreIds, recentOnly = false, blockingTrace = null) => {
			if (keywords.length === 0 && genreIds.length === 0) return [];
			const channelParams = [validViewerId];
			let keywordParam, genreParam;
			if (keywords.length > 0) {
				keywordParam = channelParams.push(keywords);
			}
			if (genreIds.length > 0) {
				genreParam = channelParams.push(genreIds.map((id) => JSON.stringify([{ id }])));
			}
			const matchClauses = affinityMatchClauses(keywordParam, genreParam);
			channelParams.push(affinityBudget);
			const limitParam = channelParams.length;
			const exclusionChannelSql = excludedAuthorIds.length
				? ` AND p.user_id <> ALL($${channelParams.push(excludedAuthorIds)}::int[])` : '';
			const scope = candidateScope(validViewerId) + exclusionChannelSql;
			const cutoff = `NOW() - INTERVAL '${recentOnly ? AFFINITY_HALF_LIFE_HOURS + ' hours' : '90 days'}'`;
			const channelSelect = `SELECT ${recentOnly ? 'p.id,p.created_at' : candidateFields()} FROM posts p ${seenAuthorJoin}
					 WHERE ${scope}
					 AND p.created_at > ${cutoff}`;
			try {
				const projectionOptions = { keywordParam, genreParam, limitParam, scope, cutoff, fields: candidateFields() };
				const projectionQuery = buildAffinityProjectionQuery(projectionOptions);
				const compactQuery = keywords.length + genreIds.length >= 8
					? buildAffinityProjectionQuery({ ...projectionOptions, compact: true }) : null;
				const projectionTask = readAffinityProjection(this, projectionQuery, channelParams, compactQuery);
				blockingTrace?.observe('affinity_projection', projectionTask);
				const projected = await projectionTask;
				if (projected !== null) return projected;
				// タグとジャンルの両方がある場合は分けて引いて合流する。
				// 1つの取得で両方の判定を全候補に掛けるより軽く、
				// 片方だけが索引で絞れる場合もそのまま効く。
				// 各側は取得上限までで足り、重なりは合流時に除く。
				const query = matchClauses.length > 1
					? `SELECT * FROM (
					     SELECT DISTINCT ON (id) * FROM (
					       (${channelSelect} AND (${matchClauses[0]})
					        ORDER BY p.created_at DESC, p.id DESC LIMIT $${limitParam})
					       UNION ALL
					       (${channelSelect} AND (${matchClauses[1]})
					        ORDER BY p.created_at DESC, p.id DESC LIMIT $${limitParam})
					     ) merged
					     ORDER BY id, created_at DESC
					   ) deduped
					   ORDER BY created_at DESC, id DESC
					   LIMIT $${limitParam}`
					: `${channelSelect}
					   AND (${matchClauses.join(' OR ')})
					 ORDER BY p.created_at DESC, p.id DESC
					 LIMIT $${limitParam}`;
				const finalQuery = recentOnly
					? `WITH covered AS MATERIALIZED (${query})
					   SELECT ${candidateFields()} FROM covered JOIN posts p ON p.id=covered.id ORDER BY p.created_at DESC,p.id DESC`
					: query;
				const legacyTask = this.pool.query(finalQuery, channelParams);
				blockingTrace?.observe('affinity_legacy', legacyTask);
				const { rows } = await legacyTask;
				return rows;
			} catch (_) {
				channelFetchOk = false;
				return [];
			}
		};


		// One noisy interest can otherwise fill the entire union before scoring.
		// Use the existing channel budget and the established profile, not a
		// per-topic post quota or an unconditional boost. Only a saturated first
		// pass can have hidden another matching interest. Probe those uncovered
		// interests together for one relevance half-life. The original 90-day
		// channel remains intact; measuring every unseen interest there can
		// turn a reply-only or absent term into a full root-index scan. Reserve
		// representatives before filling the same 200-row window.
		const fetchAffinityChannelRows = async (blockingTrace) => {
			const primary = fetchAffinityRows(channelKeywords, channelGenreIds, false, blockingTrace);
			blockingTrace?.observe('affinity_primary', primary);
			const rows = await primary;
			if (rows.length < affinityBudget) return rows;
			const keywords = new Set(channelKeywords);
			const genres = new Set(channelGenreIds);
			for (const row of rows) {
				for (const tag of Array.isArray(row.tags) ? row.tags : []) keywords.delete(tag);
				for (const genre of Array.isArray(row.genres) ? row.genres : []) genres.delete(genre?.id);
			}
			if (!keywords.size && !genres.size) return rows;
			const probe = fetchAffinityRows([...keywords], [...genres], true, blockingTrace);
			blockingTrace?.observe('affinity_probe', probe);
			const supplemental = await probe;
			if (!supplemental.length) return rows;
			const representatives = [];
			for (const row of supplemental) {
				let novel = false;
				for (const tag of Array.isArray(row.tags) ? row.tags : []) if (keywords.delete(tag)) novel = true;
				for (const genre of Array.isArray(row.genres) ? row.genres : []) if (genres.delete(genre?.id)) novel = true;
				if (novel) representatives.push(row);
				if (!keywords.size && !genres.size) break;
			}
			const merged = new Map(representatives.map(row => [Number(row.id), row]));
			for (const row of rows) {
				if (merged.size >= affinityBudget) break;
				if (!merged.has(Number(row.id))) merged.set(Number(row.id), row);
			}
			return [...merged.values()].sort((a, b) => new Date(b.created_at) - new Date(a.created_at) || Number(b.id) - Number(a.id));
		};

		const supplementalTask = channelsApplicable
			? recommendationChannels(this._channelRowsCache, validViewerId,
				[channelFollowIds, hasMoreFollows, channelKeywords, channelGenreIds, excludedAuthorIds], now, async blocking => {
					const blockingTrace = blocking ? candidateTrace : null;
					const followTask = fetchFollowChannelRows(channelFollowIds);
					blockingTrace?.observe('follow_channel', followTask);
					const affinityTask = fetchAffinityChannelRows(blockingTrace);
					const rows = await Promise.all([followTask, affinityTask]);
					return { rows, cacheable: channelFetchOk };
				})
			: [[], []];
		candidateTrace?.observe('supplemental_channels', supplementalTask);

		const popularityChannelTask = (async () => {
			// 人気チャネル: 直近7日の高反応投稿の共有リスト（全閲覧者共通）を合流する。
			// 共有のためグループ投稿は含めず、閲覧者ごとの除外は合流時に適用する。
			// ここは既存の索引に一致させる候補抽出用の順序。件数は最終評価に流用せず、後段で公開された共有と個人の興味に基づいて採点する。
			// 集計クエリが重いため、結果は裏で更新する（stale-while-revalidate）。
			// 7日窓の集計なので、鮮度は fresh 2分・stale 1時間でも利用者への影響は小さい。
			if (decodedCursor || normalizedBeforeId != null || normalizedOffset !== 0) return [];
			const POPULAR_FRESH_MS = 120000;
			const POPULAR_STALE_MS = 3600000;
			const loadPopular = async () => {
				const { rows } = await this.pool.query(
					`SELECT ${candidateFields()}
					 FROM posts p
					 WHERE p.group_id IS NULL AND p.reply_to IS NULL
					   AND p.created_at > NOW() - INTERVAL '7 days'
					 ORDER BY (COALESCE(p.like_count, 0) + COALESCE(p.star_count, 0) * 1.5 + COALESCE(p.repost_count, 0) * 3) DESC, p.created_at DESC, p.id DESC
					 LIMIT 100`,
				);
				return rows;
			};
			const cache = this._popularPostsCache;
			if (cache.expiresAt > now) {
				return cache.posts;
			}
			if (cache.posts.length > 0 && now - cache.expiresAt < POPULAR_STALE_MS) {
				if (cache.refreshing) return cache.posts;
				cache.refreshing = true;
				loadPopular()
					.then((rows) => {
						this._popularPostsCache = { posts: rows, expiresAt: Date.now() + POPULAR_FRESH_MS };
					})
					.catch(() => {
						cache.refreshing = false;
						cache.expiresAt = Date.now() + 5000;
					});
				return cache.posts;
			}
			if (cache.refreshPromise) return cache.refreshPromise;
			const promise = loadPopular()
				.then((rows) => {
					this._popularPostsCache = { posts: rows, expiresAt: Date.now() + POPULAR_FRESH_MS };
					return rows;
				})
				.catch(() => {
					if (this._popularPostsCache === cache) cache.refreshPromise = null;
					return cache.posts.length > 0 ? cache.posts : [];
				});
			cache.refreshPromise = promise;
			return promise;
		})();

		candidateTrace?.observe('popularity', popularityChannelTask);
		const [mainRows, [followedRows, affinityRows], popularRows] = await Promise.all([
			candidateTask, supplementalTask, popularityChannelTask,
		]);
		candidateTrace?.step('relationship_evidence');
		const hasMore = mainRows.length >= candidateLimit;
		let candidateRows = mainRows.slice(0, candidateLimit - 1);
		// 窓の境界は必ず主候補クエリの最古行で決める。補完チャネル（30日さかのぼり得る）を
		// マージした後の末尾を使うと、次ページがその古い位置から再開して中間の投稿を巻き飛ばす。
		const windowBoundaryRow = candidateRows.length > 0 ? candidateRows[candidateRows.length - 1] : null;
		// The chronological main window is full on an active server. Sorting a
		// union back to its original length threw away every older follow
		// supplement before scoring. Keep the existing follow channel budget
		// as independent candidates; never advance the raw window over them.
		const windowRowCount = candidateRows.length;
		const effectiveFollowedRows = (omitPresent
			? followedRows.filter(row => !recommendationHead.presentIds.has(Number(row.id))) : followedRows).slice(0, followLimit);
		const channelRows = [...effectiveFollowedRows, ...affinityRows];
		for (const row of popularRows) {
			const authorId = Number(row.user_id);
			if (validViewerId != null && authorId === validViewerId) continue;
			if (blockedAuthors.has(authorId)) continue;
			channelRows.push(row);
		}
		if (channelRows.length > 0) {
			const merged = new Map();
			for (const row of candidateRows) merged.set(Number(row.id), row);
			for (const row of channelRows) {
				if (!merged.has(Number(row.id))) merged.set(Number(row.id), row);
			}
			candidateRows = [...merged.values()];
		}

		const candidateAuthorIds = [...new Set(candidateRows.map(row => Number(row.user_id)).filter(id => Number.isSafeInteger(id) && id > 0))];
		const candidatePostIds = [...new Set(candidateRows.map(row => Number(row.id)).filter(id => Number.isSafeInteger(id) && id > 0))];

		// The supplemental sample is NOT a membership limit. Resolve only authors
		// and endorsement actors which this scorer can actually inspect. Otherwise
		// older follows lose their direct-follow weight and can receive a false
		// low-reach bonus. Keep the shared cached sample immutable.
		const valueEvidenceTask = readValueEvidence(this, candidateRows);
		candidateTrace?.observe('value_evidence', valueEvidenceTask);
		const reactionTask = readCandidateReactionIds(this, validViewerId, candidatePostIds);
		candidateTrace?.observe('reactions', reactionTask);
		let relationshipsComplete = true;
		if (hasMoreFollows) {
			directFollows = new Set(directFollows);
			const evidence = await valueEvidenceTask;
			const wanted = new Set(candidateAuthorIds);
			for (const item of evidence?.values() || []) {
				for (const { actorId } of item?.reposts || []) {
					const id = Number(actorId);
					if (Number.isSafeInteger(id) && id > 0) wanted.add(id);
				}
			}
			const unknown = [...wanted].filter(id => !directFollows.has(id));
			if (unknown.length) {
				try {
					const { rows } = await this.pool.query(
						'SELECT following_id FROM follows WHERE follower_id = $1 AND following_id = ANY($2::int[])',
						[validViewerId, unknown]);
					for (const row of rows) directFollows.add(Number(row.following_id));
				} catch (_) {
					// Unknown membership is never evidence for the opportunity bonus.
					relationshipsComplete = false;
				}
			}
		}

		// 年齢近接ボーナス用に、閲覧者と候補の投稿者の推定年齢をまとめて引く。
		// 列が無い旧 DB 等で失敗しても、おすすめ自体は止めない。
		const ageTask = (async () => {
			let viewerAgeEstimate = null;
			let authorAgeEstimates = new Map();
			if (isAgeFeaturesActive(appConfig.autoMod) && validViewerId != null && candidateRows.length > 0) {
				try {
					const { rows: ageRows } = await this.pool.query(
						'SELECT id, age_estimate FROM users WHERE age_estimate IS NOT NULL AND id = ANY($1::int[])',
						[[validViewerId, ...candidateAuthorIds]],
					);
					const ageByUserId = new Map((ageRows || []).filter((row) => row.age_estimate != null).map((row) => [Number(row.id), Number(row.age_estimate)]));
					viewerAgeEstimate = ageByUserId.get(validViewerId) ?? null;
					ageByUserId.delete(validViewerId);
					// 閲覧者の推定年齢が無いときは近接ボーナスを使わない（従来の EXISTS 条件と同じ扱い）。
					authorAgeEstimates = viewerAgeEstimate == null ? new Map() : ageByUserId;
				} catch (err) {
					console.warn('[recommendations] Postgres age lookup failed:', err?.message || err);
					viewerAgeEstimate = null;
					authorAgeEstimates = new Map();
				}
			}
			return { viewerAgeEstimate, authorAgeEstimates };
		})();

		candidateTrace?.observe('age', ageTask);
		candidateTrace?.step('author_exposure');
		const authorExposureCounts = validViewerId != null && (keywordProfile.size || genreProfile.size || directFollows.size)
			? readAuthorExposure(this, candidateAuthorIds.filter(id => !directFollows.has(id)), async ids => {
				const {rows} = await this.pool.query(
					`SELECT user_id, SUM(impression_view_count)::float AS views
					 FROM post_impression_metrics
					 WHERE user_id = ANY($1::int[]) AND created_at > NOW() - INTERVAL '30 days'
					 GROUP BY user_id`, [ids]);
				return rows;
			}, now) : new Map();
		candidateTrace?.step('metadata_wait');
		const opportunityIds = candidateAuthorIds.filter(id => relationshipsComplete && !directFollows.has(id)
			&& authorExposureCounts.has(id) && authorExposureCounts.get(id) < LOW_EXPOSURE_REFERENCE);
		let opportunityAuthorIds = new Set();

		// 信頼スコアが負の投稿者はおすすめで沈めるため、候補の投稿者の信頼スコアをまとめて引く。
		// 失敗してもおすすめ自体は止めない。
		const trustTask = (async () => {
			let authorTrustScores = new Map();
			if (candidateRows.length > 0) {
				try {
					const authorIds = candidateAuthorIds;
					if (appConfig.recommendationQualitySignals) {
						const profiles = await this.getReputationProfiles(authorIds);
						opportunityAuthorIds = opportunityAuthors(opportunityIds, profiles, appConfig.reputation, authorExposureCounts);
						return new Map(authorIds.map(id => [id, recommendationTrustScore(profiles[id], true)]));
					}
					const { rows: trustRows } = await this.pool.query(
						`SELECT user_id, score FROM (
							SELECT user_id, SUM(EXP(-(CURRENT_DATE-day::date)/${TRUST_DECAY_TAU_DAYS}.0) * (CASE WHEN cap=-1 THEN positive ELSE LEAST(positive-uncapped_positive,cap)+uncapped_positive END+negative)) AS score
							FROM reputation_daily WHERE dimension = $1 AND user_id = ANY($2::int[]) GROUP BY user_id
						) s WHERE score < 0`,
						['trust', authorIds],
					);
					authorTrustScores = new Map((trustRows || []).filter((row) => Number(row.score) < 0).map((row) => [Number(row.user_id), Math.max(-50, Number(row.score))]));
					if (opportunityIds.length) {
						try {
							const profiles = await this.getReputationProfiles(opportunityIds);
							opportunityAuthorIds = opportunityAuthors(opportunityIds, profiles, appConfig.reputation, authorExposureCounts);
						} catch (err) {
							console.warn('[recommendations] Postgres opportunity rank lookup failed:', err?.message || err);
						}
					}
				} catch (err) {
					console.warn('[recommendations] Postgres trust lookup failed:', err?.message || err);
					authorTrustScores = new Map();
				}
			}
			return authorTrustScores;
		})();

		candidateTrace?.observe('trust', trustTask);
		// いいねの評価価値: 候補へのいいねを、付けた人の選択性で重み付けして合計する。
		// 重みは直近90日のいいね数 L に対して 0.1 + 0.9 / (1 + ln(1 + L)) で、配る量が
		// 増えるほど単調に軽くなり、下限0.1でゼロにはならない。失敗した場合は
		// 生カウントで採点する。
		// 付けた人の90日いいね総数は恒常カウンタ（user_like_totals）から引く。
		// 重み付けと合計はデータベース側で行い、投稿ごとの合計だけを受け取る。
		// カウンタは移行時の再計算と付与・解除のたびの増減で維持されるため、
		// 行が無い利用者は90日以内のいいねが無いものとして総数0で集計する。
		// カウンタが使えないDBでは、付けた人ごとにその場で数える。
		// 投稿ごとの合計は候補の保持と同じ30秒だけ使い回す。いいねの
		// 付け外しがあった投稿はその時点で捨てる。
		const likeWeightsTask = (async () => {
			let likeWeights = new Map();
			if (candidateRows.length > 0) {
				try {
					if (!this._likeWeightCache) this._likeWeightCache = new Map();
					const likeWeightCache = this._likeWeightCache;
					if (likeWeightCache.size > 20000) {
						for (const [id, entry] of likeWeightCache) {
							if (entry.expiresAt <= now) likeWeightCache.delete(id);
						}
						if (likeWeightCache.size > 20000) likeWeightCache.clear();
					}
					const cachedWeights = new Map();
					const fetchIds = [];
					for (const postId of candidatePostIds) {
						const entry = likeWeightCache.get(postId);
						if (entry && entry.expiresAt > now) {
							if (entry.weight != null) cachedWeights.set(postId, entry.weight);
						} else {
							fetchIds.push(postId);
						}
					}
					if (fetchIds.length === 0) return cachedWeights;
					if (await this._likeTotalsReady(this.pool)) {
						const { rows: aggRows } = await this.pool.query(
							`SELECT l.post_id,
							        SUM(0.1 + 0.9 / (1 + LN(1 + COALESCE(t.total, 0)))) AS weight
							 FROM likes l
							 LEFT JOIN user_like_totals t ON t.user_id = l.user_id
							 WHERE l.post_id = ANY($1::int[])
							 GROUP BY l.post_id`,
							[fetchIds],
						);
						likeWeights = new Map();
						for (const row of aggRows || []) {
							likeWeights.set(Number(row.post_id), Number(row.weight) || 0);
						}
					} else {
						if (!this._likerTotalCache) this._likerTotalCache = new Map();
						const likerTotalCache = this._likerTotalCache;
						if (likerTotalCache.size > 20000) {
							for (const [id, entry] of likerTotalCache) {
								if (entry.expiresAt <= now) likerTotalCache.delete(id);
							}
						}
						const { rows } = await this.pool.query(
							'SELECT post_id, user_id FROM likes WHERE post_id = ANY($1::int[])',
							[fetchIds],
						);
						const likeRows = rows || [];
						const likerIds = [...new Set(likeRows.map((row) => Number(row.user_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
						const totals = new Map();
						const uncountedIds = [];
						for (const id of likerIds) {
							const entry = likerTotalCache.get(id);
							if (entry && entry.expiresAt > now) totals.set(id, entry.total);
							else uncountedIds.push(id);
						}
						if (uncountedIds.length > 0) {
							const { rows: countRows } = await this.pool.query(
								`SELECT user_id, COUNT(*)::float AS total
								 FROM likes
								 WHERE user_id = ANY($1::int[]) AND created_at > NOW() - INTERVAL '90 days'
								 GROUP BY user_id`,
								[uncountedIds],
							);
							const fetched = new Map((countRows || []).map((row) => [Number(row.user_id), Number(row.total)]));
							for (const id of uncountedIds) {
								const total = fetched.get(id) || 0;
								likerTotalCache.set(id, { total, expiresAt: now + 600000 });
								totals.set(id, total);
							}
						}
						likeWeights = new Map();
						for (const row of likeRows) {
							const postId = Number(row.post_id);
							const total = totals.get(Number(row.user_id)) || 0;
							const weight = 0.1 + 0.9 / (1 + Math.log(1 + total));
							likeWeights.set(postId, (likeWeights.get(postId) || 0) + weight);
						}
					}
					// いいねが無い投稿は合計なしとして保持する。生カウントへの
					// 戻しは採点側の扱いのままにするため、0とは区別する。
					for (const postId of fetchIds) {
						likeWeightCache.set(postId, {
							weight: likeWeights.has(postId) ? likeWeights.get(postId) : null,
							expiresAt: now + 30000,
						});
					}
					for (const [postId, weight] of cachedWeights) likeWeights.set(postId, weight);
				} catch (err) {
					console.warn('[recommendations] Postgres like weight lookup failed:', err?.message || err);
					likeWeights = new Map();
				}
			}
			return likeWeights;
		})();

		candidateTrace?.observe('like_weights', likeWeightsTask);
		// 表示済み（見たが反応していない）投稿は採点で割り引くため、閲覧者の
		// view 記録を候補分だけ引く。失敗してもおすすめ自体は止めない。
		let opportunityViewedPostIds = null;
		const viewedTask = (async () => {
			let viewedPostIds = new Set();
			if (!recommendationHead && validViewerId != null && candidateRows.length > 0) {
				try {
					viewedPostIds = await this.getViewedPostIds(validViewerId, candidatePostIds);
					opportunityViewedPostIds = viewedPostIds;
				} catch (err) {
					console.warn('[recommendations] Postgres impression lookup failed:', err?.message || err);
					viewedPostIds = new Set();
				}
			}
			return viewedPostIds;
		})();

		candidateTrace?.observe('views', viewedTask);
		// 拡張フォローは候補の著者についてだけ判定する。全二段先を
		// 列挙するとフォロー先の数に比例して重くなり、上限で切り捨てると
		// 候補の著者が偶然外れる。著者単位の判定は候補数で有界である。
		// 判定結果は閲覧者ごとに60秒保持し、繰り返しの取得では引かない。
		const extendedTask = (async () => {
			if (validViewerId == null || candidateRows.length === 0) return new Set();
			const authorIds = candidateAuthorIds.filter(id => id !== validViewerId && !directFollows.has(id));
			if (authorIds.length === 0) return new Set();
			const result = new Set();
			const nowMs = Date.now();
			if (!this._extendedFollowCache) this._extendedFollowCache = new Map();
			let entry = this._extendedFollowCache.get(validViewerId);
			if (!entry || entry.expiresAt <= nowMs) {
				entry = { expiresAt: nowMs + 60000, known: new Map() };
				this._extendedFollowCache.set(validViewerId, entry);
				if (this._extendedFollowCache.size > 1000) {
					for (const [viewerId, cached] of this._extendedFollowCache) {
						if (cached.expiresAt <= nowMs) this._extendedFollowCache.delete(viewerId);
					}
					while (this._extendedFollowCache.size > 1000) {
						this._extendedFollowCache.delete(this._extendedFollowCache.keys().next().value);
					}
				}
			}
			const unknownIds = [];
			for (const id of authorIds) {
				const known = entry.known.get(id);
				if (known === undefined) unknownIds.push(id);
				else if (known) result.add(id);
			}
			if (unknownIds.length === 0) return result;
			try {
				const { rows } = await extendedFollowRows(this.pool, validViewerId, directFollows, unknownIds, hasMoreFollows);
				const found = new Set((rows || []).map((row) => Number(row.user_id)));
				if (entry.known.size + unknownIds.length > 5000) entry.known.clear();
				for (const id of unknownIds) {
					entry.known.set(id, found.has(id));
					if (found.has(id)) result.add(id);
				}
				return result;
			} catch (err) {
				console.warn('[recommendations] Postgres extended follow lookup failed:', err?.message || err);
				return result;
			}
		})();

		candidateTrace?.observe('extended_follow', extendedTask);
			// 候補が揃った後の付随取得は互いに独立なので並行に進める。
		const [
			{ viewerAgeEstimate, authorAgeEstimates },
			authorTrustScores,
			likeWeights,
			viewedPostIds,
			extendedFollowIds,
			valueEvidence,
			reactedPostIds,
		] = await Promise.all([ageTask, trustTask, likeWeightsTask, viewedTask, extendedTask, valueEvidenceTask, reactionTask]);
		candidateTrace?.step('head_views');
		if (!reactedPostIds) opportunityAuthorIds = new Set();
		extendedFollows = extendedFollowIds;
		if (recommendationHead && opportunityAuthorIds.size) {
			try {
				opportunityViewedPostIds = await this.getViewedPostIds(validViewerId, candidateRows.filter(p => opportunityAuthorIds.has(Number(p.user_id))).map(p => Number(p.id)));
			} catch (_) { /* 未確認なら補正しない */ }
		}

		// 共通の採点ユーティリティで Node.js サーバー上で高速にスコアリングする。
		// 親和性は投稿の経過時間でも割り引く（半減期48時間）。一致だけで古い投稿が
		// 新しい投稿を押し出さないようにするためで、候補の集め方は変えない。
		// 反応数の飽和スケールは、重み付きいいねが典型的に生カウントの約3分の1に
		// 圧縮される分に合わせて 8 から 3 に置く。
		candidateTrace?.step('scoring');
		const scored = scoreRecommendedPosts(candidateRows, {
			valueEvidence,
			recommendationHead,
			viewerId: validViewerId,
			keywordProfile,
			genreProfile,
			directFollows,
			extendedFollows,
			reactedPostIds: reactedPostIds || new Set(),
			dislikedPostIds,
			dislikedAuthorCounts,
			negativeTagCounts,
			blockedAuthors,
			viewerAgeEstimate,
			authorAgeEstimates,
			authorTrustScores,
			now,
			limit: normalizedLimit,
			affinityHalfLifeHours: AFFINITY_HALF_LIFE_HOURS,
			genreHalfLifeHours: AFFINITY_HALF_LIFE_HOURS,
			likeWeights,
			engagementScale: 3,
			viewedPostIds,
			authorDecayPerExtra: 0.7,
			authorDecayFloor: 0.3,
			authorExposureCounts,
			authorOpportunityExposureCounts: authorExposureCounts,
			opportunityAuthorIds,
			opportunityViewedPostIds,
		});

		const selectedIds = scored.map((s) => s.id);
		const lastCandidateId = windowBoundaryRow ? Number(windowBoundaryRow.id) : null;
		return {
			ids: selectedIds,
			has_more: hasMore,
			next_cursor: hasMore && lastCandidateId
				? (encodePostCursor(windowBoundaryRow) || lastCandidateId)
				: null,
			// Internal key only: the HTTP offset counts visible ranked rows, not raw candidates.
			...(hasMore && lastCandidateId && typeof windowBoundaryRow.created_at === 'string'
				? { next_window_key: { createdAt: windowBoundaryRow.created_at, id: lastCandidateId } } : {}),
			next_offset: normalizedOffset + windowRowCount,
			use_offset_pagination: normalizedBeforeId == null && !decodedCursor,
		};
	},

	async getRelatedPostIds({ postId, limit = 30, offset = 0, cursor = null, keyset = false, viewerId = null } = {}) {
		const normalizedPostId = Number(postId);
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const normalizedOffset = Math.max(0, Number(offset) || 0);
		const emptyPage = { ids: [], has_more: false, next_cursor: null, next_offset: normalizedOffset, use_offset_pagination: true };
		if (!Number.isSafeInteger(normalizedPostId) || normalizedPostId <= 0) return emptyPage;
		const decodedCursor = typeof cursor === 'string' && cursor.trim()
			? decodePostCursor(cursor.trim())
			: null;
		const cursorScore = Number.isInteger(decodedCursor?.position) ? decodedCursor.position : null;
		const cursorTime = cursorScore != null ? new Date(decodedCursor.createdAt).getTime() : NaN;
		const cursorId = cursorScore != null && !Number.isNaN(cursorTime)
			&& Number.isInteger(decodedCursor.id) && decodedCursor.id > 0
			? decodedCursor.id
			: null;
		const keysetMode = keyset === true || cursorId != null;
		// 閲覧者のブロック・ミュート一覧は一度だけ取り、走査行ごとの
		// 判定にしない。取得は60秒キャッシュの裏にある。
		const parsedViewerId = Number(viewerId);
		const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;
		const [viewerBlockIds, viewerMuteIds] = validViewerId != null
			? await Promise.all([this._getViewerBlockIds(validViewerId), this._getViewerMuteIds(validViewerId)])
			: [null, null];
		const viewerFlags = {
			block: true, locked: true, scheduled: true, shadow: true, muted: true,
			...(viewerBlockIds != null ? { viewerBlockIds } : {}),
			...(viewerMuteIds != null ? { viewerMuteIds } : {}),
		};

		const { rows: targetRows } = await this.pool.query(
			'SELECT tags, genres FROM posts WHERE id = $1 LIMIT 1',
			[normalizedPostId],
		);
		if (targetRows.length === 0) return emptyPage;
		const targetTags = normalizePostTags(targetRows[0].tags);
		const target = targetFeatures(targetTags, normalizePostGenres(targetRows[0].genres));
		if (!target.tags.length && !target.genres.length) return emptyPage;
		const miniProbes = target.minis.map(({ genre, mini }) => JSON.stringify([{ id: genre, minis: [{ id: mini }] }]));
		const fetchRows = async includeMinis => {
			const values = [normalizedPostId];
			const bind = value => { values.push(value); return `$${values.length}`; };

			const genreProbes = target.genres.map(id => JSON.stringify([{ id }]));
			const alternatives = [];
			if (target.tags.length) alternatives.push(`p.tags ?| ${bind(target.tags)}::text[]`);
			else alternatives.push(`p.genres @> ANY(${bind(genreProbes)}::jsonb[])`);
			if (includeMinis && target.tags.length && miniProbes.length) alternatives.push(`p.genres @> ANY(${bind(miniProbes)}::jsonb[])`);
			const sum = terms => terms.length ? terms.join(' + ') : '0';
			const tags = sum(target.tags.map(t => `(p.tags ? ${bind(t)})::int`));
			const minis = sum(miniProbes.map(m => `(p.genres @> ${bind(m)}::jsonb)::int`));
			const genres = genreProbes.length ? `(p.genres @> ANY(${bind(genreProbes)}::jsonb[]))::int` : '0';
			const lead = target.tags.length ? `COALESCE((p.tags->>0 = ${bind(target.tags[0])})::int,0)` : '0';
			const score = rankSql({ tags, minis, genres, lead, breadth: 'jsonb_array_length(p.tags)', likes: 'p.like_count', stars: 'p.star_count' }, 'postgres');
			const viewerClause = this._viewerPostExclusionSql('p', values, viewerId, viewerFlags);
			const hasCursor = keysetMode && cursorId != null;
			const cursorClause = hasCursor ? `AND (c.related_score, c.created_at, c.id) < (${bind(cursorScore)}, ${bind(new Date(cursorTime).toISOString())}, ${bind(cursorId)})` : '';
			const needed = normalizedLimit + 1 + (keysetMode ? 0 : normalizedOffset);
			const order = 'c.related_score DESC, c.created_at DESC, c.id DESC';
			const quoteAllowed = `(c.repost_to IS NULL OR (
					c.repost_to <> $1 AND c.repost_to NOT IN (SELECT id FROM ancestor_ids)
					AND NOT EXISTS (
						WITH RECURSIVE up(id) AS (
							SELECT p.reply_to FROM posts p WHERE p.id=c.repost_to AND p.reply_to IS NOT NULL
							UNION
							SELECT p.reply_to FROM posts p JOIN up ON p.id=up.id WHERE p.reply_to IS NOT NULL
						) SELECT 1 FROM up WHERE id=$1
					)
				))`;
			const tail = `ORDER BY ${order} LIMIT ${bind(normalizedLimit + 1)} OFFSET ${bind(keysetMode ? 0 : normalizedOffset)}`;
			let windows = '';
			let result = `SELECT c.id, c.related_score, c.created_at FROM candidates c
				WHERE ${quoteAllowed} ${cursorClause}`;
			// Rank the bounded prefix before costly quote ancestry checks. A full
			// valid page from this prefix is exact. Otherwise extend through the
			// remaining candidates using the original ancestry/visibility rule.
			// Do not allocate a large prefix for legacy deep offset callers.
			if (Number.isInteger(needed) && needed <= 512) {
				const required = bind(needed);
				const headLimit = bind(Math.max(64, needed * 4));
				windows = `, candidate_head AS MATERIALIZED (
					SELECT c.* FROM candidates c WHERE TRUE ${cursorClause}
					ORDER BY ${order} LIMIT ${headLimit}
				), valid_head AS MATERIALIZED (
					SELECT c.* FROM candidate_head c WHERE ${quoteAllowed}
				)`;
				result = `SELECT c.id, c.related_score, c.created_at FROM (
					SELECT id, related_score, created_at FROM valid_head
					UNION ALL
					SELECT c.id, c.related_score, c.created_at FROM candidates c
					WHERE (SELECT count(*) FROM valid_head) < ${required}
					AND (SELECT count(*) FROM candidate_head) = ${headLimit}
					AND c.id NOT IN (SELECT id FROM candidate_head)
					AND ${quoteAllowed} ${cursorClause}
				) c`;
			}
			return (await this.pool.query(
				`WITH RECURSIVE ancestor_ids AS (
					SELECT reply_to AS id FROM posts WHERE id = $1 AND reply_to IS NOT NULL
					UNION
					SELECT p.reply_to FROM posts p JOIN ancestor_ids a ON p.id = a.id WHERE p.reply_to IS NOT NULL
				), candidates AS MATERIALIZED (
					SELECT p.id, ${rankTimeSql('p.created_at', 'postgres')} AS created_at, p.repost_to, ${score} AS related_score
					FROM (SELECT p.* FROM posts p WHERE ${alternatives.join(' OR ')} OFFSET 0) p
					WHERE p.reply_to IS NULL AND p.id <> $1 AND p.id NOT IN (SELECT id FROM ancestor_ids)
					${viewerClause ? `AND ${viewerClause}` : ''}
				)${windows}
				${result}
				${tail}`,
				values,
			)).rows;
		};
		const rows = await relatedWindow(target, cursorScore, normalizedLimit, fetchRows);
		const pageRows = rows.slice(0, normalizedLimit);
		if (keysetMode) {
			const tiers = {};
			for (const row of pageRows) tiers[Number(row.id)] = Number(row.related_score);
			const lastRow = pageRows.length > 0 ? pageRows[pageRows.length - 1] : null;
			return {
				ids: pageRows.map((row) => Number(row.id)),
				has_more: rows.length > normalizedLimit,
				next_cursor: rows.length > normalizedLimit && lastRow
					? (encodePostCursor(
						{ id: Number(lastRow.id), created_at: lastRow.created_at },
						Number(lastRow.related_score),
					) || null)
					: null,
				next_offset: null,
				use_offset_pagination: false,
				tiers,
			};
		}
		return {
			ids: pageRows.map((row) => Number(row.id)),
			has_more: rows.length > normalizedLimit,
			next_cursor: null,
			next_offset: normalizedOffset + pageRows.length,
			use_offset_pagination: true,
		};
	},

	// 反応経路の増減をメモリに溜め、一定間隔か件数超過でまとめて反映する。
	_queueAffinityDelta(kind, userId, keys, delta) {
		const id = Number(userId);
		const value = Number(delta);
		if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(value) || value === 0) return;
		if (!Array.isArray(keys) || keys.length === 0) return;
		const field = kind === 'genre' ? '_pendingGenreAffinityDeltas' : '_pendingKeywordAffinityDeltas';
		const pending = this[field] || (this[field] = new Map());
		for (const rawKey of keys) {
			const key = String(rawKey || '');
			if (!key) continue;
			const mapKey = `${id}\u0000${key}`;
			const nextDelta = (pending.get(mapKey)?.delta || 0) + value;
			if (nextDelta === 0) pending.delete(mapKey);
			else pending.set(mapKey, { userId: id, key, delta: nextDelta });
		}
		if (pending.size >= AFFINITY_FLUSH_MAX_ENTRIES) {
			void this.flushPendingAffinityWrites();
			return;
		}
		this._scheduleAffinityFlush();
	},

	_scheduleAffinityFlush() {
		if (this._affinityFlushTimer) return;
		this._affinityFlushTimer = setTimeout(() => {
			this._affinityFlushTimer = null;
			void this.flushPendingAffinityWrites();
		}, AFFINITY_FLUSH_INTERVAL_MS);
		this._affinityFlushTimer.unref?.();
	},

	queueUserKeywordAffinityDelta(userId, tags, delta) {
		const normalizedTags = [...new Set(normalizePostTags(tags))].sort();
		this._queueAffinityDelta('keyword', userId, normalizedTags, delta);
	},

	queueUserGenreAffinityDelta(userId, genres, delta) {
		this._queueAffinityDelta('genre', userId, genreAffinityKeys(genres), delta);
	},

	async _flushPendingAffinityForUser(userId, kind = null) {
		for (const key of kind ? [kind] : ['keyword', 'genre']) {
			if (this._affinityFlushUsers?.[key]?.has(userId)) return this.flushPendingAffinityWrites();
			const pending = key === 'genre' ? this._pendingGenreAffinityDeltas : this._pendingKeywordAffinityDeltas;
			for (const entry of pending?.values() || []) {
				if (entry.userId === userId) return this.flushPendingAffinityWrites();
			}
		}
	},

	flushPendingAffinityWrites() {
		if (this._affinityFlushPromise) {
			this._affinityFlushAgain = true;
			return this._affinityFlushPromise;
		}
		this._affinityFlushPromise = Promise.resolve().then(async () => {
			do {
				this._affinityFlushAgain = false;
				if (!await this._flushPendingAffinityBatch()) break;
			} while (this._affinityFlushAgain && (this._pendingKeywordAffinityDeltas?.size || this._pendingGenreAffinityDeltas?.size));
		}).finally(() => {
			this._affinityFlushPromise = null;
			if (this._pendingKeywordAffinityDeltas?.size || this._pendingGenreAffinityDeltas?.size) this._scheduleAffinityFlush();
		});
		return this._affinityFlushPromise;
	},

	async _flushPendingAffinityBatch() {
		if (this._affinityFlushTimer) clearTimeout(this._affinityFlushTimer);
		this._affinityFlushTimer = null;
		let complete = true;
		const batches = [
			['keyword', '_pendingKeywordAffinityDeltas', 'user_keyword_affinities', 'keyword'],
			['genre', '_pendingGenreAffinityDeltas', 'user_genre_affinities', 'genre'],
		];
		for (const [kind, field, table, column] of batches) {
			const pending = this[field];
			if (!pending || pending.size === 0) continue;
			this[field] = new Map();
			const entries = [...pending.values()].sort((a, b) => (a.userId - b.userId) || a.key.localeCompare(b.key));
			const userIds = entries.map((entry) => entry.userId);
			this._affinityFlushUsers ||= {};
			this._affinityFlushUsers[kind] = new Set(userIds);
			const keys = entries.map((entry) => entry.key);
			const deltas = entries.map((entry) => entry.delta);
			try {
				await this._withTransaction(async (client) => {
					await client.query(
						`WITH deltas AS (
							SELECT * FROM unnest($1::int[], $2::text[], $3::numeric[]) AS t(user_id, key, delta)
						), upserted AS (
							INSERT INTO ${table} (user_id, ${column}, score, updated_at)
							SELECT user_id, key, delta, NOW() FROM deltas WHERE delta > 0
							ORDER BY user_id, key
							ON CONFLICT (user_id, ${column}) DO UPDATE
							SET score = GREATEST(0, ${table}.score + EXCLUDED.score),
								updated_at = NOW()
							WHERE ${table}.score + EXCLUDED.score IS DISTINCT FROM ${table}.score
							RETURNING user_id
						)
						UPDATE ${table} a
						SET score = GREATEST(0, a.score + d.delta), updated_at = NOW()
						FROM deltas d
						WHERE d.delta < 0 AND a.user_id = d.user_id AND a.${column} = d.key
						  AND GREATEST(0, a.score + d.delta) IS DISTINCT FROM a.score`,
						[userIds, keys, deltas],
					);
					await client.query(
						`WITH deltas AS (
							SELECT * FROM unnest($1::int[], $2::text[], $3::numeric[]) AS t(user_id, key, delta)
						)
						DELETE FROM ${table} a
						USING deltas d
						WHERE d.delta < 0 AND a.user_id = d.user_id AND a.${column} = d.key AND a.score <= 0`,
						[userIds, keys, deltas],
					);
				});
				for (const id of new Set(userIds)) this._invalidateAffinityCaches(id,kind);
			} catch (error) {
				complete = false;
				// 失敗した分は取りこぼさず次のフラッシュへ合算して持ち越す。
				const target = this[field] || (this[field] = new Map());
				for (const entry of entries) {
					const mapKey = `${entry.userId}\u0000${entry.key}`;
					const nextDelta = (target.get(mapKey)?.delta || 0) + entry.delta;
					if (nextDelta === 0) target.delete(mapKey);
					else target.set(mapKey, { ...entry, delta: nextDelta });
				}
				this._scheduleAffinityFlush();
				console.warn(`[affinity] deferred flush failed (${kind}):`, error.message);
			} finally {
				delete this._affinityFlushUsers[kind];
			}
		}
		return complete;
	},

	async _adjustUserKeywordAffinitiesForTags(client, userId, tags, delta) {
		const normalizedDelta = Number(delta);
		const normalizedTags = [...new Set(normalizePostTags(tags))].sort();
		if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0 || normalizedTags.length === 0) return;
		if (normalizedDelta > 0) {
			await client.query(
				`INSERT INTO user_keyword_affinities (user_id, keyword, score, updated_at)
				 SELECT $1, keyword, $3::numeric, NOW() FROM unnest($2::text[]) AS keyword ORDER BY keyword
				 ON CONFLICT (user_id, keyword) DO UPDATE
				 SET score = user_keyword_affinities.score + EXCLUDED.score,
					 updated_at = NOW()`,
				[Number(userId), normalizedTags, normalizedDelta],
			);
		} else {
			await client.query(
				`WITH locked AS (
					SELECT keyword FROM user_keyword_affinities
					WHERE user_id = $1 AND keyword = ANY($2::text[])
					ORDER BY keyword
					FOR UPDATE
				)
				UPDATE user_keyword_affinities AS a
				SET score = GREATEST(0, a.score + $3::numeric),
					updated_at = NOW()
				FROM locked
				WHERE a.user_id = $1 AND a.keyword = locked.keyword
				  AND GREATEST(0, a.score + $3::numeric) IS DISTINCT FROM a.score`,
				[Number(userId), normalizedTags, normalizedDelta],
			);
			await client.query(
				'DELETE FROM user_keyword_affinities WHERE user_id = $1 AND score <= 0',
				[Number(userId)],
			);
		}
	},

	async _adjustUserKeywordAffinities(client, userId, postId, delta) {
		const { rows } = await client.query(
			'SELECT tags FROM posts WHERE id = $1 LIMIT 1',
			[Number(postId)],
		);
		await this._adjustUserKeywordAffinitiesForTags(client, userId, rows[0]?.tags, delta);
	},

	async _adjustUserGenreAffinitiesForGenres(client, userId, genres, delta) {
		const normalizedDelta = Number(delta);
		const keys = [...new Set(genreAffinityKeys(genres))].sort();
		if (!Number.isFinite(normalizedDelta) || normalizedDelta === 0 || keys.length === 0) return;
		if (normalizedDelta > 0) {
			await client.query(
				`INSERT INTO user_genre_affinities (user_id, genre, score, updated_at)
				 SELECT $1, genre, $3::numeric, NOW() FROM unnest($2::text[]) AS genre ORDER BY genre
				 ON CONFLICT (user_id, genre) DO UPDATE
				 SET score = user_genre_affinities.score + EXCLUDED.score,
					 updated_at = NOW()`,
				[Number(userId), keys, normalizedDelta],
			);
		} else {
			await client.query(
				`WITH locked AS (
					SELECT genre FROM user_genre_affinities
					WHERE user_id = $1 AND genre = ANY($2::text[])
					ORDER BY genre
					FOR UPDATE
				)
				UPDATE user_genre_affinities AS a
				SET score = GREATEST(0, a.score + $3::numeric),
					updated_at = NOW()
				FROM locked
				WHERE a.user_id = $1 AND a.genre = locked.genre
				  AND GREATEST(0, a.score + $3::numeric) IS DISTINCT FROM a.score`,
				[Number(userId), keys, normalizedDelta],
			);
			await client.query(
				'DELETE FROM user_genre_affinities WHERE user_id = $1 AND score <= 0',
				[Number(userId)],
			);
		}
	},

	async _adjustUserGenreAffinities(client, userId, postId, delta) {
		const { rows } = await client.query(
			'SELECT genres FROM posts WHERE id = $1 LIMIT 1',
			[Number(postId)],
		);
		await this._adjustUserGenreAffinitiesForGenres(client, userId, rows[0]?.genres, delta);
	},

	async dislikePost(userId, postId) {
		const uId = Number(userId);
		const pId = Number(postId);
		this._invalidateAffinityCaches(uId);
		this._feedbackCache?.delete(uId);
		const apply = (prepared) => this._withTransaction(async (client) => {
			const { rows } = await client.query(
				`SELECT p.tags, p.genres, COALESCE(NULLIF(p.view_content, ''), p.content, '') AS body,
				        CASE WHEN $3 AND COALESCE(p.tags, '[]'::jsonb) = '[]'::jsonb THEN
				          EXISTS (SELECT 1 FROM post_feedback f WHERE f.user_id = $2 AND f.post_id = p.id
				                  AND f.kind = 'not_interested') ELSE FALSE END AS recorded
				 FROM posts p WHERE p.id = $1`,
				[pId, uId, !prepared],
			);
			const post = rows[0];
			if (!post) return false;
			if (post.recorded) return true;
			let tags = normalizePostTags(post.tags);
			if (tags.length === 0 && post.body && !prepared) return { body: post.body };
			const claimed = await client.query(
				`INSERT INTO post_feedback (user_id, post_id, kind, created_at)
				 VALUES ($1, $2, 'not_interested', NOW())
				 ON CONFLICT (user_id, post_id, kind) DO NOTHING
				 RETURNING post_id`,
				[uId, pId],
			);
			if (claimed.rows.length === 0) return true;
			if (tags.length === 0 && post.body) {
				// 抽出中に本文が編集された場合だけ、この読み取り結果から取り直す。
				tags = prepared.body === post.body ? prepared.tags : await feedbackKeywords(post.body);
			}
			if (tags.length > 0) {
				await this._adjustUserKeywordAffinitiesForTags(client, uId, tags, -15);
			}
			await this._adjustUserGenreAffinitiesForGenres(client, uId, post.genres, -15);
			return true;
		});
		let result = await apply();
		if (typeof result === 'object') {
			const body = result.body;
			result = await apply({ body, tags: await feedbackKeywords(body) });
		}
		this._invalidateAffinityCaches(uId);
		return result;
	},

	async recordPostFeedback(userId, postId, kind = 'not_interested') {
		const uId = Number(userId);
		const pId = Number(postId);
		if (!Number.isInteger(uId) || !Number.isInteger(pId)) return false;
		this._feedbackCache?.delete(uId);
		await this.pool.query(
			`INSERT INTO post_feedback (user_id, post_id, kind, created_at)
			 VALUES ($1, $2, $3, NOW())
			 ON CONFLICT (user_id, post_id, kind) DO NOTHING`,
			[uId, pId, String(kind || 'not_interested')],
		);
		return true;
	},

	async getPostFeedbackForUser(userId) {
		const uId = Number(userId);
		if (!Number.isInteger(uId)) return { postIds: [], authorIds: [], authorCounts: new Map(), tagCounts: new Map() };
		// 古い「興味なし」は自然退役させる。フォローと同じ500件、新着順に絞る。
		const { rows } = await this.pool.query(
			`SELECT pf.post_id, p.user_id AS author_id, p.tags
			 FROM post_feedback pf
			 JOIN posts p ON p.id = pf.post_id
			 WHERE pf.user_id = $1 AND pf.kind = 'not_interested'
			 ORDER BY pf.created_at DESC LIMIT 500`,
			[uId],
		);
		const postIds = [];
		const authorIds = new Set();
		const authorCounts = new Map();
		const tagCounts = new Map();
		for (const row of rows || []) {
			postIds.push(Number(row.post_id));
			const authorId = Number(row.author_id);
			if (Number.isInteger(authorId)) {
				authorIds.add(authorId);
				authorCounts.set(authorId, (authorCounts.get(authorId) || 0) + 1);
			}
			for (const tag of normalizePostTags(row.tags)) {
				tagCounts.set(tag, (tagCounts.get(tag) || 0) + 1);
			}
		}
		return { postIds, authorIds: [...authorIds], authorCounts, tagCounts };
	},

	async updatePostRecommendationPenalty(postId, delta = 0.1, max = 1) {
		const result = await this.pool.query(
			`UPDATE posts
			 SET recommendation_penalty = LEAST($2::real, GREATEST(0::real, COALESCE(recommendation_penalty,0) + $3::real))
			 WHERE id = $1`,
			[Number(postId), Number(max) || 1, Number(delta) || 0],
		);
		return (result.rowCount || 0) > 0;
	},

	async incrementPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); },

	async addPostRecommendationPenalty(...args) { return this.updatePostRecommendationPenalty(...args); },
};

module.exports = { methods, relatedImpressionSumSql, relatedScoreSql, relatedScoreTimes3Sql, compareRelatedRows };
