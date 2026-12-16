'use strict';

const { extractViewContent } = require('./viewContent');

function invalid(message) {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
}

function parseDate(value, operator) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) invalid(`${operator}: は YYYY-MM-DD で指定してください`);
    const time = Date.parse(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) invalid(`${operator}: の日付が正しくありません`);
    return time;
}

const MAX_SEARCH_QUERY_LENGTH = 1000;
const MAX_SEARCH_TOKENS = 100;

function parsePostSearchQuery(query) {
    const input = String(query || '').trim();
    if (input.length > MAX_SEARCH_QUERY_LENGTH) invalid('検索クエリが長すぎます');
    const tokens = [];
    const pattern = /(-?\w+:)?"((?:\\.|[^"\\])*)"|(\S+)/g;
    let match;
    while ((match = pattern.exec(input))) {
        if (tokens.length >= MAX_SEARCH_TOKENS) invalid('検索クエリの語数が多すぎます');
        const raw = match[3] ?? `${match[1] || ''}${match[2].replace(/\\(["\\])/g, '$1')}`;
        const operator = (match[2] != null && !match[1]) ? null : /^(-?)(from|at|since|until|has|is):([\s\S]*)$/i.exec(raw);
        if (!operator) {
            if (match[2] == null && raw === 'OR') {
                tokens.push({ type: 'or' });
                continue;
            }
            tokens.push({ type: 'text', value: raw, quoted: match[2] != null });
            continue;
        }
        const [, negative, key, value] = operator;
        if (!value) invalid(`${key}: の値を指定してください`);
        const type = key.toLowerCase();
        if (negative && ['at', 'since', 'until'].includes(type)) invalid(`-${type}: は利用できません`);
        if (['at', 'since', 'until'].includes(type)) parseDate(value, type);
        if (type === 'has' && !['media', 'links', 'link'].includes(value.toLowerCase())) invalid('has: は media または links を指定してください');
        if (type === 'is' && !['reply', 'repost', 'quote'].includes(value.toLowerCase())) invalid('is: は reply、repost、quote を指定してください');
        tokens.push({ type, value, negative: Boolean(negative) });
    }
    // OR は最も弱い結合で、両側のまとまり同士をつなぐ。端や連続で現れた OR は落とす。
    const groups = [[]];
    for (const token of tokens) {
        if (token.type === 'or') { groups.push([]); continue; }
        groups[groups.length - 1].push(token);
    }
    const effectiveGroups = groups.filter((group) => group.length > 0);
    const effectiveTokens = effectiveGroups.flat();
    const normalizedTokens = [];
    effectiveGroups.forEach((group, index) => {
        if (index > 0) normalizedTokens.push({ type: 'or' });
        normalizedTokens.push(...group);
    });
    // 1語だけの検索は既存のあいまい検索を維持する。それ以外はトークン単位の AND／OR で判定する。
    const advanced = effectiveGroups.length > 1
        || effectiveTokens.length > 1
        || effectiveTokens.some((token) => token.type !== 'text' || token.quoted)
        || (effectiveTokens.length > 0 && tokens.some((token) => token.type === 'or'));
    if ((input.match(/(?<!\\)"/g) || []).length % 2) invalid('引用符を閉じてください');
    return { advanced, tokens: normalizedTokens };
}

async function resolvePostSearchQuery(db, query) {
    const parsed = parsePostSearchQuery(query);
    if (!parsed.advanced) return null;
    const resolvedFrom = new Map();
    for (const token of parsed.tokens) {
        if (token.type !== 'from') continue;
        const identifier = token.value.replace(/^@/, '');
        if (!resolvedFrom.has(identifier)) {
            const numeric = identifier.replace(/^#/, '');
            let user = null;
            if (/^\d+$/.test(numeric) && Number.isSafeInteger(Number(numeric))) {
                user = await db.getUserById(Number(numeric));
            } else {
                user = await db.getUserByScid(identifier);
            }
            resolvedFrom.set(identifier, user ? Number(user.id) : -1);
        }
        token.userId = resolvedFrom.get(identifier);
    }
    return parsed;
}

function matchesPostSearch(post, search) {
    const content = String(post.content || '').toLowerCase();
    // 表示本文が無い行は表示側と同じく本体から導く。単純検索と同じ扱い。
    const view = String(post.viewContent || post.view_content || extractViewContent(post.content || '')).toLowerCase();
    let tags = post.tags;
    if (typeof tags === 'string') { try { tags = JSON.parse(tags); } catch { tags = []; } }
    tags = Array.isArray(tags) ? tags.map(tag => String(tag).toLowerCase()) : [];
    const time = new Date(post.createdAt ?? post.created_at).getTime();
    const matchesToken = (token) => {
        let result = true;
        const value = token.value.toLowerCase();
        switch (token.type) {
            case 'text': return [view, ...tags].some(text => text.includes(value));
            case 'from': result = Number(post.userId ?? post.user_id) === token.userId; break;
            case 'at': result = time >= parseDate(value, 'at') && time < parseDate(value, 'at') + 86400000; break;
            case 'since': result = time >= parseDate(value, 'since'); break;
            case 'until': result = time < parseDate(value, 'until'); break;
            case 'has': {
                let attachments = post.attachments;
                if (typeof attachments === 'string') { try { attachments = JSON.parse(attachments); } catch { attachments = []; } }
                result = value === 'media' ? Array.isArray(attachments) && attachments.length > 0 : /https?:\/\//i.test(content);
                break;
            }
            case 'is': {
                const reply = post.replyTo ?? post.reply_to;
                const repost = post.repostTo ?? post.repost_to;
                result = value === 'reply' ? reply != null : value === 'quote' ? repost != null && content.trim() !== '' : repost != null && content.trim() === '';
                break;
            }
        }
        return token.negative ? !result : result;
    };
    const groups = [[]];
    for (const token of search.tokens) {
        if (token.type === 'or') { groups.push([]); continue; }
        groups[groups.length - 1].push(token);
    }
    const effectiveGroups = groups.filter((group) => group.length > 0);
    return effectiveGroups.length === 0 || effectiveGroups.some((group) => group.every(matchesToken));
}

function buildPostSearchSql(search, { dialect = 'postgres', values = [], alias = '', textForm = 'pattern' } = {}) {
    const bind = value => { values.push(value); return dialect === 'postgres' ? `$${values.length}` : '?'; };
    const groups = [[]];
    const text = column => `LOWER(COALESCE(CAST(${column} AS TEXT), ''))`;
    const date = dialect === 'postgres' ? 'created_at' : 'julianday(created_at)';
    const dateValue = time => dialect === 'postgres' ? bind(new Date(time).toISOString()) : `julianday(${bind(new Date(time).toISOString())})`;
    for (const token of search.tokens) {
        if (token.type === 'or') { groups.push([]); continue; }
        const value = token.value.toLowerCase();
        let clause;
        switch (token.type) {
            case 'text': {
                const needle = `%${value.replace(/[\\%_]/g, '\\$&')}%`;
                // Postgres では trigram 索引が効く形にする。本文は ILIKE、タグは
                // 要素を区切り文字で連結した検索用テキストへの ILIKE で、要素単位の
                // 部分一致と等価になる。区切り文字を含む語と空の語だけは従来形で判定する。
                if (dialect === 'postgres' && value !== '' && !value.includes('\u0001')) {
                    if (textForm === 'position') {
                        // 順序走査用。索引に含めた小文字化済みの列だけで判定する。
                        const bound = bind(value);
                        clause = `(COALESCE(position(${bound} in view_content_lower), 0) > 0 OR position(${bound} in tags_search_text_lower) > 0)`;
                    } else {
                        const bound = bind(needle);
                        clause = `((view_content IS NOT NULL AND view_content ILIKE ${bound}) OR tags_search_text ILIKE ${bound})`;
                    }
                    break;
                }
                const fields = ['view_content'].map(column => `${text(column)} LIKE ${bind(needle)} ESCAPE '\\'`);
                const tagSource = dialect === 'postgres'
                    ? "jsonb_array_elements_text(CASE WHEN jsonb_typeof(tags::jsonb) = 'array' THEN tags::jsonb ELSE '[]'::jsonb END)"
                    : "json_each(CASE WHEN json_type(tags) = 'array' THEN tags ELSE '[]' END)";
                fields.push(`EXISTS (SELECT 1 FROM ${tagSource} AS search_tag WHERE LOWER(search_tag.value) LIKE ${bind(needle)} ESCAPE '\\')`);
                clause = `(${fields.join(' OR ')})`;
                break;
            }
            case 'from': clause = `user_id = ${bind(token.userId)}`; break;
            case 'at': clause = `(${date} >= ${dateValue(parseDate(value, 'at'))} AND ${date} < ${dateValue(parseDate(value, 'at') + 86400000)})`; break;
            case 'since': clause = `${date} >= ${dateValue(parseDate(value, 'since'))}`; break;
            case 'until': clause = `${date} < ${dateValue(parseDate(value, 'until'))}`; break;
            case 'has': clause = dialect === 'postgres' && textForm === 'position'
                // 順序走査用。判定済みの列だけで判定し、投稿本体を読まない。
                ? (value === 'media' ? '(search_flags & 1) <> 0' : '(search_flags & 2) <> 0')
                : value === 'media'
                ? (dialect === 'postgres' ? "CASE WHEN jsonb_typeof(attachments::jsonb) = 'array' THEN jsonb_array_length(attachments::jsonb) > 0 ELSE FALSE END" : "COALESCE(json_array_length(attachments), 0) > 0")
                : dialect === 'postgres'
                    ? "(content ILIKE '%http%' AND (content ILIKE '%https://%' OR content ILIKE '%http://%'))"
                    : `(${text('content')} LIKE '%https://%' OR ${text('content')} LIKE '%http://%')`; break;
            case 'is': clause = value === 'reply' ? 'reply_to IS NOT NULL'
                : dialect === 'postgres' && textForm === 'position'
                ? (value === 'quote'
                    ? '(repost_to IS NOT NULL AND (search_flags & 4) <> 0)'
                    : '(repost_to IS NOT NULL AND (search_flags & 4) = 0)')
                : value === 'quote'
                ? "(repost_to IS NOT NULL AND TRIM(COALESCE(content, '')) <> '')"
                : "(repost_to IS NOT NULL AND TRIM(COALESCE(content, '')) = '')"; break;
        }
        if (clause) groups[groups.length - 1].push(token.negative ? `NOT (${clause})` : clause);
    }
    const effectiveGroups = groups.filter((group) => group.length > 0);
    const clauses = effectiveGroups.length > 1
        ? [`(${effectiveGroups.map((group) => `(${group.join(' AND ')})`).join(' OR ')})`]
        : (effectiveGroups[0] || []);
    return { clauses: alias ? clauses.map(clause => clause.replace(/\b(created_at|user_id|content|view_content_lower|view_content|tags_search_text_lower|tags_search_text|tags|attachments|reply_to|repost_to|search_flags)\b/g, column => `${alias}.${column}`)) : clauses, values };
}

module.exports = { parsePostSearchQuery, resolvePostSearchQuery, matchesPostSearch, buildPostSearchSql };
