'use strict';

const { matchesPostSearch, buildPostSearchSql } = require('./postSearchQuery');
const { extractViewContent } = require('./viewContent');
const { isFuzzyMatch } = require('./fuzzySearch');

const MAX_WINDOW = 100;

function matchRow(post, { query, filters, phase }, related, getReplyAuthor) {
	if (filters) return matchesPostSearch(post, filters, getReplyAuthor);
	if (!query) return true;
	const view = post.viewContent || post.view_content || extractViewContent(post.content || '');
	let tags = post.tags;
	if (typeof tags === 'string') { try { tags = JSON.parse(tags); } catch { tags = []; } }
	const fields = [view, ...(Array.isArray(tags) ? tags : [])].map(v => String(v).toLowerCase());
	const direct = fields.some(v => v.includes(query));
	if (direct || phase === 'direct') return direct && phase !== 'related';
	return fields.some(v => related.some(word => v.includes(word)) || isFuzzyMatch(v, query, 0.8));
}

// Return one key per candidate, including nonmatches, so a sparse window can always advance.
function classifySearchWindow(rows, options, related = [], getReplyAuthor) {
	const selected = rows.slice(0, options.limit);
	return {
		points: selected.map(row => ({
			id: Number(row.id),
			at: options.profileReaction ? row.search_at : (row.search_at ?? row.createdAt ?? row.created_at),
			match: matchRow(row, options, related, getReplyAuthor),
		})),
		more: rows.length > selected.length,
	};
}

function orderedSearchSql(options, dialect, profileVisibility = null) {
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
	if (after) {
		if (profileTable && after.at == null) {
			// Match each backend's existing DESC ordering of legacy undated reactions.
			const remainingNulls = `(${t} IS NULL AND ${rowId} < ${bind(after.id)})`;
			clauses.push(pg ? `(${remainingNulls} OR ${t} IS NOT NULL)` : remainingNulls);
		} else {
			const key = bind(after.at);
			const remainder = `(${t}, ${rowId}) ${oldest ? '>' : '<'} (${pg ? key : 'julianday(' + key + ')'}, ${bind(after.id)})`;
			clauses.push(profileTable && !pg ? `(${remainder} OR ${t} IS NULL)` : remainder);
		}
	}
	if (beforeId) clauses.push('p.id < ' + bind(beforeId));
	if (sinceId) clauses.push('p.id > ' + bind(sinceId));
	for (const table of [...(liked ? ['likes'] : []), ...(bookmarked ? ['stars'] : [])]) {
		clauses.push(`EXISTS (SELECT 1 FROM ${table} r WHERE r.user_id = ${bind(viewerId)} AND r.post_id = p.id)`);
	}
	// Postgres has indexed display text. D1 may derive display text only when reading the post.
	if (pg && (filters || options.phase === 'direct')) {
		const directFilters = filters || { tokens: [{ type: 'text', value: options.query }] };
		// 直接の語だけを述語にする段は、小文字化済みの列だけで判定する
		// position 形にする。演算子付きの検索は filters 側の従来形のまま。
		const predicates = buildPostSearchSql(directFilters, {
			values, alias: 'p', ...(filters ? {} : { textForm: 'position' }),
		}).clauses;
		if (predicates.length) {
			const combined = predicates.map(x => '(' + x + ')').join(' AND ');
			clauses.push(directFilters.tokens.some(t => t.type === 'text')
				? "(NULLIF(p.view_content, '') IS NULL OR (" + combined + '))' : combined);
		}
	}
	if (profileTable && profileVisibility) {
		const viewerClause = profileVisibility(values);
		if (viewerClause) clauses.push(viewerClause);
	}
	const dir = oldest ? 'ASC' : 'DESC';
	const select = 'p.id, p.created_at' + (pg ? `, ${relationTime}::text AS search_at`
		: profileTable ? ', CASE WHEN julianday(r.created_at) IS NOT NULL THEN r.created_at END AS search_at' : '')
		+ (options.query || filters ? ', p.content, p.tags' + (pg ? ', p.view_content' : '') : '')
		+ (filters ? ', p.user_id, p.attachments, p.reply_to, p.repost_to' : '')
		+ (filters?.tokens.some(token => token.type === 'lang') ? ', p.language' : '')
		+ (filters?.tokens.some(token => token.type === 'to')
			? ', (SELECT parent.user_id FROM posts parent WHERE parent.id = p.reply_to) AS reply_author_id' : '');
	const limit = Math.min(MAX_WINDOW, Math.max(1, Math.trunc(options.limit) || 1));
	return { sql: `SELECT ${select} FROM ${source} WHERE ${clauses.join(' AND ')}
		ORDER BY ${t} ${dir}, ${rowId} ${dir} LIMIT ${bind(limit + 1)}`, values };
}

function reactionTable({ ownerId, section }) {
	if (!Number.isSafeInteger(ownerId) || ownerId < 0 || !['likes', 'stars'].includes(section)) {
		throw new TypeError('Invalid profile reaction search scope');
	}
	return section;
}

module.exports = { MAX_WINDOW, classifySearchWindow, orderedSearchSql, reactionTable };
