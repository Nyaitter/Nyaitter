'use strict';

const { matchesSearchAuthor, matchesPostSearch, buildPostSearchSql } = require('./postSearchQuery');
const { extractViewContent } = require('./viewContent');
const { createFuzzyMatcher } = require('./fuzzySearch');
const { isUserId } = require('./userIds');

const MAX_WINDOW = 100;
const PROFILE_REACTION_ORDER_VERSION = 'dated-desc-post-asc-v2';

function matchRow(post, { query, filters, phase }, related, getReplyAuthor, getAuthor, fuzzyMatch) {
	const author = getAuthor?.(post.userId ?? post.user_id);
	if (filters && filters.advanced !== false) return matchesPostSearch(post, filters, getReplyAuthor, author);
	if (!query) return true;
	const view = post.viewContent || post.view_content || extractViewContent(post.content || '');
	let tags = post.tags;
	if (typeof tags === 'string') { try { tags = JSON.parse(tags); } catch { tags = []; } }
	const fields = [view, ...(Array.isArray(tags) ? tags : [])].map(v => String(v).toLowerCase());
	const direct = fields.some(v => v.includes(query)) || matchesSearchAuthor(author, query)
		|| !!filters?.tokens[0]?.authorIds?.includes(Number(post.userId ?? post.user_id));
	if (direct || phase === 'direct') return direct && phase !== 'related';
	return fields.some(v => related.some(word => v.includes(word)) || fuzzyMatch(v));
}

// Return one key per candidate, including nonmatches, so a sparse window can always advance.
function classifySearchWindow(rows, options, related = [], getReplyAuthor, getAuthor) {
	const selected = rows.slice(0, options.limit);
	const fuzzyMatch = options.query && (!options.filters || options.filters.advanced === false) && options.phase !== 'direct' ? createFuzzyMatcher(options.query, 0.8) : null;
	return {
		points: selected.map(row => ({
			id: Number(row.id),
			at: options.profileReaction ? row.search_at : (row.search_at ?? row.createdAt ?? row.created_at),
			match: matchRow(row, options, related, getReplyAuthor, getAuthor, fuzzyMatch),
		})),
		more: rows.length > selected.length,
	};
}

function orderedSearchSql(options, dialect, profileVisibility = null, { legacyProfileOrder = false, postColumns = null } = {}) {
	const pg = dialect === 'postgres';
	const { after, beforeId, sinceId, viewerId, liked, bookmarked, oldest, filters, profileReaction } = options;
	const values = [];
	const bind = v => { values.push(v); return pg ? '$' + values.length : '?'; };
	const profileTable = profileReaction ? reactionTable(profileReaction) : null;
	const clauses = profileTable ? ['r.user_id = ' + bind(profileReaction.ownerId)] : ['p.group_id IS NULL'];
	const source = profileTable ? `${profileTable} r JOIN posts p ON p.id = r.post_id` : 'posts p';
	const relationTime = profileTable ? 'r.created_at' : 'p.created_at';
	const rowId = profileTable ? 'r.post_id' : 'p.id';
	const t = pg ? relationTime : `julianday(${relationTime})`;
	let datedBoundaries = null;
	if (after) {
		if (profileTable && !legacyProfileOrder) {
			// 日時不明の反応は末尾、同時刻と日時不明同士は投稿IDの昇順。
			if (after.at == null) clauses.push(`(${t} IS NULL AND ${rowId} > ${bind(after.id)})`);
			else {
				const bindTime = () => pg ? bind(after.at) : `julianday(${bind(after.at)})`;
				if (pg && !options.query && !filters) {
					// 異なる索引範囲の OR は深いカーソルほど先頭からの走査になる。
					const cutoff = bindTime();
					const id = bind(after.id);
					datedBoundaries = [`${t} = ${cutoff} AND ${rowId} > ${id}`, `${t} < ${cutoff}`, `${t} IS NULL`];
				} else {
					clauses.push(`(${t} < ${bindTime()} OR (${t} = ${bindTime()} AND ${rowId} > ${bind(after.id)}) OR ${t} IS NULL)`);
				}
			}
		} else if (profileTable && after.at == null) {
			clauses.push(`(${t} IS NULL AND ${rowId} < ${bind(after.id)})`);
		} else {
			const key = bind(after.at);
			const remainder = `(${t}, ${rowId}) ${oldest ? '>' : '<'} (${pg ? key : 'julianday(' + key + ')'}, ${bind(after.id)})`;
			clauses.push(profileTable ? `(${remainder} OR ${t} IS NULL)` : remainder);
		}
	}
	if (beforeId) clauses.push('p.id < ' + bind(beforeId));
	if (sinceId) clauses.push('p.id > ' + bind(sinceId));
	for (const table of [...(liked ? ['likes'] : []), ...(bookmarked ? ['stars'] : [])]) {
		clauses.push(`EXISTS (SELECT 1 FROM ${table} r WHERE r.user_id = ${bind(viewerId)} AND r.post_id = p.id)`);
	}
	// Postgres has indexed display text. D1 may derive display text only when reading the post.
	if (pg && ((filters && filters.advanced !== false) || (options.phase === 'direct' && options.query))) {
		const directFilters = filters || { tokens: [{ type: 'text', value: options.query }] };
		// 直接の語だけを述語にする段は、小文字化済みの列だけで判定する
		// position 形にする。演算子付きの検索は filters 側の従来形のまま。
		const predicates = buildPostSearchSql(directFilters, {
			values, alias: 'p', ...(filters ? {} : { textForm: 'position' }),
		}).clauses;
		if (predicates.length) {
			const combined = predicates.map(x => '(' + x + ')').join(' AND ');
			clauses.push(directFilters.tokens.some(t => t.type === 'text' || t.type === 'content')
				? "(NULLIF(p.view_content, '') IS NULL OR (" + combined + '))' : combined);
		}
	}
	if (profileTable && profileVisibility) {
		const viewerClause = profileVisibility(values);
		if (viewerClause) clauses.push(viewerClause);
	}
	const dir = oldest ? 'ASC' : 'DESC';
	const order = profileTable && !legacyProfileOrder ? profileReactionOrderSql(t, rowId, after?.at === null) : `${t} ${dir}, ${rowId} ${dir}`;
	const matchColumns = (options.query || filters ? ', p.user_id, p.content, p.tags' + (pg ? ', p.view_content' : '') : '')
		+ (filters ? ', p.attachments, p.reply_to, p.repost_to' : '')
		+ (filters?.tokens.some(token => token.type === 'lang') ? ', p.language' : '');
	const select = (postColumns || 'p.id, p.created_at' + matchColumns) + (pg ? `, ${relationTime}::text AS search_at`
		: profileTable ? ', CASE WHEN julianday(r.created_at) IS NOT NULL THEN r.created_at END AS search_at' : '')
		+ (filters?.tokens.some(token => token.type === 'to')
			? ', (SELECT parent.user_id FROM posts parent WHERE parent.id = p.reply_to) AS reply_author_id' : '');
	const limit = Math.min(MAX_WINDOW, Math.max(1, Math.trunc(options.limit) || 1));
	const bound = bind(limit + 1);
	const where = clauses.join(' AND ');
	if (datedBoundaries) {
		// 同時刻・過去の日時・日時不明は重複しない。各範囲から番兵分だけ取得する。
		const branches = datedBoundaries.map(boundary => `(SELECT ${select}, ${t} AS profile_order_at FROM ${source}
			WHERE ${where} AND (${boundary}) ORDER BY ${order} LIMIT ${bound})`);
		return { sql: `SELECT * FROM (${branches.join(' UNION ALL ')}) AS reaction_window
			ORDER BY profile_order_at DESC NULLS LAST, id ASC LIMIT ${bound}`, values };
	}
	return { sql: `SELECT ${select} FROM ${source} WHERE ${where}
		ORDER BY ${order} LIMIT ${bound}`, values };
}

function profileReactionOrderSql(time, id, undatedOnly = false) {
	return undatedOnly ? `${id} ASC` : `${time} DESC NULLS LAST, ${id} ASC`;
}

function reactionTable({ ownerId, section }) {
	if (!Number.isSafeInteger(ownerId) || !isUserId(ownerId) || !['likes', 'stars'].includes(section)) {
		throw new TypeError('Invalid profile reaction search scope');
	}
	return section;
}

module.exports = { MAX_WINDOW, PROFILE_REACTION_ORDER_VERSION, classifySearchWindow, orderedSearchSql, reactionTable };
