'use strict';
const { parseUserId } = require('./userIds');

const { extractViewContent } = require('./viewContent');

function invalid(message) {
    const error = new Error(message);
    error.statusCode = 400;
    throw error;
}

function parseDate(value, operator) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) invalid(`${operator}: は YYYY-MM-DD で指定してください`);
    const time = Date.parse(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) invalid(`${operator}: の日付が正しくありません`);
    return time;
}

const MAX_SEARCH_QUERY_LENGTH = 1000;
const MAX_SEARCH_TOKENS = 100;

function parsePostSearchQuery(query) {
    const input = String(query || '').trim();
    if (input.includes('\0')) invalid('検索クエリに使えない文字が含まれています');
    if (input.length > MAX_SEARCH_QUERY_LENGTH) invalid('検索クエリが長すぎます');
    const tokens = [];
    const pattern = /(-?\w+:|-)?"((?:\\.|[^"\\])*)"|(\S+)/g;
    let match;
    while ((match = pattern.exec(input))) {
        if (tokens.length >= MAX_SEARCH_TOKENS) invalid('検索クエリの語数が多すぎます');
        const raw = match[3] ?? `${match[1] || ''}${match[2].replace(/\\(["\\])/g, '$1')}`;
        const operator = (match[2] != null && (!match[1] || match[1] === '-')) ? null : /^(-?)(from|to|content|me|at|since|until|has|is|lang):([\s\S]*)$/i.exec(raw);
        if (!operator) {
            if (match[2] == null && raw === 'OR') {
                tokens.push({ type: 'or' });
                continue;
            }
            const negative = match[1] === '-' || (match[2] == null && /^-[^-\s].*$/.test(raw));
            tokens.push({ type: 'text', value: negative ? raw.slice(1) : raw, quoted: match[2] != null, ...(negative ? { negative } : {}) });
            continue;
        }
        const [, negative, key, value] = operator;
        if (!value) invalid(`${key}: の値を指定してください`);
        const type = key.toLowerCase();
        if (negative && ['at', 'since', 'until'].includes(type)) invalid(`-${type}: は利用できません`);
        if (['at', 'since', 'until'].includes(type)) parseDate(value, type);
        if (type === 'has' && !['media', 'image', 'video', 'links', 'link'].includes(value.toLowerCase())) invalid('has: は media、image、video、link を指定してください');
        if (type === 'is' && !['reply', 'repost', 'quote'].includes(value.toLowerCase())) invalid('is: は reply、repost、quote を指定してください');
        if (type === 'lang' && !/^[a-z]{2,3}(?:-[a-z0-9]{2,8})*$/i.test(value)) invalid('lang: の言語コードが正しくありません');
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
        || effectiveTokens.some((token) => token.type !== 'text' || token.quoted || token.negative)
        || (effectiveTokens.length > 0 && tokens.some((token) => token.type === 'or'));
    if (input.replace(/\\[\s\S]/g, '').split('"').length % 2 === 0) invalid('引用符を閉じてください');
    return { advanced, tokens: normalizedTokens };
}

async function resolvePostSearchQuery(db, query) {
    const parsed = parsePostSearchQuery(query);
    if (db?.resolvePostSearchAuthors && parsed.tokens.some(t => ['text', 'me', 'from'].includes(t.type))) {
        await db.resolvePostSearchAuthors(parsed.tokens);
    }
    if (!parsed.advanced && !parsed.tokens[0]?.authorIds?.length) return null;
    const resolvedUsers = new Map();
    for (const token of parsed.tokens) {
        if (!['from', 'to'].includes(token.type)) continue;
        const identifier = token.value.replace(/^@/, '');
        if (!resolvedUsers.has(identifier)) {
            const numeric = identifier.replace(/^#/, '');
            let user = null;
            if (/^-?\d+$/.test(numeric)) {
                const id = parseUserId(numeric);
                if (id !== null) user = await db.getUserById(id);
            } else {
                user = await db.getUserByScid(identifier) || await db.getUserByHandleId?.(identifier);
            }
            resolvedUsers.set(identifier, user ? Number(user.id) : 0);
        }
        token.userId = resolvedUsers.get(identifier);
    }
    return parsed;
}

function matchesSearchAuthor(author, value, type = 'text') {
    if (!author || author.shadow || author.freeze) return false;
    const fields = [];
    if (type !== 'me') fields.push(author.name, author.handle_id ?? author.handleId);
    if (type !== 'from') fields.push(author.bio ?? author.me);
    const word = (type === 'from' ? value.replace(/^@/, '') : value).toLowerCase();
    return !!word && fields.some(field => field && String(field).toLowerCase().includes(word));
}

function matchesPostSearch(post, search, getReplyAuthor = () => post.reply_author_id, author) {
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
        const userId = Number(post.userId ?? post.user_id);
        const profile = () => token.authorIds?.includes(userId) || matchesSearchAuthor(author, value, token.type);
        switch (token.type) {
            case 'text': result = view.includes(value) || tags.some(tag => tag.includes(value)) || profile(); break;
            case 'content': result = view.includes(value); break;
            case 'me': result = profile(); break;
            case 'authorTier': result = token.ids.includes(userId); break;
            case 'from': result = userId === token.userId || profile(); break;
            case 'to': {
                const author = getReplyAuthor(post.replyTo ?? post.reply_to);
                result = author != null && Number(author) === token.userId;
                break;
            }
            case 'lang': result = String(post.language || '').toLowerCase() === value; break;
            case 'at': result = time >= parseDate(value, 'at') && time < parseDate(value, 'at') + 86400000; break;
            case 'since': result = time >= parseDate(value, 'since'); break;
            case 'until': result = time < parseDate(value, 'until'); break;
            case 'has': {
                let attachments = post.attachments;
                if (typeof attachments === 'string') { try { attachments = JSON.parse(attachments); } catch { attachments = []; } }
                if (value === 'link' || value === 'links') result = /https?:\/\//i.test(content);
                else result = Array.isArray(attachments) && (value === 'media'
                    ? attachments.length > 0
                    : attachments.some(attachment => String(attachment?.type || '').toLowerCase() === value));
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
    const pg = dialect === 'postgres';
    const bind = value => { values.push(value); return pg ? `$${values.length}` : '?'; };
    const groups = [[]];
    const text = column => `LOWER(COALESCE(CAST(${column} AS TEXT), ''))`;
    const attachmentArray = pg
        ? "CASE WHEN jsonb_typeof(attachments::jsonb) = 'array' THEN attachments::jsonb ELSE '[]'::jsonb END"
        : "CASE WHEN json_valid(attachments) THEN CASE WHEN json_type(attachments) = 'array' THEN attachments ELSE '[]' END ELSE '[]' END";
    const date = dialect === 'postgres' ? 'created_at' : 'julianday(created_at)';
    const dateValue = time => dialect === 'postgres' ? bind(new Date(time).toISOString()) : `julianday(${bind(new Date(time).toISOString())})`;
    for (const token of search.tokens) {
        if (token.type === 'or') { groups.push([]); continue; }
        const value = token.value.toLowerCase();
        let clause;
        switch (token.type) {
            case 'me': clause = 'FALSE'; break;
            case 'authorTier': clause = pg ? `user_id = ANY(${bind(token.ids)}::bigint[])`
                : `user_id IN (${token.ids.map(bind).join(',')})`; break;
            case 'content':
            case 'text': {
                const needle = `%${value.replace(/[\\%_]/g, '\\$&')}%`;
                if (token.type === 'content') {
                    clause = pg ? textForm === 'position'
                        ? `COALESCE(position(${bind(value)} in view_content_lower), 0) > 0`
                        : `(view_content IS NOT NULL AND view_content ILIKE ${bind(needle)})`
                        : `${text('view_content')} LIKE ${bind(needle)} ESCAPE '\\'`;
                    break;
                }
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
            case 'to':
                clause = `EXISTS (SELECT 1 FROM posts AS recipient WHERE recipient.id = ${alias || 'posts'}.reply_to AND recipient.user_id = ${bind(token.userId)})`;
                break;
            case 'lang': clause = `${text('language')} = ${bind(value)}`; break;
            case 'at': clause = `(${date} >= ${dateValue(parseDate(value, 'at'))} AND ${date} < ${dateValue(parseDate(value, 'at') + 86400000)})`; break;
            case 'since': clause = `${date} >= ${dateValue(parseDate(value, 'since'))}`; break;
            case 'until': clause = `${date} < ${dateValue(parseDate(value, 'until'))}`; break;
            case 'has':
                if (value === 'image' || value === 'video') {
                    const source = pg ? 'jsonb_array_elements' : 'json_each';
                    const type = pg ? "media.value->>'type'" : "CASE WHEN media.type = 'object' THEN json_extract(media.value, '$.type') END";
                    clause = `EXISTS (SELECT 1 FROM ${source}(${attachmentArray}) AS media WHERE LOWER(${type}) = ${bind(value)})`;
                    break;
                }
                clause = dialect === 'postgres' && textForm === 'position'
                // 順序走査用。判定済みの列だけで判定し、投稿本体を読まない。
                ? (value === 'media' ? '(search_flags & 1) <> 0' : '(search_flags & 2) <> 0')
                : value === 'media'
                ? (pg ? "CASE WHEN jsonb_typeof(attachments::jsonb) = 'array' THEN jsonb_array_length(attachments::jsonb) > 0 ELSE FALSE END"
                    : `json_array_length(${attachmentArray}) > 0`)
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
        if (pg && token.authorIds?.length) {
            const author = `user_id = ANY(${bind(token.authorIds)}::bigint[])`;
            clause = token.type === 'me' ? author : `(${clause} OR ${author})`;
        }
        if (clause) groups[groups.length - 1].push(token.negative ? `NOT (${clause})` : clause);
    }
    const effectiveGroups = groups.filter((group) => group.length > 0);
    const clauses = effectiveGroups.length > 1
        ? [`(${effectiveGroups.map((group) => `(${group.join(' AND ')})`).join(' OR ')})`]
        : (effectiveGroups[0] || []);
    return { clauses: alias ? clauses.map(clause => clause.replace(/(?<!\.)\b(language|created_at|user_id|content|view_content_lower|view_content|tags_search_text_lower|tags_search_text|tags|attachments|reply_to|repost_to|search_flags)\b/g, column => `${alias}.${column}`)) : clauses, values };
}

module.exports = { matchesSearchAuthor, parsePostSearchQuery, resolvePostSearchQuery, matchesPostSearch, buildPostSearchSql };
