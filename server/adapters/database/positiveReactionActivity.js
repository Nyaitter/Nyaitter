'use strict';

const { REACTION_ACTIVITY, reactionActivityWindow } = require('../../utils/reactionSelectivity');

function normalizeReactionActivityIds(ids) {
  return [...new Set((ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
}

// If a relation reaches the weekly cap, it already saturates the distinct
// weekly total. Descending timestamps also preserve every daily target up
// to the lower daily cap, so both windows need only one scan per relation.
function reactionActivityQuery(dialect, { grouped = false } = {}) {
  if (!['postgres', 'sqlite'].includes(dialect)) throw new Error('Invalid reaction activity dialect');
  const pg = dialect === 'postgres';
  const actor = pg ? 'requested.user_id' : 'CAST(requested.value AS INTEGER)';
  const timestamp = pg ? 'r.created_at' : 'julianday(r.created_at)';
  const dayFrom = pg ? '$2::timestamptz' : 'julianday(?2)';
  const weekFrom = pg ? '$3::timestamptz' : 'julianday(?3)';
  const now = pg ? '$4::timestamptz' : 'julianday(?4)';
  const publicPost = pg
    ? `COALESCE(p.post_options->>'visibility','public')='public'
      AND COALESCE(p.post_options->'visibilityTargets','[]'::jsonb)='[]'::jsonb
      AND COALESCE(u.settings->>'lock','false') NOT IN ('true','1')`
    : `(CASE WHEN json_valid(p.post_options) THEN
        COALESCE(json_extract(p.post_options,'$.visibility'),'public')='public'
        AND (json_type(p.post_options,'$.visibilityTargets') IS NULL OR
          (json_type(p.post_options,'$.visibilityTargets')='array' AND json_array_length(p.post_options,'$.visibilityTargets')=0)) ELSE 0 END)
      AND COALESCE(CASE WHEN json_valid(u.settings) THEN json_extract(u.settings,'$.lock') END,0) IN (0,'false')`;
  const publicEligible = `p.user_id > 0 AND NOT COALESCE(p.lock, false) AND p.group_id IS NULL AND p.scheduled_at IS NULL
      AND ${publicPost}`;
  const branch = table => `SELECT post_id, occurred_at FROM (
    SELECT r.post_id, ${timestamp} AS occurred_at FROM ${table} r JOIN posts p ON p.id = r.post_id JOIN users u ON u.id = p.user_id
    WHERE r.user_id = ${actor} AND ${timestamp} >= ${weekFrom} AND ${timestamp} <= ${now}
      AND p.user_id <> r.user_id AND ${publicEligible}
    ORDER BY ${timestamp} DESC${pg ? ' NULLS LAST' : ''}, r.post_id
    LIMIT ${REACTION_ACTIVITY.week.cap}
  ) AS selected`;
  const requested = pg ? 'unnest($1::bigint[]) AS requested(user_id)' : 'json_each(?1) requested';
  const least = pg ? 'LEAST' : 'MIN';
  const jsonObject = pg ? 'json_build_object' : 'json_object';
  const exact = `(SELECT ${jsonObject}(
      'dayCount', ${least}(COUNT(*) FILTER (WHERE latest >= ${dayFrom}), ${REACTION_ACTIVITY.day.cap}),
      'weekCount', ${least}(COUNT(*), ${REACTION_ACTIVITY.week.cap})
    ) FROM (
      SELECT post_id, MAX(occurred_at) AS latest
      FROM (${branch('likes')} UNION ALL ${branch('stars')}) AS outgoing
      GROUP BY post_id
    ) AS targets)`;
  if (!pg || !grouped) return `SELECT ${actor} AS user_id, ${exact} AS activity FROM ${requested}`;

  // Share post/author lookups across the reactor sample.
  // Only a truncated raw window with an unsaturated result needs the exact
  // eligibility-filtered scan; private reactions cannot hide public ones.
  const bounded = (table, kind) => `SELECT requested.user_id, ${kind} AS kind, selected.post_id, selected.occurred_at
    FROM wanted requested CROSS JOIN LATERAL (
      SELECT r.post_id, r.created_at AS occurred_at FROM ${table} r
      WHERE r.user_id = requested.user_id AND r.created_at >= ${weekFrom} AND r.created_at <= ${now}
      ORDER BY r.created_at DESC NULLS LAST, r.post_id LIMIT ${REACTION_ACTIVITY.week.cap + 1}
    ) selected`;
  // Public visibility JSON selectivity must not cause a whole-post scan per target.
  return `WITH wanted AS MATERIALIZED (SELECT user_id FROM ${requested}),
    raw AS MATERIALIZED (${bounded('likes',0)} UNION ALL ${bounded('stars',1)}),
    raw_bounds AS (
      SELECT user_id, BOOL_OR(total > ${REACTION_ACTIVITY.week.cap} AND oldest >= ${dayFrom}) AS may_miss_day,
        BOOL_OR(total > ${REACTION_ACTIVITY.week.cap}) AS may_miss_week
      FROM (SELECT user_id, kind, COUNT(*) AS total, MIN(occurred_at) AS oldest FROM raw GROUP BY user_id, kind) limits
      GROUP BY user_id
    ), targets AS MATERIALIZED (
      SELECT user_id, post_id, MAX(occurred_at) AS latest FROM raw GROUP BY user_id, post_id
    ), public_targets AS MATERIALIZED (
      SELECT ids.post_id, checked.user_id AS author_id
      FROM (SELECT DISTINCT post_id FROM targets) ids
      CROSS JOIN LATERAL (
        SELECT p.user_id FROM posts p JOIN users u ON u.id=p.user_id
        WHERE p.id=ids.post_id AND ${publicEligible}
        OFFSET 0
      ) checked
    ), activity AS (
      SELECT r.user_id, LEAST(COUNT(*) FILTER (WHERE r.latest >= ${dayFrom}), ${REACTION_ACTIVITY.day.cap}) AS day_count,
        LEAST(COUNT(*), ${REACTION_ACTIVITY.week.cap}) AS week_count
      FROM targets r JOIN public_targets p ON p.post_id=r.post_id
      WHERE p.author_id <> r.user_id GROUP BY r.user_id
    )
    SELECT requested.user_id,
      json_build_object('dayCount',COALESCE(a.day_count,0),'weekCount',COALESCE(a.week_count,0)) AS activity,
      ((b.may_miss_day AND COALESCE(a.day_count,0) < ${REACTION_ACTIVITY.day.cap})
        OR (b.may_miss_week AND COALESCE(a.week_count,0) < ${REACTION_ACTIVITY.week.cap})) AS needs_exact
    FROM wanted requested LEFT JOIN raw_bounds b ON b.user_id=requested.user_id
    LEFT JOIN activity a ON a.user_id=requested.user_id`;
}

function reactionActivityArgs(ids, now, dialect) {
  const unique = normalizeReactionActivityIds(ids);
  const { nowMs, dayFromMs, weekFromMs } = reactionActivityWindow(now);
  return [
    dialect === 'sqlite' ? JSON.stringify(unique) : unique,
    new Date(dayFromMs).toISOString(), new Date(weekFromMs).toISOString(), new Date(nowMs).toISOString(),
  ];
}

function reactionActivityFromRows(rows) {
  return Object.fromEntries((rows || []).map(row => {
    const activity = typeof row.activity === 'string' ? JSON.parse(row.activity) : row.activity;
    return [Number(row.user_id), { dayCount: Number(activity.dayCount), weekCount: Number(activity.weekCount) }];
  }));
}

async function readPostgresReactionActivity(pool, ids, now = Date.now()) {
  const unique = normalizeReactionActivityIds(ids);
  if (!unique.length) return {};
  const { rows } = await pool.query(reactionActivityQuery('postgres', { grouped: true }), reactionActivityArgs(unique, now, 'postgres'));
  const result = reactionActivityFromRows(rows);
  const needsExact = rows.filter(row => row.needs_exact).map(row => Number(row.user_id));
  if (needsExact.length) {
    const exact = await pool.query(reactionActivityQuery('postgres'), reactionActivityArgs(needsExact, now, 'postgres'));
    Object.assign(result, reactionActivityFromRows(exact.rows));
  }
  return result;
}

module.exports = { normalizeReactionActivityIds, reactionActivityQuery, reactionActivityArgs, reactionActivityFromRows, readPostgresReactionActivity };
