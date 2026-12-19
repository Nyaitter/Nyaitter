'use strict';

const { matchesPostSearch, buildPostSearchSql } = require('./postSearchQuery');
const { extractViewContent } = require('./viewContent');
const { isFuzzyMatch } = require('./fuzzySearch');

const MAX_WINDOW = 100;

function matchRow(post, { query, filters, phase }, related) {
	if (filters) return matchesPostSearch(post, filters);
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
function classifySearchWindow(rows, options, related = []) {
	const selected = rows.slice(0, options.limit);
	return {
		points: selected.map(row => ({
			id: Number(row.id), at: row.search_at ?? row.createdAt ?? row.created_at,
			match: matchRow(row, options, related),
		})),
		more: rows.length > selected.length,
	};
}

function orderedSearchSql(options, dialect) {
	const pg = dialect === 'postgres';
	const { after, beforeId, sinceId, viewerId, liked, bookmarked, oldest, filters } = options;
	const values = [];
	const bind = v => { values.push(v); return pg ? '$' + values.length : '?'; };
	const clauses = ['p.group_id IS NULL'];
	const t = pg ? 'p.created_at' : 'julianday(p.created_at)';
	if (after) {
		const key = bind(after.at);
		clauses.push(`(${t}, p.id) ${oldest ? '>' : '<'} (${pg ? key : 'julianday(' + key + ')'}, ${bind(after.id)})`);
	}
	if (beforeId) clauses.push('p.id < ' + bind(beforeId));
	if (sinceId) clauses.push('p.id > ' + bind(sinceId));
	for (const table of [...(liked ? ['likes'] : []), ...(bookmarked ? ['stars'] : [])]) {
		clauses.push(`EXISTS (SELECT 1 FROM ${table} r WHERE r.user_id = ${bind(viewerId)} AND r.post_id = p.id)`);
	}
	// Postgres has indexed display text. D1 may derive display text only when reading the post.
	if (pg && (filters || options.phase === 'direct')) {
		const directFilters = filters || { tokens: [{ type: 'text', value: options.query }] };
		const predicates = buildPostSearchSql(directFilters, { values, alias: 'p' }).clauses;
		if (predicates.length) {
			const combined = predicates.map(x => '(' + x + ')').join(' AND ');
			clauses.push(directFilters.tokens.some(t => t.type === 'text')
				? "(NULLIF(p.view_content, '') IS NULL OR (" + combined + '))' : combined);
		}
	}
	const dir = oldest ? 'ASC' : 'DESC';
	const select = 'p.id, p.created_at' + (pg ? ', p.created_at::text AS search_at' : '')
		+ (options.query ? ', p.content, p.tags' + (pg ? ', p.view_content' : '') : '')
		+ (filters ? ', p.user_id, p.attachments, p.reply_to, p.repost_to' : '');
	const limit = Math.min(MAX_WINDOW, Math.max(1, Math.trunc(options.limit) || 1));
	return { sql: `SELECT ${select} FROM posts p WHERE ${clauses.join(' AND ')}
		ORDER BY ${t} ${dir}, p.id ${dir} LIMIT ${bind(limit + 1)}`, values };
}

module.exports = { MAX_WINDOW, classifySearchWindow, orderedSearchSql };
