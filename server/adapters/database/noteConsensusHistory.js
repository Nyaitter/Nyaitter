'use strict';

const HISTORY_NOTES_MAX = 64;
const HISTORY_SCAN_MAX = 1024;
const HISTORY_VOTERS_MAX = 500;
const HISTORY_PER_VOTER_MAX = 32;

function historyInput(noteId, postId, before, userIds) {
  const n = Number(noteId), p = Number(postId);
  const cutoff = new Date(before);
  if (!Number.isSafeInteger(n) || n <= 0 || !Number.isSafeInteger(p) || p <= 0 || !Number.isFinite(+cutoff)
    || !Array.isArray(userIds) || userIds.length > HISTORY_VOTERS_MAX) throw new TypeError('Invalid consensus history request');
  const voters = [...new Set(userIds.map(Number))];
  if (voters.some(id => !Number.isSafeInteger(id) || id <= 0)) throw new TypeError('Invalid consensus voter');
  return { noteId:n, postId:p, before:cutoff.toISOString(), userIds:voters };
}

// Compare only surviving admitted assessments of settled, public posts, from before the new note.
function historyQuery(input, dialect) {
  const {noteId,postId,before,userIds} = historyInput(input.noteId,input.postId,input.before,input.userIds);
  const pg = dialect === 'postgres';
  const prior = pg ? 'n.created_at < $3' : 'julianday(n.created_at) < julianday(?)';
  const admitted = pg ? 'a.admitted_at < $3 AND r.updated_at = a.admitted_at'
    : 'julianday(a.admitted_at) < julianday(?) AND julianday(r.updated_at) = julianday(a.admitted_at)';
  const publicOptions = pg
    ? "COALESCE(p.post_options->>'visibility','public')='public' AND COALESCE(p.post_options->'visibilityTargets','[]'::jsonb)='[]'::jsonb"
    : "COALESCE(json_extract(p.post_options,'$.visibility'),'public')='public' AND COALESCE(json_array_length(p.post_options,'$.visibilityTargets'),0)=0";
  const unlocked = pg ? "COALESCE(u.settings->>'lock','false') NOT IN ('true','1')"
    : "COALESCE(json_extract(u.settings,'$.lock'),0) NOT IN (1,'true','1')";
  const admissionJoin=pg ? `JOIN LATERAL (
      SELECT v.authorized,v.legacy,v.evidence_ref,v.relation_manifest,v.admitted_at
      FROM note_vote_admissions v WHERE v.note_id=n.note_id AND v.user_id=n.user_id
      ORDER BY v.revision DESC LIMIT 1
    ) a ON TRUE` : `JOIN note_vote_admissions a ON a.note_id=n.note_id AND a.user_id=n.user_id
      AND a.revision=(SELECT MAX(v.revision) FROM note_vote_admissions v WHERE v.note_id=n.note_id AND v.user_id=n.user_id)`;
  const sql = `WITH preceding AS MATERIALIZED (
    SELECT id,post_id,user_id,created_at,status FROM community_notes
    WHERE id < ${pg?'$1':'?'} ORDER BY id DESC LIMIT ${HISTORY_SCAN_MAX}
  ), recent AS MATERIALIZED (
    SELECT n.id,n.post_id,n.user_id AS note_author,p.user_id AS post_author
    FROM preceding n JOIN posts p ON p.id=n.post_id JOIN users u ON u.id=p.user_id
    WHERE n.post_id <> ${pg?'$2':'?'} AND ${prior}
      AND n.status IN ('public','rejected') AND p.group_id IS NULL AND p.scheduled_at IS NULL AND NOT COALESCE(p.lock,false)
      AND ${publicOptions} AND ${unlocked}
    ORDER BY n.id DESC LIMIT ${HISTORY_NOTES_MAX}
  ), selected AS MATERIALIZED (
    ${pg?'SELECT unnest($4::int[]) AS id':'SELECT value AS id FROM json_each(?)'}
  ), candidates AS MATERIALIZED (
    SELECT n.id AS note_id,n.post_id,n.note_author,r.user_id,r.helpful,r.updated_at,
      ROW_NUMBER() OVER (PARTITION BY r.user_id ORDER BY n.id DESC) AS candidate_rank
    FROM recent n JOIN note_ratings r ON r.note_id=n.id JOIN selected s ON s.id=r.user_id
    WHERE r.user_id<>n.note_author AND r.user_id<>n.post_author
  ), bounded AS MATERIALIZED (
    SELECT * FROM candidates WHERE candidate_rank<=${HISTORY_PER_VOTER_MAX+16}
  ), ranked AS (
    SELECT n.note_id,n.post_id,n.note_author,n.user_id,n.helpful,
      ROW_NUMBER() OVER (PARTITION BY n.user_id ORDER BY n.note_id DESC) AS rn
    FROM bounded n ${admissionJoin}
    WHERE a.authorized AND NOT a.legacy
      AND a.evidence_ref IS NOT NULL AND a.relation_manifest IS NOT NULL
      AND ${admitted.replaceAll('r.updated_at','n.updated_at')}
  ) SELECT note_id,post_id,note_author,user_id,helpful FROM ranked WHERE rn<=${HISTORY_PER_VOTER_MAX}
  ORDER BY note_id DESC,user_id`;
  return {sql,values:[noteId,postId,before,pg?userIds:JSON.stringify(userIds),...(pg?[]:[before])]};
}

function mapHistoryRows(rows) {
  return rows.map(row=>({noteId:Number(row.note_id),postId:Number(row.post_id),noteAuthor:Number(row.note_author),
    userId:Number(row.user_id),helpful:Boolean(row.helpful)}));
}

module.exports = { HISTORY_NOTES_MAX, HISTORY_SCAN_MAX, HISTORY_VOTERS_MAX, HISTORY_PER_VOTER_MAX, historyInput, historyQuery, mapHistoryRows };
