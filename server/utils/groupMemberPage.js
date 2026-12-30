'use strict';

const MAX_GROUP_MEMBER_PAGE_SIZE = 200;
const MAX_QUERY_LENGTH = 1000;

function normalizeMemberQuery(value) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > MAX_QUERY_LENGTH || value.includes('\0')) {
    throw Object.assign(new Error('メンバー検索クエリが正しくありません。'), { statusCode: 400 });
  }
  const query = value.trim().toLowerCase();
  if (query.length > MAX_QUERY_LENGTH) {
    throw Object.assign(new Error('メンバー検索クエリが正しくありません。'), { statusCode: 400 });
  }
  return query;
}

function normalizeGroupMemberPageOptions({ status = null, q = '', limit, offset } = {}, defaultLimit = 100) {
  const requestedLimit = Number(limit);
  const requestedOffset = Number(offset);
  const safeLimit = Number.isFinite(requestedLimit)
    ? Math.max(1, Math.min(Math.floor(requestedLimit), MAX_GROUP_MEMBER_PAGE_SIZE))
    : defaultLimit;
  const safeOffset = Number.isFinite(requestedOffset) && requestedOffset > 0 ? Math.floor(requestedOffset) : 0;
  if (!Number.isSafeInteger(safeOffset) || safeOffset > Number.MAX_SAFE_INTEGER - MAX_GROUP_MEMBER_PAGE_SIZE) {
    throw Object.assign(new Error('メンバー一覧の位置が正しくありません。'), { statusCode: 400 });
  }
  return { status: status || null, q: normalizeMemberQuery(q), limit: safeLimit, offset: safeOffset };
}

// Match exactly the former member-list filter: one literal search against the
// displayed name and original numeric ID. Do not interpret search operators,
// LIKE wildcards, handle IDs, or fields not shown in the member list.
function matchesGroupMember(name, userId, query) {
  return !query || `${name || ''} ${String(userId)}`.toLowerCase().includes(query);
}

function compareGroupMemberships(a, b) {
  const aJoined = a.joinedAt ?? a.joined_at ?? null;
  const bJoined = b.joinedAt ?? b.joined_at ?? null;
  if (aJoined == null && bJoined != null) return 1;
  if (aJoined != null && bJoined == null) return -1;
  if (aJoined != null && bJoined != null) {
    const difference = new Date(aJoined).getTime() - new Date(bJoined).getTime();
    if (Number.isFinite(difference) && difference !== 0) return difference;
  }
  return Number(a.userId ?? a.user_id) - Number(b.userId ?? b.user_id);
}

function membershipPage(rows, { limit, offset }) {
  const has_more = rows.length > limit;
  const memberships = rows.slice(0, limit);
  return { memberships, has_more, next_offset: has_more ? offset + memberships.length : null };
}

/**
 * Shared query: constrain to group and membership status before any filtering,
 * and only join the user's name for a nonempty keyword. SQLite's lower() is
 * ASCII-only, and PG's locale fold differs from JS for some Unicode letters.
 * Keep non-ASCII names as potential candidates and confirm them with the same
 * literal JS predicate used by Memory; do not incorrectly discard them in SQL.
 * All ASCII-only names can be filtered in the DB, where strpos/instr is
 * literal (including percent, underscore and backslash).
 */
function buildGroupMemberQuery(groupId, { status, q }, { dialect = 'postgres', take, offset = 0, after = null }) {
  const pg = dialect === 'postgres';
  const values = [];
  const bind = value => { values.push(value); return pg ? '$' + values.length : '?'; };
  const where = [`gm.group_id = ${bind(String(groupId))}`];
  if (status) where.push(`gm.status = ${bind(String(status))}`);
  if (q) {
    const name = "COALESCE(u.name, '')";
    const text = `(${name} || ' ' || CAST(gm.user_id AS TEXT))`;
    const keyword = bind(q);
    const contains = pg ? `strpos(lower(${text} COLLATE "C"), ${keyword}) > 0`
      : `instr(lower(${text}), ${keyword}) > 0`;
    const unicode = pg ? `octet_length(${name}) <> char_length(${name})`
      : `length(CAST(${name} AS BLOB)) <> length(${name})`;
    where.push(`(${contains} OR ${unicode})`);
  }
  // Advance by the same total order as the existing PG membership list. Keep
  // null joined_at rows last, including across a page boundary.
  if (after) {
    if (after.joined_at == null) {
      where.push(`(gm.joined_at IS NULL AND gm.user_id > ${bind(after.user_id)})`);
    } else {
      where.push(`(gm.joined_at > ${bind(after.joined_at)} OR (gm.joined_at = ${bind(after.joined_at)} AND gm.user_id > ${bind(after.user_id)}) OR gm.joined_at IS NULL)`);
    }
  }
  const limitParam = bind(take);
  const offsetClause = offset ? ` OFFSET ${bind(offset)}` : '';
  return {
    text: `SELECT gm.*${q ? `, u.name AS member_search_name, ${pg ? 'CAST(gm.joined_at AS TEXT)' : 'gm.joined_at'} AS member_search_joined_at` : ''} FROM group_memberships gm${q ? ' LEFT JOIN users u ON u.id = gm.user_id' : ''}
      WHERE ${where.join(' AND ')} ORDER BY gm.joined_at ASC NULLS LAST, gm.user_id ASC LIMIT ${limitParam}${offsetClause}`,
    values,
  };
}

/**
 * Search candidates in bounded, keyset-advanced chunks, not across a single
 * truncated list or with full user hydration. Count offset among true matches,
 * collect at most limit + 1, then stop. With no query use the single direct
 * membership read (with one sentinel) for the ordinary list.
 */
async function fetchGroupMembershipPage(options, fetchRows) {
  if (!options.q) {
    return membershipPage(await fetchRows({ take: options.limit + 1, offset: options.offset }), options);
  }
  let skip = options.offset;
  let after = null;
  const take = Math.max(64, Math.min(MAX_GROUP_MEMBER_PAGE_SIZE + 1, options.limit + 1));
  const matched = [];
  for (;;) {
    const rows = await fetchRows({ take, after });
    for (const row of rows) {
      if (!matchesGroupMember(row.member_search_name, row.user_id, options.q)) continue;
      if (skip > 0) { skip--; continue; }
      matched.push(row);
      if (matched.length > options.limit) return membershipPage(matched, options);
    }
    if (rows.length < take) return membershipPage(matched, options);
    const last = rows[rows.length - 1];
    // A backend that cannot advance is not a valid completed page.
    const joinedAt = last?.member_search_joined_at ?? last?.joined_at ?? null;
    if (!last || (after && String(last.user_id) === String(after.user_id)
      && String(joinedAt) === String(after.joined_at))) {
      throw Object.assign(new Error('メンバー検索が進みませんでした。'), { statusCode: 503 });
    }
    after = { joined_at: joinedAt, user_id: last.user_id };
  }
}

module.exports = {
  MAX_GROUP_MEMBER_PAGE_SIZE, normalizeMemberQuery, normalizeGroupMemberPageOptions,
  matchesGroupMember, compareGroupMemberships, membershipPage, buildGroupMemberQuery, fetchGroupMembershipPage,
};
