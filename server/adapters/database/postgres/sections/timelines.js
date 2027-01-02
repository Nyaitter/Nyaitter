'use strict';

const { assertTimelineTab } = require('../../../../utils/timelineTabs');

const { encodePostCursor, decodePostCursor } = require('../../../../utils/postCursor');
const { postRowColumns, normalizePostRow, publishedRepostSql } = require('./postRows');

const methods = {
	// タイムライン候補の段階で除く著者（閲覧者がブロック／ミュートした相手）。
	// 下流の可視性判定でも必ず落ちるため、候補から除いても表示は変わらない。
	// getRecommendedPostIds と同じく 300 件で有界化し、60 秒キャッシュする。
	// 閲覧者のブロック一覧を1回だけ取る。返信一覧の閲覧者除外は
	// 一覧を ANY() 引数で渡し、走査行ごとの jsonb 包含判定を避ける。
	async _getViewerBlockIds(validViewerId) {
		if (validViewerId == null) return null;
		if (!this._viewerBlockIdsCache) this._viewerBlockIdsCache = new Map();
		const cached = this._viewerBlockIdsCache.get(validViewerId);
		if (cached && cached.expiresAt > Date.now()) return cached.ids;
		const viewer = await this.getUserById(validViewerId).catch(() => null);
		const ids = Array.isArray(viewer?.block) ? [...viewer.block] : [];
		if (this._viewerBlockIdsCache.size >= 2000) this._viewerBlockIdsCache.clear();
		this._viewerBlockIdsCache.set(validViewerId, { ids, expiresAt: Date.now() + 60000 });
		return ids;
	},

	async _getViewerMuteIds(validViewerId) {
		if (validViewerId == null) return null;
		if (!this._viewerMuteIdsCache) this._viewerMuteIdsCache = new Map();
		const cached = this._viewerMuteIdsCache.get(validViewerId);
		if (cached && cached.expiresAt > Date.now()) return cached.ids;
		const ids = await this.getMuteIds(validViewerId).catch(() => []);
		if (this._viewerMuteIdsCache.size >= 2000) this._viewerMuteIdsCache.clear();
		this._viewerMuteIdsCache.set(validViewerId, { ids, expiresAt: Date.now() + 60000 });
		return ids;
	},

	async _getTimelineExcludedAuthorIds(validViewerId) {
		if (validViewerId == null) return new Set();
		if (!this._blockCache) this._blockCache = new Map();
		if (!this._muteCache) this._muteCache = new Map();
		const now = Date.now();
		const cachedBlock = this._blockCache.get(validViewerId);
		const cachedMute = this._muteCache.get(validViewerId);
		let blockedAuthors = cachedBlock && cachedBlock.expiresAt > now
			? cachedBlock.blocks
			: null;
		let mutedAuthors = cachedMute && cachedMute.expiresAt > now
			? cachedMute.mutes
			: null;
		if (blockedAuthors == null || mutedAuthors == null) {
			const [viewer, muteIds] = await Promise.all([
				blockedAuthors == null ? this.getUserById(validViewerId).catch(() => null) : Promise.resolve(null),
				mutedAuthors == null ? this.getMuteIds(validViewerId).catch(() => []) : Promise.resolve([]),
			]);
			if (blockedAuthors == null) {
				blockedAuthors = new Set(Array.isArray(viewer?.block) ? viewer.block.map(Number).filter(Number.isInteger) : []);
				if (this._blockCache.size >= 2000) this._blockCache.clear();
				this._blockCache.set(validViewerId, { blocks: blockedAuthors, expiresAt: Date.now() + 60000 });
			}
			if (mutedAuthors == null) {
				mutedAuthors = new Set((muteIds || []).map(Number).filter(Number.isInteger));
				if (this._muteCache.size >= 2000) this._muteCache.clear();
				this._muteCache.set(validViewerId, { mutes: mutedAuthors, expiresAt: Date.now() + 60000 });
			}
		}
		return new Set([...blockedAuthors, ...mutedAuthors]
			.filter((id) => Number.isSafeInteger(id) && id > 0 && id !== validViewerId)
			.slice(0, 300));
	},

	async getTimelinePostIds({ tab = 'foryou', followIds = [], viewerId = null, limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null } = {}) {
		assertTimelineTab(tab);
		if (tab === 'foryou') return this.getRecommendedPostIds({ viewerId, limit, offset, beforeId, cursor, cursorCreatedAt, cursorId });
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const normalizedOffset = (decodedCursor || (Number.isInteger(Number(beforeId)) && Number(beforeId) > 0))
			? 0
			: Math.max(0, Number(offset) || 0);
		const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
			? Number(beforeId)
			: null;
		const parsedViewerId = Number(viewerId);
		const validViewerId = Number.isSafeInteger(parsedViewerId) && parsedViewerId > 0 ? parsedViewerId : null;
		const excludedAuthorIds = await this._getTimelineExcludedAuthorIds(validViewerId);
		const excludedAuthorIdList = [...excludedAuthorIds];
		// ブロック/ミュートの組み合わせごとに SQL 文字列が変わってプランキャッシュが
		// 膨らまないよう、除外著者は配列パラメータで渡す。
		const exclusionSql = excludedAuthorIdList.length > 0
			? ' AND user_id <> ALL($PEXCLUDE::int[])'
			: '';
		const authorSelect = `u.id AS author_id, u.name AS author_name, u.scid AS author_scid, u.handle AS author_handle, u.handle_id AS author_handle_id, u.icon_data AS author_icon_data, u.bio AS author_bio, u.header_image AS author_header_image, u.verify AS author_verify, u.admin AS author_admin, u.settings AS author_settings, u.reward_badges AS author_reward_badges, u.block AS author_block, u.created_at AS author_created_at, u.shadow AS author_shadow`;
		const outerSelect = validViewerId == null
			? `${postRowColumns('p')}, ${authorSelect}`
			: `${postRowColumns('p')}, ${authorSelect},
				(l_viewer.post_id IS NOT NULL) AS liked_by_me,
				(s_viewer.post_id IS NOT NULL) AS starred_by_me,
				${publishedRepostSql('p.id', validViewerId)} AS reposted_by_me`;
		const viewerReactionJoins = validViewerId == null
			? ''
			: `LEFT JOIN likes l_viewer ON l_viewer.post_id = p.id AND l_viewer.user_id = ${validViewerId}
			LEFT JOIN stars s_viewer ON s_viewer.post_id = p.id AND s_viewer.user_id = ${validViewerId}`;

		// 対象の判定と並び替えは ID と作成日時だけで行い、本文と著者は
		// 最終的な取得分だけを引く。深い位置の取得でも、飛ばす分の
		// 投稿本体を読まない形にする。
		const outerFromTopIds = `
			SELECT ${outerSelect}
			FROM top_ids t
			JOIN posts p ON p.id = t.id
			LEFT JOIN users u ON u.id = p.user_id
			${viewerReactionJoins}
			ORDER BY p.created_at DESC, p.id DESC
		`;
		const wrapTopIds = (innerQuery) => `
			WITH top_ids AS (
				${innerQuery}
			)
			${outerFromTopIds}
		`;

		let query;
		let values;
		let rows;

		if (tab === 'following' || tab === 'friends') {
			let authorIds;
			if (validViewerId != null) {
				const { rows: authorRows } = await this.pool.query(
					tab === 'friends'
						? `SELECT f1.following_id AS author_id FROM follows f1
							JOIN follows f2 ON f2.follower_id = f1.following_id AND f2.following_id = $1
							WHERE f1.follower_id = $1`
						: 'SELECT following_id AS author_id FROM follows WHERE follower_id = $1',
					[validViewerId],
				);
				authorIds = authorRows.map((row) => Number(row.author_id));
			} else {
				authorIds = [...new Set((followIds || []).map(Number).filter(Number.isSafeInteger))];
			}
			if (excludedAuthorIds.size > 0) {
				authorIds = authorIds.filter((id) => !excludedAuthorIds.has(Number(id)));
			}
			if (authorIds.length === 0) return { ids: [], posts: [], has_more: false, next_cursor: null };

			// 本文は最終的な取得分だけを引く。取得方法は2つあり、結果は一致する。
			// 著者ごとに新しい順で集める形は著者数に比例し、新しい順の走査で
			// 著者を判定する形は対象著者の投稿の密度に比例する。著者が多い
			// 場合は走査を短い制限時間で試し、超えたら著者ごとの形で引く。
			const pageLimit = Math.trunc(normalizedLimit) + 1;
			let pagingCondition = '';
			let rangeLimit = pageLimit;
			let offsetClause = '';
			if (decodedCursor) {
				pagingCondition = 'AND (created_at, id) < ($2, $3)';
				values = [authorIds, decodedCursor.createdAt, decodedCursor.id];
			} else if (normalizedBeforeId != null) {
				pagingCondition = 'AND id < $2';
				values = [authorIds, normalizedBeforeId];
			} else {
				rangeLimit = Math.trunc(normalizedOffset) + pageLimit;
				offsetClause = ' OFFSET $2';
				values = [authorIds, normalizedOffset];
			}
			const lateralQuery = `
				WITH top_ids AS (
					SELECT p.id, p.created_at
					FROM unnest($1::int[]) AS a(author_id)
					JOIN LATERAL (
						SELECT id, created_at FROM posts
						WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
						  ${pagingCondition}
						ORDER BY created_at DESC, id DESC LIMIT ${rangeLimit}
					) p ON TRUE
					ORDER BY p.created_at DESC, p.id DESC LIMIT ${pageLimit}${offsetClause}
				)
				${outerFromTopIds}
			`;
			// 深い位置と著者が多い場合は、著者ごとに必要な分だけを集める。
			// 集めた分で足りるかは、境界より新しい投稿が著者ごとの上限を
			// 超える著者がいないことで確かめる。超える著者がいれば、その
			// 著者の境界より新しい分だけを追加で集めて合わせる。集めた分と
			// 追加分以外は境界より新しくならないため、取得範囲は変わらない。
			const tryBounded = async (scanFallback) => {
				// 集め量は取得範囲を著者数で割った分に少しの余裕を足した量で
				// 足りる。余裕を超えて新しい投稿を持つ著者は、境界の確認で
				// 見つけて追加分を合わせるため、結果は集め量によらない。
				let perAuthor = scanFallback
					? Math.max(1, Math.ceil((rangeLimit / authorIds.length) * 1.5))
					: Math.ceil((rangeLimit / authorIds.length) * 1.3) + 8;
				// 浅い取得は最初の候補と追加分を同じスナップショットで集める。
				// 先頭の取得範囲に上限分すべてが現れた著者だけが、まだ新しい
				// 候補を持ち得る。追加分も取得範囲以上には必要ない。
				if (perAuthor < rangeLimit && rangeLimit <= 512) {
					const extrasSql = (withCutoff) => `
						SELECT id, created_at FROM posts
						WHERE user_id = b.author_id AND group_id IS NULL AND reply_to IS NULL
						  AND (created_at, id) < (b.created_at, b.id)
						  ${pagingCondition}
						  ${withCutoff ? 'AND (created_at, id) > (c.created_at, c.id)' : ''}
						ORDER BY created_at DESC, id DESC LIMIT ${rangeLimit - perAuthor}`;
					const { rows } = await this.pool.query(`
						WITH prefix AS MATERIALIZED (
							SELECT p.id, p.created_at, a.author_id
							FROM unnest($1::int[]) AS a(author_id)
							JOIN LATERAL (
								SELECT id, created_at FROM posts
								WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
								  ${pagingCondition}
								ORDER BY created_at DESC, id DESC LIMIT ${perAuthor}
							) p ON TRUE
							ORDER BY p.created_at DESC, p.id DESC LIMIT ${rangeLimit}
						),
						cutoff AS MATERIALIZED (
							SELECT id, created_at FROM prefix
							ORDER BY created_at DESC, id DESC LIMIT 1 OFFSET ${rangeLimit - 1}
						),
						hot AS (
							SELECT author_id FROM prefix GROUP BY author_id HAVING count(*) = ${perAuthor}
						),
						bounds AS (
							SELECT DISTINCT ON (p.author_id) p.author_id, p.created_at, p.id
							FROM prefix p JOIN hot h USING(author_id)
							ORDER BY p.author_id, p.created_at ASC, p.id ASC
						),
						top_ids AS (
							SELECT id, created_at FROM (
								SELECT id, created_at FROM prefix
								UNION ALL
								SELECT p.id, p.created_at
								FROM bounds b CROSS JOIN cutoff c
								JOIN LATERAL (${extrasSql(true)}) p ON TRUE
								UNION ALL
								SELECT p.id, p.created_at
								FROM bounds b
								JOIN LATERAL (${extrasSql(false)}) p ON TRUE
								WHERE NOT EXISTS (SELECT 1 FROM cutoff)
							) merged
							ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}${offsetClause}
						)
						${outerFromTopIds}`,
						values,
					);
					return rows;
				}
				while (perAuthor < rangeLimit
					&& authorIds.length * perAuthor <= rangeLimit * 4 + 50000) {
					const boundedSelect = `
						SELECT p.id, p.created_at
						FROM unnest($1::int[]) AS a(author_id)
						JOIN LATERAL (
							SELECT id, created_at FROM posts
							WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
							  ${pagingCondition}
							ORDER BY created_at DESC, id DESC LIMIT ${perAuthor}
						) p ON TRUE`;
					const boundedQuery = `
						WITH top_ids AS (
							${boundedSelect}
							ORDER BY p.created_at DESC, p.id DESC LIMIT ${pageLimit}${offsetClause}
						)
						${outerFromTopIds}
					`;
					const bounded = await this.pool.query(boundedQuery, values);
					if (bounded.rows.length < pageLimit) return null;
					const cutoff = bounded.rows[bounded.rows.length - 1];
					// 先頭から引く場合は、境界より新しい分に現れる著者だけが
					// 上限を超え得るため、確認はその著者に限る。
					const hotCandidateIds = (!offsetClause || normalizedOffset === 0)
						? [...new Set(bounded.rows.slice(0, -1).map((row) => Number(row.user_id)))]
						: authorIds;
					const hotValues = pagingCondition
						? [hotCandidateIds, ...values.slice(1), cutoff.created_at, cutoff.id]
						: [hotCandidateIds, cutoff.created_at, cutoff.id];
					const cutoffIdx = hotValues.length - 1;
					// 件数は、追加分が多すぎて集め直す境目まで数えれば足りる。
					const countCap = perAuthor + rangeLimit * 2 + 10001;
					const { rows: hotRows } = await this.pool.query(
						`SELECT a.author_id, x.n
						 FROM unnest($1::int[]) AS a(author_id)
						 JOIN LATERAL (
							SELECT count(*)::int AS n FROM (
								SELECT 1 FROM posts
								WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
								  ${pagingCondition}
								  AND (created_at, id) > ($${cutoffIdx}, $${cutoffIdx + 1})
								LIMIT ${countCap}
							) counted
						 ) x ON x.n > ${perAuthor}`,
						hotValues,
					);
					if (hotRows.length === 0) return bounded.rows;
					const extraTotal = hotRows.reduce((sum, row) => sum + (Number(row.n) - perAuthor), 0);
					if (extraTotal > rangeLimit * 2 + 10000) {
						perAuthor *= 2;
						continue;
					}
					const hotIds = hotRows.map((row) => Number(row.author_id));
					const maxExtra = Math.max(...hotRows.map((row) => Number(row.n)));
					if (!offsetClause || normalizedOffset === 0) {
						// 取得範囲は集めた先頭分と追加分のどちらかに入るため、
						// 追加分だけを引いて合わせれば足りる。
						const extraValues = pagingCondition
							? [hotIds, ...values.slice(1), cutoff.created_at, cutoff.id]
							: [hotIds, cutoff.created_at, cutoff.id];
						const extraCutoffIdx = extraValues.length - 1;
						const { rows: extraRows } = await this.pool.query(
							`WITH top_ids AS (
								SELECT p.id, p.created_at
								FROM unnest($1::int[]) AS a(author_id)
								JOIN LATERAL (
									SELECT id, created_at FROM posts
									WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
									  ${pagingCondition}
									  AND (created_at, id) > ($${extraCutoffIdx}, $${extraCutoffIdx + 1})
									ORDER BY created_at DESC, id DESC LIMIT ${maxExtra} OFFSET ${perAuthor}
								) p ON TRUE
								ORDER BY p.created_at DESC, p.id DESC LIMIT ${pageLimit}
							)
							${outerFromTopIds}`,
							extraValues,
						);
						return [...bounded.rows, ...extraRows]
							.sort((a, b) => (new Date(b.created_at) - new Date(a.created_at)) || (Number(b.id) - Number(a.id)))
							.slice(0, pageLimit);
					}
					const combinedValues = [...values, hotIds, cutoff.created_at, cutoff.id];
					const hotIdx = combinedValues.length - 2;
					const combinedCutoffIdx = combinedValues.length - 1;
					const combinedQuery = `
						WITH top_ids AS (
							SELECT id, created_at FROM (
								${boundedSelect}
								UNION ALL
								SELECT p.id, p.created_at
								FROM unnest($${hotIdx}::int[]) AS a(author_id)
								JOIN LATERAL (
									SELECT id, created_at FROM posts
									WHERE user_id = a.author_id AND group_id IS NULL AND reply_to IS NULL
									  ${pagingCondition}
									  AND (created_at, id) > ($${combinedCutoffIdx}, $${combinedCutoffIdx + 1})
									ORDER BY created_at DESC, id DESC LIMIT ${maxExtra} OFFSET ${perAuthor}
								) p ON TRUE
							) merged
							ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}${offsetClause}
						)
						${outerFromTopIds}
					`;
					const combined = await this.pool.query(combinedQuery, combinedValues);
					return combined.rows;
				}
				return null;
			};
			const manyAuthors = authorIds.length >= 50;
			if (!pagingCondition && authorIds.length >= 50 && rangeLimit >= 2048 && rangeLimit <= 65536) {
				rows = await tryBounded(false);
			}
			if (rows) {
				// 上の取得で確定している。
			} else if (authorIds.length < 50) {
				({ rows } = await this.pool.query(lateralQuery, values));
			} else {
				// 走査が制限時間を超えた閲覧者は、対象著者の投稿が薄い。
				// 同じ深さ区分ではしばらく走査を試さず、著者ごとの形で引く。
				// フォロー先が変わっても結果は同じで、選び直しは期限後になる。
				if (!this._followingScanPlanCache) this._followingScanPlanCache = new Map();
				const scanPlanKey = validViewerId != null
					? `${tab}:${validViewerId}`
					: `${tab}:guest:${authorIds.length}:${authorIds[0]}:${authorIds[authorIds.length - 1]}`;
				const depthBucket = rangeLimit <= 64 ? 0 : rangeLimit <= 512 ? 1 : 2;
				const remembered = this._followingScanPlanCache.get(scanPlanKey);
				if (remembered && remembered.expiresAt > Date.now() && depthBucket >= remembered.minBucket) {
					rows = manyAuthors ? await tryBounded(true) : null;
					if (!rows) ({ rows } = await this.pool.query(lateralQuery, values));
				} else {
					const scanQuery = `
						WITH top_ids AS (
							SELECT id, created_at FROM posts
							WHERE user_id = ANY($1::int[]) AND group_id IS NULL AND reply_to IS NULL
							  ${pagingCondition}
							ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}${offsetClause}
						)
						${outerFromTopIds}
					`;
					try {
						rows = await this._withTransaction(async (client) => {
							await client.query(`SET LOCAL statement_timeout = '${Math.min(500, 30 + rangeLimit + Math.floor(authorIds.length / 20))}ms'`);
							const result = await client.query(scanQuery, values);
							return result.rows;
						});
						if (remembered && depthBucket >= remembered.minBucket) {
							this._followingScanPlanCache.delete(scanPlanKey);
						}
					} catch (error) {
						if (error?.code !== '57014') throw error;
						if (this._followingScanPlanCache.size >= 512) this._followingScanPlanCache.clear();
						const minBucket = remembered && remembered.expiresAt > Date.now()
							? Math.min(remembered.minBucket, depthBucket)
							: depthBucket;
						this._followingScanPlanCache.set(scanPlanKey, {
							minBucket,
							expiresAt: Date.now() + 600000,
						});
						rows = manyAuthors ? await tryBounded(true) : null;
						if (!rows) ({ rows } = await this.pool.query(lateralQuery, values));
					}
				}
			}
		} else {
			const pageLimit = Math.trunc(normalizedLimit) + 1;
			const pageOffset = Math.trunc(normalizedOffset);
			let pagingCondition = '';
			let offsetClause = '';
			const pagingValues = [];
			if (decodedCursor) {
				pagingCondition = 'AND (created_at, id) < ($1, $2)';
				pagingValues.push(decodedCursor.createdAt, decodedCursor.id);
			} else if (normalizedBeforeId != null) {
				pagingCondition = 'AND id < $1';
				pagingValues.push(normalizedBeforeId);
			} else {
				offsetClause = ' OFFSET $1';
			}
			query = wrapTopIds(`
				SELECT id, created_at FROM posts
				WHERE group_id IS NULL AND announcement = TRUE AND reply_to IS NULL ${pagingCondition}${exclusionSql}
				ORDER BY created_at DESC, id DESC LIMIT ${pageLimit}${offsetClause}
			`);
			values = [...pagingValues, ...(offsetClause ? [pageOffset] : [])];
		}
		if (excludedAuthorIdList.length > 0 && query?.includes('$PEXCLUDE')) {
			values = [...values, excludedAuthorIdList];
			query = query.replaceAll('$PEXCLUDE', `$${values.length}`);
		}
		if (!rows) ({ rows } = await this.pool.query(query, values));
		await this._applyPostBodyArchive(rows);
		const normalizedRows = rows.map(normalizePostRow);
		const posts = normalizedRows.slice(0, normalizedLimit);
		const ids = posts.map((post) => Number(post.id));
		const lastPost = posts.length > 0 ? posts[posts.length - 1] : null;
		const nextCursor = rows.length > normalizedLimit && lastPost
			? (encodePostCursor(lastPost) || ids[ids.length - 1])
			: null;
		return {
			ids,
			posts,
			has_more: rows.length > normalizedLimit,
			next_cursor: nextCursor,
		};
	},

	async getProfilePostIds({ userId, subType = 'all', order = 'latest', limit = 30, offset = 0, beforeId = null, cursor = null, cursorCreatedAt = null, cursorId = null, viewerId = null } = {}) {
		if (order !== 'latest') { beforeId = null; cursor = null; cursorCreatedAt = null; cursorId = null; }
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 30, 100));
		const decodedCursor = cursorCreatedAt && cursorId
			? { createdAt: cursorCreatedAt, id: Number(cursorId) }
			: (typeof cursor === 'string' && cursor.trim() ? decodePostCursor(cursor.trim()) : null);
		const normalizedOffset = decodedCursor ? 0 : Math.max(0, Number(offset) || 0);
		const normalizedBeforeId = Number.isInteger(Number(beforeId)) && Number(beforeId) > 0
			? Number(beforeId)
			: null;
		const values = [Number(userId)];
		const orderSql = order === 'oldest' ? 'created_at ASC, id ASC' : order === 'recommended' ? '(COALESCE(like_count,0)*2 + COALESCE(star_count,0)*3 + COALESCE(repost_count,0)*4 + COALESCE(reply_count,0)) DESC, created_at DESC, id DESC' : 'created_at DESC, id DESC';
		const outerOrderSql = order === 'oldest' ? 'p.created_at ASC, p.id ASC' : order === 'recommended' ? '(COALESCE(p.like_count,0)*2 + COALESCE(p.star_count,0)*3 + COALESCE(p.repost_count,0)*4 + COALESCE(p.reply_count,0)) DESC, p.created_at DESC, p.id DESC' : 'p.created_at DESC, p.id DESC';
		const clauses = ['user_id = $1', 'group_id IS NULL'];
		// All candidates belong to $1; block/lock/follow facts are author-wide.
		// The row-level lock, schedule and reply-target checks remain correlated.
		const viewerClause = this._viewerPostExclusionSql('', values, viewerId,
			{ block: true, locked: true, scheduled: true, fixedAuthorParam: 1 });
		if (viewerClause) clauses.push(viewerClause);
		if (subType === 'posts_only') clauses.push('reply_to IS NULL');
		// 反応順の返信だけの取得は、返信だけの部分索引を条件の証明に使って
		// 全返信のビットマップを作る計画に化けることがある。条件の形を
		// 変えて、その索引を証明に使わせない。意味は同じ。
		if (subType === 'replies_only') clauses.push(order === 'recommended' ? '(reply_to + 0) IS NOT NULL' : 'reply_to IS NOT NULL');
		if (decodedCursor) {
			values.push(decodedCursor.createdAt, decodedCursor.id);
			clauses.push(`(created_at, id) < ($${values.length - 1}, $${values.length})`);
		} else if (normalizedBeforeId != null) {
			values.push(normalizedBeforeId);
			clauses.push(`id < $${values.length}`);
		}
		values.push(normalizedLimit + 1);
		const limitParam = values.length;
		let offsetSql = '';
		if (normalizedBeforeId == null && !decodedCursor) {
			values.push(normalizedOffset);
			offsetSql = ` OFFSET $${values.length}`;
		}
		// 並びと取得範囲は ID と並びに要る列だけで決め、本文は取得分だけを引く。
		// 深い位置や反応順でも、飛ばす分の投稿本体を読まない。
		const { rows } = await this.pool.query(
			`WITH top_ids AS (
				SELECT id FROM posts WHERE ${clauses.join(' AND ')}
				ORDER BY ${orderSql} LIMIT $${limitParam}${offsetSql}
			)
			SELECT ${postRowColumns('p')} FROM top_ids t JOIN posts p ON p.id = t.id
			ORDER BY ${outerOrderSql}`,
			values,
		);
		await this._applyPostBodyArchive(rows);
		const normalizedRows = rows.map(normalizePostRow).filter(Boolean);
		const ids = normalizedRows.slice(0, normalizedLimit).map((post) => Number(post.id));
		return {
			ids,
			use_offset_pagination: order !== 'latest',
			posts: normalizedRows.slice(0, normalizedLimit),
			has_more: rows.length > normalizedLimit,
			next_cursor: order === 'latest' && rows.length > normalizedLimit && ids.length > 0
				? (encodePostCursor(normalizedRows[normalizedLimit - 1]) || ids[ids.length - 1])
				: null,
		};
	},
};

module.exports = { methods };
