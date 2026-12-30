'use strict';

const { readValueEvidence } = require('../../../../utils/recommendationValue');
const appConfig = require('../../../../config');
const RefreshAheadCache = require('../../../../utils/RefreshAheadCache');
const MemoryBoundedCache = require('../../../../utils/MemoryBoundedCache');
const { normalizeBlockList } = require('../../../../utils/blockList');
const { scoreRecommendedPosts, buildAffinityProfile, recommendationTrustScore } = require('../../../../utils/recommendation');
const { TRUST_DECAY_TAU_DAYS } = require('../../../../utils/reputationPolicy');
const { normalizePostGenres, genreAffinityKeys } = require('../../../../services/PostGenreService');
const { isAgeFeaturesActive } = require('../../../../services/AgeEstimateService');
const { encodePostCursor, decodePostCursor } = require('../../../../utils/postCursor');
const { normalizeAffinityTags } = require('../../../../utils/affinityRecompute');
const { extractPostKeywords } = require('../../../../services/PostKeywordService');
const { normalizeUserRow } = require('./userRows');
const { normalizePostTags, normalizePostRow } = require('./postRows');

const FORYOU_RELATIONSHIP_BATCH_COOLDOWN_MS = 60 * 1000;
// フォロー補完・親和性チャネルの結果は30秒を新しさの目安にし、期限切れ直後は
// 前回結果を返して裏で引き直す（stale-while-revalidate）。入力の署名が
// 変わったときは従来どおりその場で引き直す。
// 疎な関連候補ではメトリクスの主キー参照、密な候補では一括結合を選ぶ。
const RELATED_METRIC_LOOKUP_LIMIT = 8192;
const CHANNEL_ROWS_FRESH_MS = 30 * 1000;
const CHANNEL_ROWS_STALE_MS = 5 * 60 * 1000;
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
	async _getAllFollowIdRows(userId, startOffset = 0) {
		const FOLLOW_ID_ROWS_MAX = 50000;
		const offset = Math.max(0, Math.trunc(Number(startOffset)) || 0);
		const remaining = FOLLOW_ID_ROWS_MAX - offset;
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
		const followPromise = this._getAllFollowIdRows(id).then((rows) => ({ rows }));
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
				const followIds = ((await followPromise).rows || [])
					.map((row) => Number(row.following_id))
					.filter((followId) => Number.isSafeInteger(followId) && followId > 0);
				if (followIds.length === 0) return { rows: [] };
				if (followIds.length > 20000) {
					return this.pool.query(
						`SELECT cand.id AS user_id
						 FROM unnest($2::int[]) AS cand(id)
						 WHERE EXISTS (
						   SELECT 1 FROM follows f2
						   JOIN follows f1 ON f1.follower_id = $1 AND f1.following_id = f2.follower_id
						   WHERE f2.following_id = cand.id
						 )`,
						[id, candidateIds],
					);
				}
				return this.pool.query(
					`SELECT cand.id AS user_id
					 FROM unnest($2::int[]) AS cand(id)
					 WHERE EXISTS (
					   SELECT 1 FROM follows f2
					   WHERE f2.follower_id = ANY($1::int[]) AND f2.following_id = cand.id
					 )`,
					[followIds, candidateIds],
				);
			})()
			: this.pool.query(
				`SELECT DISTINCT f2.following_id AS user_id
				 FROM follows f1
				 JOIN follows f2 ON f2.follower_id = f1.following_id
				 WHERE f1.follower_id = $1 AND f2.following_id <> $1
				 LIMIT 1000`,
				[id],
			);
		const [affinityResult, genreAffinityResult, followResult, extendedResult, reactionResult, feedback, user, muteIds] = await Promise.all([
			this._getTopAffinityRows(id, 'keyword'),
			includeGenreAffinities ? this._getTopAffinityRows(id, 'genre').catch(() => ({rows: []})) : { rows: [] },
			followPromise,
			extendedPromise,
			this.pool.query(
				`SELECT post_id FROM (
					(SELECT post_id, created_at FROM likes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
					UNION ALL
					(SELECT post_id, created_at FROM stars WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
					UNION ALL
					(SELECT post_id, created_at FROM reposts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
				) _r`,
				[id],
			),
			this.getPostFeedbackForUser(id).catch(() => ({ postIds: [], authorIds: [] })),
			this.getUserById(id).catch(() => null),
			this.getMuteIds(id).catch(() => []),
		]);
		const follows = (followResult.rows || []).map((row) => Number(row.following_id));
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
			await insertContrib('keyword', 'SELECT post_id, user_id, created_at AS at FROM likes', 'COUNT(*)::numeric');
			await insertContrib('genre', 'SELECT post_id, user_id, created_at AS at FROM likes', 'COUNT(*)::numeric');
			await insertContrib('keyword', 'SELECT post_id, user_id, created_at AS at FROM stars', '(3 * COUNT(*))::numeric');
			await insertContrib('genre', 'SELECT post_id, user_id, created_at AS at FROM stars', '(3 * COUNT(*))::numeric');
			await insertContrib('keyword', "SELECT post_id, user_id, created_at AS at FROM post_feedback WHERE kind = 'not_interested'", '(-15 * COUNT(*))::numeric');
			await insertContrib('genre', "SELECT post_id, user_id, created_at AS at FROM post_feedback WHERE kind = 'not_interested'", '(-15 * COUNT(*))::numeric');

			// タグが無い投稿への「興味なし」は通常経路と同じく本文から抽出する（対象は少数）。
			const { rows: taglessFeedback } = await client.query(
				`SELECT pf.user_id, pf.created_at, p.view_content, p.content, p.genres
				 FROM post_feedback pf JOIN posts p ON p.id = pf.post_id
				 WHERE pf.kind = 'not_interested'
				   AND jsonb_array_length(COALESCE(p.tags, '[]'::jsonb)) = 0`,
			);
			for (const row of taglessFeedback) {
				const extracted = normalizeAffinityTags(await extractPostKeywords(row.view_content || row.content || ''));
				for (const tag of extracted) {
					await client.query(
						"INSERT INTO _affinity_contrib (kind, user_id, key, delta, at) VALUES ('keyword', $1, $2, -15, $3)",
						[Number(row.user_id), tag, row.created_at],
					);
				}
				for (const key of genreAffinityKeys(row.genres)) {
					await client.query(
						"INSERT INTO _affinity_contrib (kind, user_id, key, delta, at) VALUES ('genre', $1, $2, -15, $3)",
						[Number(row.user_id), key, row.created_at],
					);
				}
			}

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
				AND f.expires_at > now() WHERE p.id = ANY($1::int[])`;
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
		const { rows } = await this.pool.query(
			`SELECT id, user_id, created_at, like_count, star_count, repost_count, reply_count,
				tags, genres, recommendation_penalty
			 FROM posts WHERE group_id IS NULL AND reply_to IS NULL ORDER BY created_at DESC, id DESC LIMIT $1`,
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

	async getRecommendedPostIds({ recommendationHead = null, viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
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
		if (validViewerId != null) await this._flushPendingAffinityForUser(validViewerId);

		// Score a wider, bounded recent window. This keeps DB work predictable while
		// giving personalization enough candidates to make a meaningful difference.
		const candidateLimit = Math.min(800, Math.max(240, normalizedLimit * 8)) + 1;

		if (!this._followCache) this._followCache = new Map();
		if (!this._reactionCache) this._reactionCache = new Map();
		if (!this._feedbackCache) this._feedbackCache = new Map();
		if (!this._blockCache) this._blockCache = new Map();
		if (!this._muteCache) this._muteCache = new Map();
		if (!this._candidatePostsCache) this._candidatePostsCache = { posts: [], hasMore: false, expiresAt: 0 };
		if (!this._popularPostsCache) this._popularPostsCache = { posts: [], expiresAt: 0 };
		const now = Date.now();

		let keywordProfile = new Map();
		let genreProfile = new Map();
		let directFollows = new Set();
		let extendedFollows = new Set();
		let reactedPostIds = new Set();
		let dislikedPostIds = new Set();
		let dislikedAuthors = new Set();
		let dislikedAuthorCounts = new Map();
		let negativeTagCounts = new Map();
		let blockedAuthors = new Set();
		let mutedAuthors = new Set();

		if (validViewerId != null) {
			const cachedFollows = this._followCache.get(validViewerId);
			const cachedReactions = this._reactionCache.get(validViewerId);
			const cachedFeedback = this._feedbackCache.get(validViewerId);
			const cachedBlock = this._blockCache.get(validViewerId);
			const cachedMute = this._muteCache.get(validViewerId);

			if (cachedFollows && cachedFollows.expiresAt > now) directFollows = cachedFollows.follows;
			if (cachedReactions && cachedReactions.expiresAt > now) reactedPostIds = cachedReactions.posts;
			if (cachedFeedback && cachedFeedback.expiresAt > now) {
				dislikedPostIds = cachedFeedback.postIds;
				dislikedAuthors = cachedFeedback.authorIds;
				dislikedAuthorCounts = cachedFeedback.authorCounts || new Map();
				negativeTagCounts = cachedFeedback.tagCounts || new Map();
			}
			if (cachedBlock && cachedBlock.expiresAt > now) blockedAuthors = cachedBlock.blocks;
			if (cachedMute && cachedMute.expiresAt > now) mutedAuthors = cachedMute.mutes;

			const needsFollows = !cachedFollows || cachedFollows.expiresAt <= now;
			const needsReactions = !cachedReactions || cachedReactions.expiresAt <= now;
			const needsFeedback = !cachedFeedback || cachedFeedback.expiresAt <= now;
			const needsBlock = !cachedBlock || cachedBlock.expiresAt <= now;
			const needsMute = !cachedMute || cachedMute.expiresAt <= now;

			const [
				affinityRows,
				genreAffinityRows,
				followRows,
				reactionRows,
				feedbackRows,
				viewer,
				muteIds,
			] = await Promise.all([
				this._getTopAffinityRows(validViewerId, 'keyword'),
				this._getTopAffinityRows(validViewerId, 'genre').catch(() => ({rows: []})),
				needsFollows
					? this._getAllFollowIdRows(validViewerId).then((rows) => ({ rows }))
					: Promise.resolve({ rows: [] }),
				needsReactions
					? this.pool.query(
						`SELECT post_id FROM (
							(SELECT post_id, created_at FROM likes WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
							UNION ALL
							(SELECT post_id, created_at FROM stars WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
							UNION ALL
							(SELECT post_id, created_at FROM reposts WHERE user_id = $1 ORDER BY created_at DESC LIMIT 100)
						) _r`,
						[validViewerId],
					)
					: Promise.resolve({ rows: [] }),
				(needsFeedback && typeof this.getPostFeedbackForUser === 'function')
					? this.getPostFeedbackForUser(validViewerId).catch(() => ({ postIds: [], authorIds: [] }))
					: Promise.resolve(null),
				needsBlock
					? this.getUserById(validViewerId).catch(() => null)
					: Promise.resolve(null),
				needsMute
					? this.getMuteIds(validViewerId).catch(() => [])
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
				this._followCache.set(validViewerId, { follows: directFollows, expiresAt: Date.now() + 60000 });
			}
			if (needsReactions) {
				reactedPostIds = new Set((reactionRows.rows || []).map((r) => Number(r.post_id)));
				if (this._reactionCache.size >= 2000) this._reactionCache.clear();
				this._reactionCache.set(validViewerId, { posts: reactedPostIds, expiresAt: Date.now() + 60000 });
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

		// ミュート著者もブロック著者と同じく候補から除く。
		if (mutedAuthors.size > 0) blockedAuthors = new Set([...blockedAuthors, ...mutedAuthors]);
		// ブロック著者を候補クエリの段階で除外し、候補枠の浪費を防ぐ。
		// 「関連性が低いと評価」の著者は除外せず、採点側のペナルティで扱う。
		// 除外著者は配列パラメータで渡し、組み合わせごとに SQL 文字列が変わって
		// プランキャッシュが膨らむのを防ぐ。件数は従来どおり300件上限で有界化する。
		const excludedAuthorIds = [...blockedAuthors]
			.filter((id) => Number.isSafeInteger(id) && id > 0)
			.slice(0, 300);
		const exclusionSql = excludedAuthorIds.length > 0
			? ' AND p.user_id <> ALL($EXCLUDED_AUTHORS::int[])'
			: '';
		// 鍵・検索除外の著者は、閲覧者がフォローしていない場合だけ候補から除く。
		// 未ログインはフォロー関係が無いため、鍵・検索除外の投稿は候補に入らない。
		// グループ投稿は参加者には鍵でも見えるため、グループ分は検索除外だけを対象にする。
		// 著者行が無い投稿は判定材料が無いため残す。
		const visibilityExclusionSql = validViewerId != null
			? ` AND (
				EXISTS (SELECT 1 FROM follows f WHERE f.follower_id = $1 AND f.following_id = p.user_id)
				OR NOT (
					COALESCE(u.shadow, false)
					OR (p.group_id IS NULL AND (COALESCE(p.lock, false) OR COALESCE((u.settings ->> 'lock')::boolean, false)))
				)
			)`
			: '';
		const guestVisibilityExclusionSql = ` AND NOT (
			COALESCE(u.shadow, false)
			OR COALESCE(p.lock, false)
			OR COALESCE((u.settings ->> 'lock')::boolean, false)
		)`;

		const omitPresent = recommendationHead?.presentIds.size > 0;
		const presentSql = omitPresent ? ' AND p.id <> ALL($PRESENT_POSTS::int[])' : '';
		let query;
		let params;

		if (validViewerId != null) {
			if (decodedCursor) {
				query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
				          COALESCE(p.like_count, 0)::int AS like_count,
				          COALESCE(p.star_count, 0)::int AS star_count,
				          COALESCE(p.repost_count, 0)::int AS repost_count,
				          COALESCE(p.reply_count, 0)::int AS reply_count,
				          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
				   FROM posts p
				   LEFT JOIN users u ON u.id = p.user_id
				   WHERE p.reply_to IS NULL AND p.user_id != $1
				     AND (p.group_id IS NULL OR EXISTS (
				       SELECT 1 FROM group_memberships gm
				       WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'
				     ))${exclusionSql}${visibilityExclusionSql}
				     AND (p.created_at, p.id) < ($2, $3)
				   ${presentSql} ORDER BY p.created_at DESC, p.id DESC
				   LIMIT $4`;
				params = [validViewerId, decodedCursor.createdAt, decodedCursor.id, candidateLimit];
			} else if (normalizedBeforeId != null) {
				query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
				          COALESCE(p.like_count, 0)::int AS like_count,
				          COALESCE(p.star_count, 0)::int AS star_count,
				          COALESCE(p.repost_count, 0)::int AS repost_count,
				          COALESCE(p.reply_count, 0)::int AS reply_count,
				          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
				   FROM posts p
				   LEFT JOIN users u ON u.id = p.user_id
				   WHERE p.reply_to IS NULL AND p.user_id != $1 AND p.id < $2${exclusionSql}${visibilityExclusionSql}
				     AND (p.group_id IS NULL OR EXISTS (
				       SELECT 1 FROM group_memberships gm
				       WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'
				     ))
				   ${presentSql} ORDER BY p.created_at DESC, p.id DESC
				   LIMIT $3`;
				params = [validViewerId, normalizedBeforeId, candidateLimit];
			} else {
				query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
				          COALESCE(p.like_count, 0)::int AS like_count,
				          COALESCE(p.star_count, 0)::int AS star_count,
				          COALESCE(p.repost_count, 0)::int AS repost_count,
				          COALESCE(p.reply_count, 0)::int AS reply_count,
				          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
				   FROM posts p
				   LEFT JOIN users u ON u.id = p.user_id
				   WHERE p.reply_to IS NULL AND p.user_id != $1${exclusionSql}${visibilityExclusionSql}
				     AND (p.group_id IS NULL OR EXISTS (
				       SELECT 1 FROM group_memberships gm
				       WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'
				     ))
				   ${presentSql} ORDER BY p.created_at DESC, p.id DESC
				   LIMIT $2 OFFSET $3`;
				params = [validViewerId, candidateLimit, normalizedOffset];
			}
		} else if (decodedCursor) {
			query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
			          COALESCE(p.like_count, 0)::int AS like_count,
			          COALESCE(p.star_count, 0)::int AS star_count,
			          COALESCE(p.repost_count, 0)::int AS repost_count,
			          COALESCE(p.reply_count, 0)::int AS reply_count,
			          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
			   FROM posts p
			   LEFT JOIN users u ON u.id = p.user_id
			   WHERE p.group_id IS NULL AND p.reply_to IS NULL${guestVisibilityExclusionSql}
			     AND (p.created_at, p.id) < ($1, $2)
			   ${presentSql} ORDER BY p.created_at DESC, p.id DESC
			   LIMIT $3`;
			params = [decodedCursor.createdAt, decodedCursor.id, candidateLimit];
		} else if (normalizedBeforeId != null) {
			query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
			          COALESCE(p.like_count, 0)::int AS like_count,
			          COALESCE(p.star_count, 0)::int AS star_count,
			          COALESCE(p.repost_count, 0)::int AS repost_count,
			          COALESCE(p.reply_count, 0)::int AS reply_count,
			          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
			   FROM posts p
			   LEFT JOIN users u ON u.id = p.user_id
			   WHERE p.group_id IS NULL AND p.reply_to IS NULL AND p.id < $1${guestVisibilityExclusionSql}
			   ${presentSql} ORDER BY p.created_at DESC, p.id DESC
			   LIMIT $2`;
			params = [normalizedBeforeId, candidateLimit];
		} else {
			query = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
			          COALESCE(p.like_count, 0)::int AS like_count,
			          COALESCE(p.star_count, 0)::int AS star_count,
			          COALESCE(p.repost_count, 0)::int AS repost_count,
			          COALESCE(p.reply_count, 0)::int AS reply_count,
			          COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
			   FROM posts p
			   LEFT JOIN users u ON u.id = p.user_id
			   WHERE p.group_id IS NULL AND p.reply_to IS NULL${guestVisibilityExclusionSql}
			   ${presentSql} ORDER BY p.created_at DESC, p.id DESC
			   LIMIT $1 OFFSET $2`;
			params = [candidateLimit, normalizedOffset];
		}

		if (excludedAuthorIds.length > 0 && query.includes('$EXCLUDED_AUTHORS')) {
			params = [...params, excludedAuthorIds];
			query = query.replace('$EXCLUDED_AUTHORS', `$${params.length}`);
		}
		if (omitPresent) {
			params.push([...recommendationHead.presentIds]);
			query = query.replace('$PRESENT_POSTS', `$${params.length}`);
		}
		let candidateRows = [];
		let hasMore = false;

		const shareCandidateWindow = !omitPresent && validViewerId == null && !decodedCursor
			&& normalizedBeforeId == null && normalizedOffset === 0;
		const candidateTask = (async () => {
			if (shareCandidateWindow && this._candidatePostsCache.expiresAt > now && this._candidatePostsCache.posts.length > 0) {
				candidateRows = this._candidatePostsCache.posts;
				hasMore = this._candidatePostsCache.hasMore === true;
			} else {
				const { rows } = await this.pool.query(query, params);
				hasMore = rows.length >= candidateLimit;
				candidateRows = rows.slice(0, candidateLimit - 1);
				if (shareCandidateWindow) {
					this._candidatePostsCache = { posts: candidateRows, hasMore, expiresAt: now + 30000 };
				}
			}
		})();

		// フォロー補完と親和性の2チャネルは閲覧者ごとに30秒保持する。
		// 入力（フォロー先・キーワード・ジャンル・ブロック）が
		// 変われば署名が変わって引き直す。候補上限は署名に入れない。
		// フォロー補完は上限の最大値300件で引き、使うときに要求ごとの
		// followLimit で切る。主窓とマージ時の切り捨ては要求ごとの
		// candidateLimit のまま変えない。主窓と人気チャネルは従来どおり
		// 毎回引くため、新着の反映は主窓側で保たれる。
		const channelsApplicable = validViewerId != null && !decodedCursor && normalizedBeforeId == null && normalizedOffset === 0;
		const channelFollowIds = channelsApplicable
			? [...directFollows].filter((id) => Number.isSafeInteger(id) && id > 0).slice(0, 300)
			: [];
		const channelKeywords = channelsApplicable
			? [...keywordProfile.keys()].filter((key) => typeof key === 'string' && key.length > 0).slice(0, 25)
			: [];
		const channelGenreIds = channelsApplicable
			? [...new Set([...genreProfile.keys()].map((key) => String(key || '').split('/')[0]).filter(Boolean))].slice(0, 40)
			: [];
		if (!this._channelRowsCache) this._channelRowsCache = new Map();
		const channelSignature = channelsApplicable
			? [channelFollowIds.join(','), channelKeywords.join(','), channelGenreIds.join(','), excludedAuthorIds.join(',')].join('|')
			: null;
		const cachedChannels = channelsApplicable ? this._channelRowsCache.get(validViewerId) : null;
		const channelSignatureMatch = Boolean(cachedChannels && cachedChannels.signature === channelSignature);
		const channelCacheHit = channelSignatureMatch && cachedChannels.expiresAt > now;
		const channelCacheStale = channelSignatureMatch && !channelCacheHit
			&& cachedChannels.expiresAt > now - CHANNEL_ROWS_STALE_MS;
		const useCachedChannels = channelCacheHit || channelCacheStale;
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
					`SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
					        COALESCE(p.like_count, 0)::int AS like_count,
					        COALESCE(p.star_count, 0)::int AS star_count,
					        COALESCE(p.repost_count, 0)::int AS repost_count,
					        COALESCE(p.reply_count, 0)::int AS reply_count,
					        COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
					 FROM posts p
					 WHERE p.group_id IS NULL AND p.reply_to IS NULL
					   AND p.user_id = ANY($1::int[])
					   AND p.created_at > NOW() - INTERVAL '30 days'
					 ORDER BY p.created_at DESC, p.id DESC
					 LIMIT $2`,
					[followIds, 300],
				);
				return rows;
			} catch (_) {
				channelFetchOk = false;
				return [];
			}
		};

		const followChannelTask = (async () => {
			if (!channelsApplicable) return [];
			if (useCachedChannels) return cachedChannels.followedRows;
			return fetchFollowChannelRows(channelFollowIds);
		})();

		// 親和性チャネル: 新しい順の主窓では届かない、閲覧者の上位キーワード・ジャンルに
		// 一致する過去の投稿を合流する。絞り込みはタグ・ジャンルの GIN 索引が効く形で
		// アダプタ側で行い、可視性と除外の条件は主窓と完全に揃える。古い投稿は
		// 採点側の親和性の鮮度減衰で割り引かれるため、窓は90日まで広く取る。
		const fetchAffinityChannelRows = async () => {
			const keywords = channelKeywords;
			const genreIds = channelGenreIds;
			if (keywords.length === 0 && genreIds.length === 0) return [];
			const channelParams = [validViewerId];
			const matchClauses = [];
			if (keywords.length > 0) {
				channelParams.push(keywords);
				matchClauses.push(`p.tags ?| $${channelParams.length}::text[]`);
			}
			if (genreIds.length > 0) {
				channelParams.push(genreIds.map((id) => JSON.stringify([{ id }])));
				matchClauses.push(`p.genres @> ANY($${channelParams.length}::jsonb[])`);
			}
			channelParams.push(200);
			const limitParam = channelParams.length;
			const exclusionParamIdx = excludedAuthorIds.length > 0 ? channelParams.push(excludedAuthorIds) : 0;
			const exclusionChannelSql = excludedAuthorIds.length > 0
				? exclusionSql.replace('$EXCLUDED_AUTHORS', `$${exclusionParamIdx}`)
				: '';
			const channelSelect = `SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
					        COALESCE(p.like_count, 0)::int AS like_count,
					        COALESCE(p.star_count, 0)::int AS star_count,
					        COALESCE(p.repost_count, 0)::int AS repost_count,
					        COALESCE(p.reply_count, 0)::int AS reply_count,
					        COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
					 FROM posts p
					 LEFT JOIN users u ON u.id = p.user_id
					 WHERE p.reply_to IS NULL AND p.user_id != $1
					   AND (p.group_id IS NULL OR EXISTS (
					     SELECT 1 FROM group_memberships gm
					     WHERE gm.group_id = p.group_id AND gm.user_id = $1 AND gm.status = 'active'
					   ))${exclusionChannelSql}${visibilityExclusionSql}
					   AND p.created_at > NOW() - INTERVAL '90 days'`;
			try {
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
				const { rows } = await this.pool.query(query, channelParams);
				return rows;
			} catch (_) {
				channelFetchOk = false;
				return [];
			}
		};

		const affinityChannelTask = (async () => {
			if (!channelsApplicable) return [];
			if (useCachedChannels) return cachedChannels.affinityRows;
			return fetchAffinityChannelRows();
		})();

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
					`SELECT p.id, p.user_id, p.created_at, p.tags, p.genres, p.repost_to,
					        COALESCE(p.like_count, 0)::int AS like_count,
					        COALESCE(p.star_count, 0)::int AS star_count,
					        COALESCE(p.repost_count, 0)::int AS repost_count,
					        COALESCE(p.reply_count, 0)::int AS reply_count,
					        COALESCE(p.recommendation_penalty, 0)::float AS recommendation_penalty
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

		if (channelsApplicable && channelCacheStale && !this._channelRefreshPending?.has(validViewerId)) {
			// 期限切れの前回結果で応答しつつ、チャネルだけ裏で引き直す。
			if (!this._channelRefreshPending) this._channelRefreshPending = new Map();
			const refresh = Promise.all([fetchFollowChannelRows(channelFollowIds), fetchAffinityChannelRows()])
				.then(([refreshedFollowedRows, refreshedAffinityRows]) => {
					if (!channelFetchOk) return;
					const current = this._channelRowsCache.get(validViewerId);
					if (current && current.signature !== channelSignature) return;
					if (this._channelRowsCache.size >= 256 && !this._channelRowsCache.has(validViewerId)) this._channelRowsCache.clear();
					this._channelRowsCache.set(validViewerId, {
						signature: channelSignature,
						followedRows: refreshedFollowedRows,
						affinityRows: refreshedAffinityRows,
						expiresAt: Date.now() + CHANNEL_ROWS_FRESH_MS,
					});
				})
				.catch(() => {})
				.finally(() => { this._channelRefreshPending.delete(validViewerId); });
			this._channelRefreshPending.set(validViewerId, refresh);
		}
		const [, followedRows, affinityRows, popularRows] = await Promise.all([
			candidateTask, followChannelTask, affinityChannelTask, popularityChannelTask,
		]);
		if (channelsApplicable && !useCachedChannels && channelFetchOk) {
			if (this._channelRowsCache.size >= 256) this._channelRowsCache.clear();
			this._channelRowsCache.set(validViewerId, {
				signature: channelSignature,
				followedRows,
				affinityRows,
				expiresAt: now + CHANNEL_ROWS_FRESH_MS,
			});
		}
		// 窓の境界は必ず主候補クエリの最古行で決める。補完チャネル（30日さかのぼり得る）を
		// マージした後の末尾を使うと、次ページがその古い位置から再開して中間の投稿を巻き飛ばす。
		const windowBoundaryRow = candidateRows.length > 0 ? candidateRows[candidateRows.length - 1] : null;
		if (followedRows.length > 0) {
			// 取得は 300 件固定のため、使う分だけ先に切ってから合流する。
			const effectiveFollowedRows = (omitPresent ? followedRows.filter(row => !recommendationHead.presentIds.has(Number(row.id))) : followedRows).slice(0, followLimit);
			const merged = new Map();
			for (const row of candidateRows) merged.set(Number(row.id), row);
			for (const row of effectiveFollowedRows) {
				if (!merged.has(Number(row.id))) merged.set(Number(row.id), row);
			}
			candidateRows = [...merged.values()]
				.sort((a, b) => {
					const ta = a.created_at instanceof Date ? a.created_at.getTime() : new Date(a.created_at).getTime();
					const tb = b.created_at instanceof Date ? b.created_at.getTime() : new Date(b.created_at).getTime();
					return tb - ta || Number(b.id) - Number(a.id);
				})
				.slice(0, candidateLimit - 1);
		}
		// オフセットは主窓（＋フォロー補完）の件数だけで進める。チャネルで足した分まで
		// 進めると、次ページが主窓の未取得範囲を飛ばしてしまう。
		const windowRowCount = candidateRows.length;
		// 親和性・人気チャネルは主窓の外を拾うことが目的なので、フォロー補完のような
		// 新しい順への並べ直しと切り捨てはせず、各チャネルの上限の範囲で候補に足す。
		// 人気チャネルは共有リストのため、自分の投稿とブロック著者は合流時に除く
		// （グループ投稿と返信は取得時点で含まれない）。
		const channelRows = [...affinityRows];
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

		// 年齢近接ボーナス用に、閲覧者と候補の投稿者の推定年齢をまとめて引く。
		// 列が無い旧 DB 等で失敗しても、おすすめ自体は止めない。
			const ageTask = (async () => {
			let viewerAgeEstimate = null;
			let authorAgeEstimates = new Map();
				if (isAgeFeaturesActive(appConfig.autoMod) && validViewerId != null && candidateRows.length > 0) {
				try {
					const authorIds = [...new Set(candidateRows.map((row) => Number(row.user_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
					const { rows: ageRows } = await this.pool.query(
						'SELECT id, age_estimate FROM users WHERE age_estimate IS NOT NULL AND id = ANY($1::int[])',
						[[validViewerId, ...authorIds]],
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

		// 信頼スコアが負の投稿者はおすすめで沈めるため、候補の投稿者の信頼スコアをまとめて引く。
		// 失敗してもおすすめ自体は止めない。
		const trustTask = (async () => {
			let authorTrustScores = new Map();
			if (candidateRows.length > 0) {
				try {
					const authorIds = [...new Set(candidateRows.map((row) => Number(row.user_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
					if (appConfig.recommendationQualitySignals) {
						const profiles = await this.getReputationProfiles(authorIds);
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
				} catch (err) {
					console.warn('[recommendations] Postgres trust lookup failed:', err?.message || err);
					authorTrustScores = new Map();
				}
			}
			return authorTrustScores;
		})();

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
					const postIds = [...new Set(candidateRows.map((row) => Number(row.id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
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
					for (const postId of postIds) {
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

		// 表示済み（見たが反応していない）投稿は採点で割り引くため、閲覧者の
		// view 記録を候補分だけ引く。失敗してもおすすめ自体は止めない。
			const viewedTask = (async () => {
			let viewedPostIds = new Set();
			if (!recommendationHead && validViewerId != null && candidateRows.length > 0) {
				try {
					const postIds = [...new Set(candidateRows.map((row) => Number(row.id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
					viewedPostIds = await this.getViewedPostIds(validViewerId, postIds);
				} catch (err) {
					console.warn('[recommendations] Postgres impression lookup failed:', err?.message || err);
					viewedPostIds = new Set();
				}
			}
			return viewedPostIds;
		})();

		// 発見枠で露出の少ない著者を優先するため、候補の投稿者の直近30日の
		// 表示回数をまとめて引く。発見枠が発動し得る場合だけ引く。
		// 集計は著者単位で60秒保持し、期限切れ分と未取得分は待たずに
		// 裏で引き直す。露出数は発見枠の割り引きにだけ使う近似値で、
		// 引き直しが終わるまでの遅れは並びに影響しない。集計の初回は
		// 候補著者の投稿をまとめて読むため、応答を待たせない。
			const exposureTask = (async () => {
			let authorExposureCounts = new Map();
			if (validViewerId != null && directFollows.size >= 5 && candidateRows.length > 0) {
				try {
					if (!this._authorExposureCache) this._authorExposureCache = new Map();
					const exposureCache = this._authorExposureCache;
					if (exposureCache.size > 5000) {
						for (const [id, entry] of exposureCache) {
							if (entry.expiresAt + 600000 <= now) exposureCache.delete(id);
						}
					}
					const authorIds = [...new Set(candidateRows.map((row) => Number(row.user_id)).filter((id) => Number.isSafeInteger(id) && id > 0))];
					const refreshIds = [];
					for (const id of authorIds) {
						const entry = exposureCache.get(id);
						if (entry && entry.expiresAt > now) {
							authorExposureCounts.set(id, entry.views);
						} else if (entry) {
							authorExposureCounts.set(id, entry.views);
							if (!entry.refreshing) refreshIds.push(id);
						} else {
							refreshIds.push(id);
						}
					}
					if (refreshIds.length > 0) {
						for (const id of refreshIds) {
							const entry = exposureCache.get(id);
							if (entry) entry.refreshing = true;
							else exposureCache.set(id, { views: 0, expiresAt: now + 5000, refreshing: true });
						}
						// 著者ごとに索引だけで合計する。まとめて引く形は
						// 投稿本体の読み取りに化ける場合がある。
						void this.pool.query(
							`SELECT a.user_id, COALESCE(s.views, 0)::float AS views
							 FROM unnest($1::int[]) AS a(user_id)
							 LEFT JOIN LATERAL (
								SELECT SUM(impression_view_count) AS views FROM post_impression_metrics
								WHERE user_id = a.user_id AND created_at > NOW() - INTERVAL '30 days'
							 ) s ON TRUE`,
							[refreshIds],
						).then(({ rows: exposureRows }) => {
							const fetched = new Map((exposureRows || []).map((row) => [Number(row.user_id), Number(row.views)]));
							const fetchedAt = Date.now();
							for (const id of refreshIds) {
								exposureCache.set(id, { views: fetched.get(id) || 0, expiresAt: fetchedAt + 60000 });
							}
						}).catch(() => {
							for (const id of refreshIds) {
								const entry = exposureCache.get(id);
								if (entry) {
									entry.refreshing = false;
									entry.expiresAt = Date.now() + 5000;
								}
							}
						});
					}
				} catch (err) {
					console.warn('[recommendations] Postgres author exposure lookup failed:', err?.message || err);
					authorExposureCounts = new Map();
				}
			}
			return authorExposureCounts;
		})();

		// 拡張フォローは候補の著者についてだけ判定する。全二段先を
		// 列挙するとフォロー先の数に比例して重くなり、上限で切り捨てると
		// 候補の著者が偶然外れる。著者単位の判定は候補数で有界である。
		// 判定結果は閲覧者ごとに60秒保持し、繰り返しの取得では引かない。
		const extendedTask = (async () => {
			if (validViewerId == null || candidateRows.length === 0) return new Set();
			const authorIds = [...new Set(candidateRows.map((row) => Number(row.user_id))
				.filter((id) => Number.isSafeInteger(id) && id > 0 && id !== validViewerId && !directFollows.has(id)))];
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
				// フォロー先の一覧を渡し、候補のフォロワーの中にいるかで判定する。
				// 見つかった時点で止められるため、二段先の全列挙より軽い。
				const followIds = [...directFollows]
					.filter((followId) => Number.isSafeInteger(followId) && followId > 0);
				const { rows } = followIds.length === 0
					? { rows: [] }
					: followIds.length > 20000
						? await this.pool.query(
							`SELECT cand.id AS user_id
							 FROM unnest($2::int[]) AS cand(id)
							 WHERE EXISTS (
							   SELECT 1 FROM follows f2
							   JOIN follows f1 ON f1.follower_id = $1 AND f1.following_id = f2.follower_id
							   WHERE f2.following_id = cand.id
							 )`,
							[validViewerId, unknownIds],
						)
						: await this.pool.query(
							`SELECT cand.id AS user_id
							 FROM unnest($2::int[]) AS cand(id)
							 WHERE EXISTS (
							   SELECT 1 FROM follows f2
							   WHERE f2.follower_id = ANY($1::int[]) AND f2.following_id = cand.id
							 )`,
							[followIds, unknownIds],
						);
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

			// 候補が揃った後の付随取得は互いに独立なので並行に進める。
		const [
			{ viewerAgeEstimate, authorAgeEstimates },
			authorTrustScores,
			likeWeights,
			viewedPostIds,
			authorExposureCounts,
			extendedFollowIds,
			valueEvidence,
		] = await Promise.all([ageTask, trustTask, likeWeightsTask, viewedTask, exposureTask, extendedTask, readValueEvidence(this, candidateRows)]);
		extendedFollows = extendedFollowIds;

		// 共通の採点ユーティリティで Node.js サーバー上で高速にスコアリングする。
		// 親和性は投稿の経過時間でも割り引く（半減期48時間）。一致だけで古い投稿が
		// 新しい投稿を押し出さないようにするためで、候補の集め方は変えない。
		// 反応数の飽和スケールは、重み付きいいねが典型的に生カウントの約3分の1に
		// 圧縮される分に合わせて 8 から 3 に置く。
		const scored = scoreRecommendedPosts(candidateRows, {
			valueEvidence,
			recommendationHead,
			viewerId: validViewerId,
			keywordProfile,
			genreProfile,
			directFollows,
			extendedFollows,
			reactedPostIds,
			dislikedPostIds,
			dislikedAuthorCounts,
			negativeTagCounts,
			blockedAuthors,
			viewerAgeEstimate,
			authorAgeEstimates,
			authorTrustScores,
			now,
			limit: normalizedLimit,
			affinityHalfLifeHours: 48,
			genreHalfLifeHours: 48,
			likeWeights,
			engagementScale: 3,
			viewedPostIds,
			authorDecayPerExtra: 0.7,
			authorDecayFloor: 0.3,
			authorExposureCounts,
		});

		const selectedIds = scored.map((s) => s.id);
		const lastCandidateId = windowBoundaryRow ? Number(windowBoundaryRow.id) : null;
		return {
			ids: selectedIds,
			has_more: hasMore,
			next_cursor: hasMore && lastCandidateId
				? (encodePostCursor(windowBoundaryRow) || lastCandidateId)
				: null,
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
			'SELECT tags, genres, reply_to FROM posts WHERE id = $1 LIMIT 1',
			[normalizedPostId],
		);
		if (targetRows.length === 0) return emptyPage;
		const targetTags = normalizePostTags(targetRows[0].tags);
		const targetGenreIds = normalizePostGenres(targetRows[0].genres).map((genre) => genre.id);
		if (targetTags.length === 0 && targetGenreIds.length === 0) return emptyPage;

		// 対象ポスト自身・祖先・スレッド内の返信と、それらへのリポストは関連から除く。
		// 候補はルート投稿だけなので、スレッド内の返信そのものは候補にならない。
		// 除外が要るのは対象と祖先、およびそれらとスレッド内返信へのリポストだけであり、
		// スレッド全体は列挙しない。リポスト先がスレッド内かどうかは、リポスト先から
		// 親を辿って対象へ届くかで判定する。
		const genreProbes = targetGenreIds.map((id) => JSON.stringify([{ id }]));

		// スコアは共通タグ数×4＋共通ジャンル数×2＋関与数の合計÷3で、共通分には
		// 上限がある。関与数の合計を100単位の段に分けた降順でルート投稿を
		// 辿れば、残りの候補が取得範囲へ入り得なくなった時点で止められ、
		// 候補全体を読まずに済む。段が0の候補は共通分の上限に100÷3を足した
		// 値を超えないため、その値より高い取得範囲が確定すれば辿らなくてよい。
		// 証明できない場合は候補を GIN インデックスで絞る従来の取得へ戻る。
		let rows = null;
		const want = normalizedOffset + normalizedLimit + 1;
		if (!keysetMode && want <= 16384 && await this._relatedScanReady()) {
			const maxBonus = targetTags.length * 4 + targetGenreIds.length * 2;
			const sumSql = relatedImpressionSumSql('m');
			const bucketSql = `(${sumSql} / 100)`;
			const ancestorIds = new Set();
			if (targetRows[0].reply_to != null) {
				const { rows: ancestorRows } = await this.pool.query(
					`WITH RECURSIVE ancestor_ids AS (
						SELECT reply_to AS id FROM posts WHERE id = $1 AND reply_to IS NOT NULL
						UNION
						SELECT p.reply_to FROM posts p JOIN ancestor_ids a ON p.id = a.id WHERE p.reply_to IS NOT NULL
					)
					SELECT id FROM ancestor_ids`,
					[normalizedPostId],
				);
				for (const row of ancestorRows) ancestorIds.add(Number(row.id));
			}
			const scanCap = Math.min(want + 8192, 16384);
			const candidates = [];
			let scanned = 0;
			let cursor = null;
			let proven = false;
			let exhausted = false;
			while (scanned < scanCap) {
				const batchSize = Math.min(8192, scanCap - scanned, Math.max(256, want - candidates.length));
				const batchValues = [targetTags.length > 0 ? targetTags : genreProbes];
				const candidateSql = targetTags.length > 0
					? '(p.tags ?| $1::text[])'
					: '(p.genres @> ANY($1::jsonb[]))';
				const batchScoreSql = relatedScoreSql('p', targetTags, targetGenreIds, batchValues,'m');
				batchValues.push(batchSize);
				const limitIdx = batchValues.length;
				let cursorSql = '';
				if (cursor) {
					batchValues.push(cursor.bucket, cursor.createdAt, cursor.id);
					cursorSql = ` AND (${bucketSql}, m.created_at, m.post_id) < ($${batchValues.length - 2}, $${batchValues.length - 1}, $${batchValues.length})`;
				}
				const viewerClause = this._viewerPostExclusionSql('p', batchValues, viewerId,
					viewerFlags);
				const { rows: batch } = await this.pool.query(
					`SELECT p.id, p.created_at, p.repost_to,
						${sumSql} AS impression_sum,
						${candidateSql} AS is_candidate,
						CASE WHEN ${candidateSql} THEN ${batchScoreSql} ELSE 0 END AS related_score
					FROM post_impression_metrics m JOIN posts p ON p.id=m.post_id
					WHERE m.reply_to IS NULL AND ${bucketSql} > 0${viewerClause ? ` AND ${viewerClause}` : ''}${cursorSql}
					ORDER BY ${bucketSql} DESC, m.created_at DESC, m.post_id DESC
					LIMIT $${limitIdx}`,
					batchValues,
				);
				if (batch.length === 0) { exhausted = true; break; }
				scanned += batch.length;
				const last = batch[batch.length - 1];
				cursor = {
					bucket: Math.trunc((Number(last.impression_sum) || 0) / 100),
					createdAt: last.created_at,
					id: Number(last.id),
				};

				const fresh = [];
				for (const row of batch) {
					const id = Number(row.id);
					if (!row.is_candidate || id === normalizedPostId || ancestorIds.has(id)) continue;
					const repostTo = row.repost_to == null ? null : Number(row.repost_to);
					if (repostTo != null && (repostTo === normalizedPostId || ancestorIds.has(repostTo))) continue;
					row.related_score = Number(row.related_score);
					row.related_time = new Date(row.created_at).getTime();
					fresh.push(row);
				}
				// リポスト先がスレッド内の返信である候補を除く。判定は
				// リポスト先から親を辿って対象へ届くかで、候補分だけ行う。
				const repostTargets = [...new Set(fresh
					.map((row) => (row.repost_to == null ? null : Number(row.repost_to)))
					.filter((id) => id != null))];
				if (repostTargets.length > 0) {
					const { rows: threadRows } = await this.pool.query(
						`WITH RECURSIVE up(root_id, id) AS (
							SELECT p.id, p.reply_to FROM posts p
							WHERE p.id = ANY($1::int[]) AND p.reply_to IS NOT NULL
							UNION
							SELECT up.root_id, p.reply_to FROM posts p
							JOIN up ON p.id = up.id WHERE p.reply_to IS NOT NULL
						)
						SELECT DISTINCT root_id FROM up WHERE id = $2`,
						[repostTargets, normalizedPostId],
					);
					const threadIds = new Set(threadRows.map((row) => Number(row.root_id)));
					for (const row of fresh) {
						if (row.repost_to == null || !threadIds.has(Number(row.repost_to))) candidates.push(row);
					}
				} else {
					candidates.push(...fresh);
				}

				if (batch.length < batchSize) { exhausted = true; break; }
				if (candidates.length >= want) {
					const scores = candidates.map((row) => row.related_score).sort((x, y) => y - x);
					if (((cursor.bucket + 1) * 100) / 3 + maxBonus < scores[want - 1] - 1e-9) { proven = true; break; }
				} else if (candidates.length === 0
					|| scanned + Math.ceil(((want - candidates.length) * scanned) / candidates.length) > scanCap) {
					// この密度では上限まで辿っても取得範囲に届かないため、
					// 早めに従来の取得へ戻る。
					break;
				}
			}
			if (!proven && exhausted && candidates.length >= want) {
				const scores = candidates.map((row) => row.related_score).sort((x, y) => y - x);
				if (scores[want - 1] > maxBonus + 100 / 3 + 1e-9) proven = true;
			}
			if (proven) {
				rows = [...candidates].sort(compareRelatedRows)
					.slice(normalizedOffset, normalizedOffset + normalizedLimit + 1);
			}
		}
		if (!rows) {
			const hasKeysetCursor = keysetMode && cursorId != null;
			const values = hasKeysetCursor
				? [normalizedPostId, targetTags, normalizedLimit + 1, 0, genreProbes,
					cursorScore, new Date(cursorTime).toISOString(), cursorId]
				: [normalizedPostId, targetTags, normalizedLimit + 1, keysetMode ? 0 : normalizedOffset, genreProbes];
			// スコアは候補を絞る段階で計算し、タグとジャンルの本体は
			// 候補の保持へ持ち込まない。候補の実体化は、順序走査で
			// 全件にタグ判定を掛ける計画へ化けないために残す。
			const scoreSql = relatedScoreTimes3Sql('p', targetTags, targetGenreIds, values,'m');
			// タグ・ジャンル索引だけで上界を測り、全候補を二重に実体化しない。
			const candidateProbe = await this.pool.query(
				`SELECT count(*) AS count FROM (
					SELECT 1 FROM posts WHERE
					 (${targetTags.length>0 ? 'tags ?| $1::text[]' : 'genres @> ANY($1::jsonb[])'})
					LIMIT $2
				) probe`, [targetTags.length>0?targetTags:genreProbes,RELATED_METRIC_LOOKUP_LIMIT+1],
			);
			const useLookup = Number(candidateProbe.rows[0]?.count || 0) <= RELATED_METRIC_LOOKUP_LIMIT;
			const joinSql = useLookup
				? `JOIN LATERAL (SELECT impression_view_count,impression_reaction_count,impression_detail_count
					FROM post_impression_metrics WHERE post_id=p.id OFFSET 0) m ON true`
				: `JOIN (SELECT post_id,impression_view_count,impression_reaction_count,impression_detail_count
					FROM post_impression_metrics OFFSET 0) m ON m.post_id=p.id`;
			const viewerClause = this._viewerPostExclusionSql('p', values, viewerId,
				viewerFlags);
			const candidateMatchSql = `(
					(COALESCE(array_length($2::text[], 1), 0) > 0 AND p.tags ?| $2::text[])
					OR (
						COALESCE(array_length($2::text[], 1), 0) = 0
						AND p.genres @> ANY($5::jsonb[])
					)
				)`;
			// 疎な候補だけはタグ・ジャンル索引から必要な行を先に取得する。
			// ルート投稿全体の索引を BitmapAnd で走査する必要はない。
			// OFFSET 0 はこの絞り込みと後続のルート/閲覧条件を分離し、
			// 元の述語・同じSQLスナップショット内で結果を変えずに先に絞る。
			const candidateSourceSql = useLookup
				? `(SELECT p.* FROM posts p WHERE ${candidateMatchSql} OFFSET 0) p`
				: 'posts p';
			({ rows } = await this.pool.query(
			`WITH RECURSIVE ancestor_ids AS (
				SELECT reply_to AS id FROM posts WHERE id = $1 AND reply_to IS NOT NULL
				UNION
				SELECT p.reply_to FROM posts p JOIN ancestor_ids a ON p.id = a.id WHERE p.reply_to IS NOT NULL
			),
			candidates AS MATERIALIZED (
				SELECT p.id, p.created_at, p.repost_to, ${scoreSql} AS related_score
				FROM ${candidateSourceSql} ${joinSql}
				WHERE p.reply_to IS NULL
				  AND p.id <> $1
				  AND p.id NOT IN (SELECT id FROM ancestor_ids)
				  ${useLookup ? '' : `AND ${candidateMatchSql}`}
				  ${viewerClause ? `AND ${viewerClause}` : ''}
			)
			SELECT ${keysetMode ? 'c.id, c.related_score, c.created_at' : 'c.id'}
			FROM candidates c
			WHERE (c.repost_to IS NULL
			   OR (
				c.repost_to <> $1
				AND c.repost_to NOT IN (SELECT id FROM ancestor_ids)
				AND NOT EXISTS (
					WITH RECURSIVE up(id) AS (
						SELECT p.reply_to FROM posts p
						WHERE p.id = c.repost_to AND p.reply_to IS NOT NULL
						UNION
						SELECT p.reply_to FROM posts p JOIN up ON p.id = up.id
						WHERE p.reply_to IS NOT NULL
					)
					SELECT 1 FROM up WHERE up.id = $1
				)
			   ))
			${hasKeysetCursor ? 'AND (c.related_score, c.created_at, c.id) < ($6, $7, $8)' : ''}
			ORDER BY c.related_score DESC, c.created_at DESC, c.id DESC
			LIMIT $3 OFFSET $4`,
				values,
			));
		}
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
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query(
				'SELECT tags, genres, content, view_content FROM posts WHERE id = $1 LIMIT 1',
				[pId],
			);
			const post = rows[0];
			if (!post) return false;
			// 低評価の記録自体を一度だけの印にし、繰り返しで親和度を下げ続けない。
			const claimed = await client.query(
				`INSERT INTO post_feedback (user_id, post_id, kind, created_at)
				 VALUES ($1, $2, 'not_interested', NOW())
				 ON CONFLICT (user_id, post_id, kind) DO NOTHING
				 RETURNING post_id`,
				[uId, pId],
			);
			if (claimed.rows.length === 0) return true;
			let tags = normalizePostTags(post.tags);
			if (tags.length === 0) {
				const keywords = await extractPostKeywords(post.view_content || post.content || '');
				tags = normalizePostTags(keywords);
			}
			if (tags.length > 0) {
				await this._adjustUserKeywordAffinitiesForTags(client, uId, tags, -15);
			}
			await this._adjustUserGenreAffinitiesForGenres(client, uId, post.genres, -15);
			return true;
		});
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

	// 関連ポストの順序走査に使う索引の有無。マイグレーション前の DB では
	// 候補を絞る従来の取得に落とす。
	async _relatedScanReady() {
		const cached = this._relatedScanIndexState;
		if (cached && (cached.ready || Date.now() - cached.checkedAt < 60000)) return cached.ready;
		let ready = false;
		try {
			const { rows } = await this.pool.query(
				"SELECT 1 FROM pg_indexes WHERE indexname = 'idx_posts_root_impression_related' LIMIT 1",
			);
			ready = rows.length > 0;
		} catch (_) {
			ready = false;
		}
		this._relatedScanIndexState = { ready, checkedAt: Date.now() };
		return ready;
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
