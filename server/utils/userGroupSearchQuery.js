'use strict';
const { SYSTEM_USERS, isSystemUserId, isUserId, parseUserId } = require('./userIds');

const { formatNyaitterId, getUserNyaitterId } = require('./nyaitterAddress');

const MAX_SEARCH_QUERY_LENGTH = 1000;
const MAX_SEARCH_TOKENS = 100;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const USER_OPERATORS = new Set(['id', 'handle', 'name', 'bio', 'is', 'has', 'at', 'since', 'until', 'sort']);
const GROUP_OPERATORS = new Set(['id', 'name', 'description', 'owner', 'is', 'has', 'min_members', 'at', 'since', 'until', 'sort']);
const USER_IS_VALUES = new Set(['verified', 'locked', 'imposter', 'admin']);
const USER_HAS_VALUES = new Set(['bio', 'icon', 'header']);
const USER_SORT_VALUES = new Set(['newest', 'oldest']);
const GROUP_IS_VALUES = new Set(['open', 'open_invite', 'invite', 'private', 'public']);
const GROUP_HAS_VALUES = new Set(['description', 'icon', 'header']);
const GROUP_SORT_VALUES = new Set(['newest', 'oldest', 'name', 'members']);

function invalid(message) {
    const error = new Error(message);
    error.statusCode = 400;
    return error;
}

function parseDate(value, operator) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000-')) {
        throw invalid(`${operator}: は YYYY-MM-DD で指定してください`);
    }
    const time = Date.parse(`${value}T00:00:00.000Z`);
    if (!Number.isFinite(time) || new Date(time).toISOString().slice(0, 10) !== value) {
        throw invalid(`${operator}: の日付が正しくありません`);
    }
    return time;
}

function parseEntitySearchQuery(query, kind) {
    const input = String(query || '').trim();
    if (input.includes('\0')) throw invalid('検索クエリに使えない文字が含まれています');
    if (input.length > MAX_SEARCH_QUERY_LENGTH) throw invalid('検索クエリが長すぎます');
    const isUser = kind === 'user';
    const operators = isUser ? USER_OPERATORS : GROUP_OPERATORS;
    const tokens = [];
    let sort = null;
    let visited = 0;
    const pattern = /(-?\w+:|-)?\"((?:\\.|[^"\\])*)\"|(\S+)/g;
    let match;
    while ((match = pattern.exec(input))) {
        visited += 1;
        if (visited > MAX_SEARCH_TOKENS) throw invalid('検索クエリの語数が多すぎます');
        const raw = match[3] ?? `${match[1] || ''}${match[2].replace(/\\(["\\])/g, '$1')}`;
        const candidate = (match[2] != null && (!match[1] || match[1] === '-'))
            ? null
            : /^(-?)(\w+):([\s\S]*)$/i.exec(raw);
        const operator = candidate && operators.has(candidate[2].toLowerCase()) ? candidate : null;
        if (!operator) {
            if (match[2] == null && raw === 'OR') {
                tokens.push({ type: 'or' });
                continue;
            }
            const negative = match[1] === '-' || (match[2] == null && /^-[^-\s].*$/.test(raw));
            tokens.push({
                type: 'text',
                value: negative ? raw.slice(1) : raw,
                quoted: match[2] != null,
                ...(negative ? { negative: true } : {}),
            });
            continue;
        }
        const [, negative, rawKey, value] = operator;
        const key = rawKey.toLowerCase();
        if (!value) throw invalid(`${rawKey}: の値を指定してください`);
        if (negative && ['at', 'since', 'until', 'sort'].includes(key)) throw invalid(`-${key}: は利用できません`);
        if (key === 'sort') {
            const lower = value.toLowerCase();
            if (isUser) {
                if (!USER_SORT_VALUES.has(lower)) throw invalid('sort: は newest、oldest を指定してください');
            } else if (!GROUP_SORT_VALUES.has(lower)) {
                throw invalid('sort: は newest、oldest、name、members を指定してください');
            }
            sort = lower;
            continue;
        }
        const token = { type: key, value, negative: Boolean(negative) };
        if (key === 'at' || key === 'since' || key === 'until') {
            parseDate(value, key);
        } else if (key === 'id') {
            if (isUser) {
                const digits = /^#?(-?\d+)$/.exec(value);
                const numeric = digits ? Number(digits[1]) : NaN;
                if (!digits || !isUserId(numeric)) {
                    throw invalid('id: は数字で指定してください');
                }
                token.userId = numeric;
            } else {
                if (!UUID_PATTERN.test(value)) throw invalid('id: はグループIDで指定してください');
                token.groupId = value.toLowerCase();
            }
        } else if (key === 'is') {
            const lower = value.toLowerCase();
            if (isUser) {
                if (!USER_IS_VALUES.has(lower)) throw invalid('is: は verified、locked、imposter、admin を指定してください');
            } else if (!GROUP_IS_VALUES.has(lower)) {
                throw invalid('is: は open、open_invite、invite、private、public を指定してください');
            }
            token.value = lower;
        } else if (key === 'has') {
            const lower = value.toLowerCase();
            if (isUser) {
                if (!USER_HAS_VALUES.has(lower)) throw invalid('has: は bio、icon、header を指定してください');
            } else if (!GROUP_HAS_VALUES.has(lower)) {
                throw invalid('has: は description、icon、header を指定してください');
            }
            token.value = lower;
        } else if (key === 'min_members') {
            const digits = /^(\d{1,9})$/.exec(value);
            const numeric = digits ? Number(digits[1]) : NaN;
            if (!digits || !Number.isSafeInteger(numeric)) {
                throw invalid('min_members: は 0 以上の整数で指定してください');
            }
            token.minMembers = numeric;
        }
        tokens.push(token);
    }
    if (input.replace(/\\[\s\S]/g, '').split('"').length % 2 === 0) throw invalid('引用符を閉じてください');

    const groups = [[]];
    for (const token of tokens) {
        if (token.type === 'or') {
            groups.push([]);
            continue;
        }
        groups[groups.length - 1].push(token);
    }
    const effectiveGroups = groups.filter((group) => group.length > 0);
    const effectiveTokens = effectiveGroups.flat();
    const normalizedTokens = [];
    effectiveGroups.forEach((group, index) => {
        if (index > 0) normalizedTokens.push({ type: 'or' });
        normalizedTokens.push(...group);
    });
    const advanced = effectiveGroups.length > 1
        || effectiveTokens.length > 1
        || effectiveTokens.some((token) => token.type !== 'text' || token.quoted || token.negative)
        || sort != null
        || (effectiveTokens.length > 0 && tokens.some((token) => token.type === 'or'));
    return { advanced, tokens: normalizedTokens, sort };
}

function parseUserSearchQuery(query) {
    const text = String(query ?? '').trim();
    if (/^#?-\d+$/.test(text)) {
        const id = parseUserId(text.replace(/^#/, ''));
        if (text.length > MAX_SEARCH_QUERY_LENGTH) throw invalid('検索クエリが長すぎます');
        return { advanced: true, tokens: [{ type: 'id', value: text, negative: false, userId: id ?? 0 }], sort: null };
    }
    return parseEntitySearchQuery(query, 'user');
}

function allowsSystemUserSearch(search) {
    const identities = new Set(Object.values(SYSTEM_USERS).flatMap(user => [user.name.toLowerCase(), user.handle_id.toLowerCase()]));
    return search.tokens.some(token => {
        if (token.negative) return false;
        if (token.type === 'id') return isSystemUserId(token.userId);
        if (['text', 'handle', 'name'].includes(token.type)) {
            return identities.has(String(token.value).toLowerCase().replace(/^@/, ''));
        }
        return false;
    });
}

function parseGroupSearchQuery(query) {
    return parseEntitySearchQuery(query, 'group');
}

async function resolveGroupSearchQuery(db, query) {
    const parsed = parseGroupSearchQuery(query);
    if (!parsed.advanced) return parsed;
    const resolved = new Map();
    for (const token of parsed.tokens) {
        if (token.type !== 'owner') continue;
        if (!resolved.has(token.value)) {
            const identifier = token.value.replace(/^@/, '');
            const numeric = identifier.replace(/^#/, '');
            let user = null;
            if (/^-?\d+$/.test(numeric)) {
                const id = parseUserId(numeric);
                user = id !== null ? await db.getUserById(id) : null;
            } else {
                user = await db.getUserByScid(identifier) || await db.getUserByHandleId?.(identifier);
            }
            resolved.set(token.value, user ? Number(user.id) : 0);
        }
        token.userId = resolved.get(token.value);
    }
    return parsed;
}

function toTime(value) {
    if (value == null) return 0;
    const time = new Date(value).getTime();
    return Number.isFinite(time) ? time : 0;
}

function handleValue(user) {
    try {
        return String(user.handle || formatNyaitterId(user.id));
    } catch (_) {
        return String(user.handle || '');
    }
}

function matchesUserSearch(user, search) {
    if (!search || !Array.isArray(search.tokens) || search.tokens.length === 0) return true;
    const name = String(user.name || '').toLowerCase();
    const handle = handleValue(user).toLowerCase();
    const nyaitterId = getUserNyaitterId(user)?.toLowerCase() || '';
    const handleId = String(user.handle_id || '').toLowerCase();
    const bioText = String(user.bio ?? user.me ?? '');
    const bio = bioText.toLowerCase();
    const idText = String(user.id ?? '');
    const icon = String(user.icon_data ?? '').trim();
    const header = String(user.header_image ?? '').trim();
    const time = toTime(user.created_at ?? user.createdAt);
    const settings = user.settings || {};
    const locked = settings.lock === true || settings.lock === 1 || settings.lock === 'true' || settings.lock === '1';
    const imposter = Boolean(settings.imposter?.parent_id);

    const matchesToken = (token) => {
        const value = String(token.value ?? '').toLowerCase();
        let result = true;
        switch (token.type) {
            case 'text': {
                const digits = value.replace(/\D/g, '');
                result = [name, handle, nyaitterId, handleId, bio].some((text) => text.includes(value))
                    || (digits !== '' && idText.includes(digits));
                break;
            }
            case 'id': result = Number(user.id) === token.userId; break;
            case 'handle': {
                const withoutAt = value.startsWith('@') ? value.slice(1) : value;
                result = handle.includes(value) || nyaitterId.includes(value)
                    || (withoutAt !== '' && handleId.includes(withoutAt));
                break;
            }
            case 'name': result = name.includes(value); break;
            case 'bio': result = bio.includes(value); break;
            case 'is':
                result = value === 'verified' ? Boolean(user.verify)
                    : value === 'admin' ? Boolean(user.admin)
                        : value === 'locked' ? locked
                            : value === 'imposter' ? imposter : false;
                break;
            case 'has':
                result = value === 'bio' ? bioText.trim() !== ''
                    : value === 'icon' ? icon !== ''
                        : value === 'header' ? header !== '' : false;
                break;
            case 'at': {
                const day = parseDate(token.value, 'at');
                result = time >= day && time < day + 86400000;
                break;
            }
            case 'since': result = time >= parseDate(token.value, 'since'); break;
            case 'until': result = time < parseDate(token.value, 'until'); break;
            default: result = false;
        }
        return token.negative ? !result : result;
    };

    const groups = [[]];
    for (const token of search.tokens) {
        if (token.type === 'or') {
            groups.push([]);
            continue;
        }
        groups[groups.length - 1].push(token);
    }
    const effectiveGroups = groups.filter((group) => group.length > 0);
    return effectiveGroups.length === 0 || effectiveGroups.some((group) => group.every(matchesToken));
}

function matchesGroupSearch(group, search) {
    if (!search || !Array.isArray(search.tokens) || search.tokens.length === 0) return true;
    const id = String(group.id || '').toLowerCase();
    const name = String(group.name || '').toLowerCase();
    const descriptionText = String(group.description ?? '');
    const description = descriptionText.toLowerCase();
    const icon = String(group.icon_data ?? group.iconData ?? '').trim();
    const header = String(group.header_image ?? group.headerImage ?? '').trim();
    const ownerId = Number(group.owner_id ?? group.ownerId);
    const visibility = String(group.visibility || 'open').toLowerCase();
    const memberCount = Number(group.member_count ?? group.memberCount) || 0;
    const time = toTime(group.created_at ?? group.createdAt);

    const matchesToken = (token) => {
        const value = String(token.value ?? '').toLowerCase();
        let result = true;
        switch (token.type) {
            case 'text': result = name.includes(value) || description.includes(value); break;
            case 'id': result = id === token.groupId; break;
            case 'name': result = name.includes(value); break;
            case 'description': result = description.includes(value); break;
            case 'owner': result = ownerId === token.userId; break;
            case 'is':
                result = value === 'public'
                    ? visibility === 'open' || visibility === 'open_invite'
                    : visibility === value;
                break;
            case 'has':
                result = value === 'description' ? descriptionText.trim() !== ''
                    : value === 'icon' ? icon !== ''
                        : value === 'header' ? header !== '' : false;
                break;
            case 'min_members': result = memberCount >= token.minMembers; break;
            case 'at': {
                const day = parseDate(token.value, 'at');
                result = time >= day && time < day + 86400000;
                break;
            }
            case 'since': result = time >= parseDate(token.value, 'since'); break;
            case 'until': result = time < parseDate(token.value, 'until'); break;
            default: result = false;
        }
        return token.negative ? !result : result;
    };

    const groups = [[]];
    for (const token of search.tokens) {
        if (token.type === 'or') {
            groups.push([]);
            continue;
        }
        groups[groups.length - 1].push(token);
    }
    const effectiveGroups = groups.filter((group) => group.length > 0);
    return effectiveGroups.length === 0 || effectiveGroups.some((group) => group.every(matchesToken));
}

function likePattern(value) {
    return `%${String(value ?? '').toLowerCase().replace(/[\\%_]/g, (ch) => `\\${ch}`)}%`;
}

function createSqlHelpers(dialect, values) {
    const pg = dialect === 'postgres';
    const bind = (value) => {
        values.push(value);
        return pg ? `$${values.length}` : '?';
    };
    const like = (column, value) => `LOWER(COALESCE(${column}, '')) LIKE ${bind(likePattern(value))} ESCAPE '\\'`;
    return { pg, bind, like };
}

function combineClauses(search, buildTokenClause) {
    const groups = [[]];
    for (const token of search.tokens) {
        if (token.type === 'or') {
            groups.push([]);
            continue;
        }
        const clause = buildTokenClause(token);
        if (!clause) continue;
        groups[groups.length - 1].push(token.negative ? `NOT (${clause})` : clause);
    }
    const effectiveGroups = groups.filter((group) => group.length > 0);
    if (effectiveGroups.length > 1) {
        return [`(${effectiveGroups.map((group) => `(${group.join(' AND ')})`).join(' OR ')})`];
    }
    return effectiveGroups[0] || [];
}

function buildUserSearchSql(search, { dialect = 'postgres', values = [], alias = '', handleExpression = null } = {}) {
    const { pg, bind, like } = createSqlHelpers(dialect, values);
    const prefix = alias ? `${alias}.` : '';
    const column = (name) => `${prefix}${name}`;
    const handleColumn = handleExpression || column('handle');
    const dateColumn = pg
        ? `COALESCE(${column('created_at')}, TIMESTAMPTZ '1970-01-01T00:00:00.000Z')`
        : `julianday(COALESCE(${column('created_at')}, '1970-01-01T00:00:00.000Z'))`;
    const dateValue = (time) => {
        const iso = new Date(time).toISOString();
        return pg ? `CAST(${bind(iso)} AS TIMESTAMPTZ)` : `julianday(${bind(iso)})`;
    };

    return combineClauses(search, (token) => {
        const value = String(token.value ?? '').toLowerCase();
        switch (token.type) {
            case 'text': {
                const fields = [
                    like(column('name'), value),
                    like(handleColumn, value),
                    like(column('handle_id'), value),
                    like(column('bio'), value),
                ];
                const digits = value.replace(/\D/g, '');
                if (digits) fields.push(`CAST(${column('id')} AS TEXT) LIKE ${bind(`%${digits}%`)}`);
                return `(${fields.join(' OR ')})`;
            }
            case 'id': return `${column('id')} = ${bind(token.userId)}`;
            case 'handle': {
                const withoutAt = value.startsWith('@') ? value.slice(1) : value;
                const fields = [like(handleColumn, value)];
                if (withoutAt) fields.push(like(column('handle_id'), withoutAt));
                return `(${fields.join(' OR ')})`;
            }
            case 'name': return like(column('name'), value);
            case 'bio': return like(column('bio'), value);
            case 'is': {
                if (value === 'verified') return `${column('verify')} = ${pg ? 'TRUE' : '1'}`;
                if (value === 'admin') return `${column('admin')} = ${pg ? 'TRUE' : '1'}`;
                if (value === 'locked') {
                    return pg
                        ? `(${column('settings')} IS NOT NULL AND jsonb_typeof(${column('settings')}) = 'object' AND LOWER(COALESCE(${column('settings')} ->> 'lock', '')) IN ('true', '1'))`
                        : `(${column('settings')} IS NOT NULL AND json_valid(${column('settings')}) = 1 AND LOWER(COALESCE(CAST(json_extract(${column('settings')}, '$.lock') AS TEXT), '')) IN ('1', 'true'))`;
                }
                if (value === 'imposter') {
                    return pg
                        ? `(${column('settings')} IS NOT NULL AND jsonb_typeof(${column('settings')}) = 'object' AND COALESCE(${column('settings')} -> 'imposter' ->> 'parent_id', '') <> '')`
                        : `(${column('settings')} IS NOT NULL AND json_valid(${column('settings')}) = 1 AND COALESCE(CAST(json_extract(${column('settings')}, '$.imposter.parent_id') AS TEXT), '') <> '')`;
                }
                return null;
            }
            case 'has': {
                if (value === 'bio') return `TRIM(COALESCE(${column('bio')}, '')) <> ''`;
                if (value === 'icon') return `TRIM(COALESCE(${column('icon_data')}, '')) <> ''`;
                if (value === 'header') return `TRIM(COALESCE(${column('header_image')}, '')) <> ''`;
                return null;
            }
            case 'at': {
                const day = parseDate(token.value, 'at');
                return `(${dateColumn} >= ${dateValue(day)} AND ${dateColumn} < ${dateValue(day + 86400000)})`;
            }
            case 'since': return `${dateColumn} >= ${dateValue(parseDate(token.value, 'since'))}`;
            case 'until': return `${dateColumn} < ${dateValue(parseDate(token.value, 'until'))}`;
            default: return null;
        }
    });
}

function buildGroupSearchSql(search, { dialect = 'postgres', values = [], alias = 'g' } = {}) {
    const { pg, bind, like } = createSqlHelpers(dialect, values);
    const column = (name) => `${alias}.${name}`;
    const dateColumn = pg
        ? `COALESCE(${column('created_at')}, TIMESTAMPTZ '1970-01-01T00:00:00.000Z')`
        : `julianday(COALESCE(${column('created_at')}, '1970-01-01T00:00:00.000Z'))`;
    const dateValue = (time) => {
        const iso = new Date(time).toISOString();
        return pg ? `CAST(${bind(iso)} AS TIMESTAMPTZ)` : `julianday(${bind(iso)})`;
    };
    const activeMemberCount = pg
        ? `(SELECT COUNT(*)::int FROM group_memberships gm WHERE gm.group_id = ${column('id')} AND gm.status = 'active')`
        : `(SELECT COUNT(*) FROM group_memberships gm WHERE gm.group_id = ${column('id')} AND gm.status = 'active')`;

    return combineClauses(search, (token) => {
        const value = String(token.value ?? '').toLowerCase();
        switch (token.type) {
            case 'text': {
                const fields = [like(column('name'), value), like(column('description'), value)];
                return `(${fields.join(' OR ')})`;
            }
            case 'id':
                return pg ? `${column('id')} = CAST(${bind(token.groupId)} AS uuid)` : `LOWER(CAST(${column('id')} AS TEXT)) = ${bind(token.groupId)}`;
            case 'name': return like(column('name'), value);
            case 'description': return like(column('description'), value);
            case 'owner': return `${column('owner_id')} = ${bind(token.userId)}`;
            case 'is': {
                if (value === 'public') {
                    return `${column('visibility')} IN (${bind('open')}, ${bind('open_invite')})`;
                }
                return `${column('visibility')} = ${bind(value)}`;
            }
            case 'has': {
                if (value === 'description') return `TRIM(COALESCE(${column('description')}, '')) <> ''`;
                if (value === 'icon') return `TRIM(COALESCE(${column('icon_data')}, '')) <> ''`;
                if (value === 'header') return `TRIM(COALESCE(${column('header_image')}, '')) <> ''`;
                return null;
            }
            case 'min_members': return `${activeMemberCount} >= ${bind(token.minMembers)}`;
            case 'at': {
                const day = parseDate(token.value, 'at');
                return `(${dateColumn} >= ${dateValue(day)} AND ${dateColumn} < ${dateValue(day + 86400000)})`;
            }
            case 'since': return `${dateColumn} >= ${dateValue(parseDate(token.value, 'since'))}`;
            case 'until': return `${dateColumn} < ${dateValue(parseDate(token.value, 'until'))}`;
            default: return null;
        }
    });
}

function groupSortOrder(sort) {
    const column = (name) => `g.${name}`;
    if (sort === 'oldest') return `${column('created_at')} ASC, ${column('id')} ASC`;
    if (sort === 'name') return `LOWER(${column('name')}) ASC, ${column('id')} ASC`;
    if (sort === 'members') return `member_count DESC, ${column('created_at')} DESC, ${column('id')} DESC`;
    return `${column('created_at')} DESC, ${column('id')} DESC`;
}

module.exports = {
    parseUserSearchQuery,
    allowsSystemUserSearch,
    parseGroupSearchQuery,
    resolveGroupSearchQuery,
    matchesUserSearch,
    matchesGroupSearch,
    buildUserSearchSql,
    buildGroupSearchSql,
    groupSortOrder,
};
