#!/usr/bin/env node
'use strict';

// TrustRank v2 証拠・鮮度付きバックフィル（§8.3〜§8.5）。
// 使い方:
//   node server/scripts/trustrank-v2-migrate.js --dry-run [--out=path.json] [--sample=20]
//   node server/scripts/trustrank-v2-migrate.js --apply [--batch=500]
//   node server/scripts/trustrank-v2-migrate.js --verify
// 方針: 元レコード（証拠）が現存し、発生日時を確定でき、点数を再計算できる行だけを v2 台帳へ移す。
// ドライランは読み取り専用。apply はスコープ単位で冪等（既に active な v2 factor がある scope は触らない）。

const path = require('node:path');
const fs = require('node:fs');

const trustV2 = require('../utils/trustRankingV2');
const { buildPolicy } = require('../utils/reputationPolicy');
const { reactionEvidenceWeight } = require('../utils/reactionSelectivity');
const { normalizeReactionActivityIds, readPostgresReactionActivity } = require('../adapters/database/positiveReactionActivity');

const REASONS = [
  'migrated', 'excluded_source_missing', 'excluded_no_evidence', 'excluded_day_unknown',
  'excluded_day_mismatch', 'excluded_not_independent', 'excluded_zero_effect',
  'excluded_legacy_operator', 'excluded_unsupported_scope', 'excluded_manual_review',
];

const PATTERNS = [
  { key: 'post-trust-penalty:%', test: s => /^post-trust-penalty:\d+$/.test(s) },
  { key: 'post-trust:%', test: s => /^post-trust:\d+$/.test(s) },
  { key: 'note:%', test: s => /^note:\d+$/.test(s) },
  { key: 'reviewer-outcome:%', test: s => /^reviewer-outcome:\d+:\d+:\d{4}-\d{2}-\d{2}$/.test(s) },
  { key: 'moderation-%:target', test: s => /^moderation-(user|post):[^:]+:target$/.test(s) },
  { key: 'false-report-penalty:%', test: s => /^false-report-penalty:\d+$/.test(s) },
  { key: 'false-report:%', test: s => /^false-report:\d+$/.test(s) },
  { key: 'report-retraction:%/note-retraction:%', test: s => /^(report-retraction|note-retraction):/.test(s) },
  { key: 'manual-ban:%', test: s => /^manual-ban:\d+$/.test(s) },
  { key: 'operator-trust-rank:%', test: s => /^operator-trust-rank:\d+$/.test(s) },
];

function patternOf(scope) {
  for (const p of PATTERNS) if (p.test(scope)) return p.key;
  return 'unknown';
}

function utcDay(value) {
  if (value == null) return null;
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  return date.toISOString().slice(0, 10);
}

function isoOf(value) {
  const date = value instanceof Date ? value : new Date(value);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

function parseObject(value) {
  if (typeof value === 'string') { try { return JSON.parse(value) || {}; } catch (_) { return {}; } }
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function createLoader(pool, policy) {
  const cache = new Map();
  const userCache = new Map();
  const userLoaded = new Set();
  const now = Date.now();
  const reactionActivityCache = new Map();
  const memo = (key, load) => {
    if (!cache.has(key)) cache.set(key, load());
    return cache.get(key);
  };
  return {
    policy, now,
    getReactionActivity: async ids => {
      const unique = normalizeReactionActivityIds(ids);
      const missing = unique.filter(id => !reactionActivityCache.has(id));
      if (missing.length) {
        const activity = await readPostgresReactionActivity(pool, missing, now);
        for (const id of missing) reactionActivityCache.set(id, activity[id] || {});
      }
      return Object.fromEntries(unique.map(id => [id, reactionActivityCache.get(id)]));
    },
    getPost: id => memo(`post:${id}`, async () => {
      const { rows } = await pool.query('SELECT id, user_id, created_at, lock, group_id, scheduled_at FROM posts WHERE id=$1', [Number(id)]);
      return rows[0] || null;
    }),
    getNote: id => memo(`note:${id}`, async () => {
      const { rows } = await pool.query('SELECT id, post_id, user_id, status, created_at, rating_version FROM community_notes WHERE id=$1', [Number(id)]);
      return rows[0] || null;
    }),
    getNoteRatings: noteId => memo(`ratings:${noteId}`, async () => {
      const { rows } = await pool.query('SELECT note_id, user_id, helpful, created_at, weight FROM note_ratings WHERE note_id=$1 ORDER BY created_at, user_id', [Number(noteId)]);
      return rows.map(r => ({ noteId: Number(r.note_id), userId: Number(r.user_id), helpful: Boolean(r.helpful), createdAt: r.created_at, weight: Number(r.weight || 1) }));
    }),
    getNotePublicCount: postId => memo(`public-notes:${postId}`, async () => {
      const { rows } = await pool.query("SELECT COUNT(*) AS total FROM community_notes WHERE post_id=$1 AND status='public'", [Number(postId)]);
      return Number(rows[0]?.total || 0);
    }),
    getPostReactionIds: postId => memo(`reactions:${postId}`, async () => {
      const { rows } = await pool.query('SELECT user_id FROM likes WHERE post_id=$1 UNION SELECT user_id FROM stars WHERE post_id=$1 ORDER BY user_id', [Number(postId)]);
      return rows.map(r => Number(r.user_id));
    }),
    getUsers: async ids => {
      const unique = [...new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
      const missing = unique.filter(id => !userLoaded.has(id));
      if (missing.length) {
        const { rows } = await pool.query('SELECT id, created_at, "freeze", block FROM users WHERE id = ANY($1::bigint[])', [missing]);
        for (const id of missing) { userCache.set(id, null); userLoaded.add(id); }
        for (const r of rows) {
          userCache.set(Number(r.id), {
            id: Number(r.id), createdAt: r.created_at, freeze: r.freeze,
            block: Array.isArray(r.block) ? r.block.map(Number) : [],
          });
        }
      }
      return unique.map(id => userCache.get(id) || null);
    },
    getRankStates: async ids => {
      const unique = [...new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
      if (!unique.length) return {};
      const { rows } = await pool.query('SELECT user_id, trust_rank, trust_score, risk_score, banned FROM trust_rank_state WHERE user_id = ANY($1::bigint[])', [unique]);
      const out = {};
      for (const row of rows) out[Number(row.user_id)] = { rank: row.trust_rank, trustScore: Number(row.trust_score), banned: Boolean(row.banned) };
      return out;
    },
    getGraph: ids => memo(`graph:${[...new Set(ids.map(Number))].sort((a, b) => a - b).join(',')}`, async () => {
      const unique = [...new Set(ids.map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
      if (!unique.length) return { follows: [], memberships: [] };
      const [follows, memberships] = await Promise.all([
        pool.query('SELECT follower_id AS a, following_id AS b FROM follows WHERE follower_id = ANY($1::bigint[]) AND following_id = ANY($1::bigint[])', [unique]),
        pool.query("SELECT group_id, user_id FROM group_memberships WHERE user_id = ANY($1::bigint[]) AND status='active'", [unique]),
      ]);
      return { follows: follows.rows.map(r => [Number(r.a), Number(r.b)]), memberships: memberships.rows.map(r => [String(r.group_id), Number(r.user_id)]) };
    }),
    getReport: id => memo(`report:${id}`, async () => {
      const { rows } = await pool.query('SELECT id, reporter_user_id, target_kind, target_id, target_snapshot, status, resolution, created_at FROM moderation_reports WHERE id=$1', [Number(id)]);
      if (!rows[0]) return null;
      const r = rows[0];
      return { id: Number(r.id), reporterId: Number(r.reporter_user_id), targetKind: r.target_kind, targetId: r.target_id, targetSnapshot: parseObject(r.target_snapshot), status: r.status, resolution: parseObject(r.resolution), createdAt: r.created_at };
    }),
    getReporterReports: reporterId => memo(`reporter-reports:${reporterId}`, async () => {
      const { rows } = await pool.query("SELECT id, target_kind, target_id, resolution, created_at FROM moderation_reports WHERE reporter_user_id=$1 AND status='resolved' ORDER BY created_at, id", [Number(reporterId)]);
      return rows.map(r => ({ id: Number(r.id), targetKind: r.target_kind, targetId: r.target_id, resolution: parseObject(r.resolution), createdAt: r.created_at }));
    }),
    getReviewerClaim: (userId, authorId, day) => memo(`claim:${userId}:${authorId}:${day}`, async () => {
      const { rows } = await pool.query('SELECT note_id FROM reviewer_outcome_claims WHERE user_id=$1 AND author_id=$2 AND day=$3', [Number(userId), Number(authorId), String(day)]);
      return rows[0] ? Number(rows[0].note_id) : null;
    }),
    getRejectedNotesInWindow: (userId, excludeNoteId, fromDay, toDay) => memo(`rejected-window:${userId}:${excludeNoteId}:${fromDay}:${toDay}`, async () => {
      const { rows } = await pool.query(
        "SELECT COUNT(*) AS total FROM community_notes WHERE user_id=$1 AND status='rejected' AND id<>$2 AND created_at >= $3::timestamptz AND created_at < $4::timestamptz",
        [Number(userId), Number(excludeNoteId), `${fromDay}T00:00:00.000Z`, `${toDay}T00:00:00.000Z`]);
      return Number(rows[0]?.total || 0);
    }),
    getManualBanEvidence: userId => memo(`manual-ban:${userId}`, async () => {
      const { rows } = await pool.query(
        "SELECT id, action, created_at FROM mod_logs WHERE target_type='user' AND target_id=$1 AND action IN ('trust_ban','trust_unban') AND result='success' ORDER BY created_at DESC, id DESC LIMIT 1",
        [String(userId)]);
      return rows[0] || null;
    }),
    hasSetTrustRankLog: (userId, day) => memo(`set-rank:${userId}:${day}`, async () => {
      const from = trustV2.addDays(day, -1); const to = trustV2.addDays(day, 1);
      const { rows } = await pool.query(
        "SELECT id, created_at FROM mod_logs WHERE action='set_trust_rank' AND result='success' AND target_type='user' AND target_id=$1 AND substr(created_at,1,10) >= $2 AND substr(created_at,1,10) <= $3 ORDER BY created_at LIMIT 1",
        [String(userId), from, to]);
      return rows[0] || null;
    }),
  };
}

async function computePostFactorV2(loader, post) {
  const policy = loader.policy;
  const postId = Number(post.id);
  const authorId = Number(post.user_id);
  const reactionIds = (await loader.getPostReactionIds(postId)).filter(uid => uid !== authorId);
  if (reactionIds.length === 0) return { award: 0, evidence: 0 };
  const wanted = [...new Set([...reactionIds, authorId])];
  const [users, states, graph, activity] = await Promise.all([loader.getUsers(wanted), loader.getRankStates(wanted), loader.getGraph(wanted), loader.getReactionActivity(reactionIds)]);
  const byId = new Map(users.filter(Boolean).map(u => [u.id, u]));
  const author = byId.get(authorId);
  const blocks = [];
  for (const uid of wanted) for (const blocked of byId.get(uid)?.block || []) blocks.push([uid, blocked]);
  const reactors = [];
  for (const uid of reactionIds) {
    const user = byId.get(uid);
    if (!user || user.freeze) continue;
    const state = states[uid];
    if (state?.banned || state?.rank === 'Banned') continue;
    if ((user.block || []).includes(authorId) || (author?.block || []).includes(uid)) continue;
    const weight = reactionEvidenceWeight(user, state?.trustScore, policy.positivePost, loader.now, activity[uid]);
    if (weight > 0) reactors.push({ userId: uid, weight });
  }
  const evidence = trustV2.computeReactorEvidenceV2({
    authorId, reactors,
    relations: { follows: graph.follows, memberships: graph.memberships, blocks, imposterGroups: [] },
    bridging: policy.v2.bridging,
  });
  return { award: trustV2.postAward(evidence, policy.v2.postAward), evidence };
}

function noteRatios(ratings, policy) {
  const count = ratings.length;
  if (!count) return { count: 0, ratio: 0, weighted: 0 };
  const weightOf = r => Math.min(policy.notes.maxWeight, Number(r.weight) || 1);
  const totalWeight = ratings.reduce((sum, r) => sum + weightOf(r), 0);
  const helpful = ratings.filter(r => r.helpful).length;
  const helpfulWeight = ratings.reduce((sum, r) => sum + (r.helpful ? weightOf(r) : 0), 0);
  return { count, ratio: helpful / count, weighted: totalWeight > 0 ? helpfulWeight / totalWeight : 0 };
}

function makeResult(pattern, row, status, reason, detail) {
  return { pattern, scope: row.scope, eventKey: row.event_key, userId: row.user_id, day: row.day, amount: row.amount, status, reason, detail: detail || null };
}

async function classifyScope(scope, rows, loader, factorsOut, legacyRows) {
  const policy = loader.policy;
  const pattern = patternOf(scope);
  const results = [];
  const addFactor = (factorScope, factor) => { if (!factorsOut.has(factorScope)) factorsOut.set(factorScope, []); factorsOut.get(factorScope).push(factor); };

  if (pattern === 'post-trust:%') {
    const postId = Number(scope.split(':')[1]);
    const post = await loader.getPost(postId);
    const computed = post && !post.lock && !post.group_id && !post.scheduled_at && isValidPostDate(post) ? await computePostFactorV2(loader, post) : null;
    for (const row of rows) {
      if (row.dimension !== 'trust' || row.event_key !== 'post') { results.push(makeResult(pattern, row, 'excluded', 'excluded_unsupported_scope', 'unexpected_event_key')); continue; }
      if (!post) { results.push(makeResult(pattern, row, 'excluded', 'excluded_source_missing', 'post_missing')); continue; }
      const createdDay = utcDay(post.created_at);
      if (!createdDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_unknown', 'post_created_at')); continue; }
      if (row.day !== createdDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_mismatch', `event=${row.day} post=${createdDay}`)); continue; }
      if (post.lock || post.group_id || post.scheduled_at) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'restricted_post')); continue; }
      const reactionCount = (await loader.getPostReactionIds(postId)).filter(uid => uid !== Number(post.user_id)).length;
      if (reactionCount === 0) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'no_reactions')); continue; }
      if (!computed || !(computed.award > 0)) { results.push(makeResult(pattern, row, 'excluded', 'excluded_zero_effect', 'award_zero')); continue; }
      addFactor(scope, {
        userId: Number(post.user_id), axis: 'trust', category: 'post_reactions', kind: 'award', points: Math.round(computed.award * 10000) / 10000,
        occurredAt: isoOf(post.created_at), occurredDay: createdDay, sourceType: 'post', sourceId: postId,
        sourceKey: `post_reactions:${postId}`, metadata: { postId, evidence: Math.round(computed.evidence * 10000) / 10000 },
      });
      results.push(makeResult(pattern, row, 'migrated', 'migrated', `points=${(Math.round(computed.award * 100) / 100)}`));
    }
    return results;
  }

  if (pattern === 'post-trust-penalty:%') {
    const postId = Number(scope.split(':')[1]);
    const post = await loader.getPost(postId);
    const publicNotes = post ? await loader.getNotePublicCount(postId) : 0;
    for (const row of rows) {
      if (row.dimension !== 'trust' || row.event_key !== 'post-penalty') { results.push(makeResult(pattern, row, 'excluded', 'excluded_unsupported_scope', 'unexpected_event_key')); continue; }
      if (!post) { results.push(makeResult(pattern, row, 'excluded', 'excluded_source_missing', 'post_missing')); continue; }
      const createdDay = utcDay(post.created_at);
      if (!createdDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_unknown', 'post_created_at')); continue; }
      if (row.day !== createdDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_mismatch', `event=${row.day} post=${createdDay}`)); continue; }
      if (publicNotes === 0) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'no_public_note')); continue; }
      const points = policy.penalties.publicNote ?? -3;
      addFactor(scope, {
        userId: Number(post.user_id), axis: 'trust', category: 'post_trust_penalty', kind: 'penalty', points,
        occurredAt: isoOf(post.created_at), occurredDay: createdDay, sourceType: 'post', sourceId: postId,
        sourceKey: `post_trust_penalty:${postId}`, metadata: { postId },
      });
      results.push(makeResult(pattern, row, 'migrated', 'migrated', `points=${points}`));
    }
    return results;
  }

  if (pattern === 'note:%') {
    const noteId = Number(scope.split(':')[1]);
    const note = await loader.getNote(noteId);
    const ratings = note ? await loader.getNoteRatings(noteId) : [];
    const ratios = noteRatios(ratings, policy);
    const createdDay = note ? utcDay(note.created_at) : null;
    const writerRows = rows.filter(r => r.event_key === 'writer' || r.event_key === 'rejected');
    const reviewerRows = rows.filter(r => String(r.event_key).startsWith('reviewer:'));
    for (const row of rows) {
      if (!writerRows.includes(row) && !reviewerRows.includes(row)) results.push(makeResult(pattern, row, 'excluded', 'excluded_unsupported_scope', 'unknown_key'));
    }
    let rejectedDone = false;
    for (const row of writerRows) {
      if (!note) { results.push(makeResult(pattern, row, 'excluded', 'excluded_source_missing', 'note_missing')); continue; }
      if (!createdDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_unknown', 'note_created_at')); continue; }
      if (row.day !== createdDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_mismatch', `event=${row.day} note=${createdDay}`)); continue; }
      const positive = row.event_key === 'writer' && Number(row.amount) > 0;
      if (positive) {
        if (ratios.count === 0) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'no_ratings')); continue; }
        if (ratios.count < policy.notes.minPublicSample || ratios.ratio < policy.notes.publicRatio || ratios.weighted < policy.notes.publicRatio) {
          results.push(makeResult(pattern, row, 'excluded', 'excluded_not_independent', `count=${ratios.count} ratio=${ratios.ratio.toFixed(3)} weighted=${ratios.weighted.toFixed(3)}`)); continue;
        }
        const points = Math.min(3, Math.max(2, Number(row.amount)));
        addFactor(scope, {
          userId: Number(note.user_id), axis: 'trust', category: 'note_public', kind: 'award', points,
          occurredAt: isoOf(note.created_at), occurredDay: createdDay, sourceType: 'note', sourceId: noteId,
          sourceKey: 'writer', metadata: { noteId, independentWriter: true, ratios },
        });
        results.push(makeResult(pattern, row, 'migrated', 'migrated', `points=${points}`));
        continue;
      }
      // 負の writer / rejected（同じ 1 件の note_rejected にまとめる）
      if (note.status !== 'rejected') { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', `status=${note.status}`)); continue; }
      if (rejectedDone) { results.push(makeResult(pattern, row, 'migrated', 'migrated', 'merged_note_rejected')); continue; }
      const fromDay = trustV2.addDays(createdDay, -policy.v2.note.rejectedWindowDays);
      const r30 = await loader.getRejectedNotesInWindow(note.user_id, noteId, fromDay, createdDay);
      const points = trustV2.noteRejectedPoints({ r30, weightedRatio: ratios.weighted, policy });
      addFactor(scope, {
        userId: Number(note.user_id), axis: 'trust', category: 'note_rejected', kind: 'penalty', points: Math.round(points * 10000) / 10000,
        occurredAt: isoOf(note.created_at), occurredDay: createdDay, sourceType: 'note', sourceId: noteId,
        sourceKey: 'rejected', metadata: { noteId, noteCreatedAt: isoOf(note.created_at), weightedRatio: ratios.weighted, r30, voteCount: ratios.count },
      });
      rejectedDone = true;
      results.push(makeResult(pattern, row, 'migrated', 'migrated', `points=${Math.round(points * 100) / 100}`));
    }
    for (const row of reviewerRows) {
      const userId = Number(String(row.event_key).slice('reviewer:'.length));
      if (!note) { results.push(makeResult(pattern, row, 'excluded', 'excluded_source_missing', 'note_missing')); continue; }
      const rating = ratings.find(r => r.userId === userId);
      if (!rating) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'rating_missing')); continue; }
      const meta = parseObject(row.metadata);
      const day = meta.day || row.day;
      const claim = await loader.getReviewerClaim(userId, note.user_id, day);
      if (!claim) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'no_claim')); continue; }
      const ratedDay = utcDay(rating.createdAt);
      if (!ratedDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_unknown', 'rating_created_at')); continue; }
      if (ratedDay !== day) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_mismatch', `claim=${day} rated=${ratedDay}`)); continue; }
      if (claim !== noteId) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'not_winner')); continue; }
      results.push(makeResult(pattern, row, 'migrated', 'migrated', 'covered_by_reviewer_outcome'));
    }
    return results;
  }

  if (pattern === 'reviewer-outcome:%') {
    const [, uidRaw, aidRaw, day] = scope.split(':');
    const userId = Number(uidRaw); const authorId = Number(aidRaw);
    for (const row of rows) {
      if (row.event_key !== 'outcome') { results.push(makeResult(pattern, row, 'excluded', 'excluded_unsupported_scope', 'unexpected_event_key')); continue; }
      const claim = await loader.getReviewerClaim(userId, authorId, day);
      if (!claim) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'claim_missing')); continue; }
      const note = await loader.getNote(claim);
      if (!note) { results.push(makeResult(pattern, row, 'excluded', 'excluded_source_missing', 'note_missing')); continue; }
      const ratings = await loader.getNoteRatings(claim);
      const own = ratings.find(r => r.userId === userId);
      if (!own) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'rating_missing')); continue; }
      const ratedDay = utcDay(own.createdAt);
      if (!ratedDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_unknown', 'rating_created_at')); continue; }
      if (ratedDay !== day) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_mismatch', `claim=${day} rated=${ratedDay}`)); continue; }
      const weightOf = r => Math.min(policy.notes.maxWeight, Number(r.weight) || 1);
      const later = ratings.filter(r => r.userId !== userId && new Date(r.createdAt).getTime() > new Date(own.createdAt).getTime());
      if (later.length < policy.notes.minLaterVotes) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'later_votes_insufficient')); continue; }
      const totalWeight = later.reduce((sum, r) => sum + weightOf(r), 0);
      if (!totalWeight) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'later_votes_weight')); continue; }
      const p = later.reduce((sum, r) => sum + (r.helpful ? weightOf(r) : 0), 0) / totalWeight;
      const verdict = trustV2.noteVotePoints({ helpful: own.helpful, p, laterRatio: policy.notes.laterRatio, policy });
      if (!verdict) { results.push(makeResult(pattern, row, 'excluded', 'excluded_no_evidence', 'ambiguous_outcome')); continue; }
      addFactor(scope, {
        userId, axis: 'trust', category: verdict.correct ? 'note_vote_correct' : 'note_vote_wrong', kind: verdict.correct ? 'award' : 'penalty',
        points: Math.round(verdict.points * 10000) / 10000, occurredAt: isoOf(own.createdAt), occurredDay: day,
        sourceType: 'note', sourceId: claim, sourceKey: 'outcome',
        metadata: { noteId: claim, authorId, day, ratedAt: isoOf(own.createdAt), p: Math.round(p * 10000) / 10000, wd: Math.round(verdict.weight * 10000) / 10000 },
      });
      results.push(makeResult(pattern, row, 'migrated', 'migrated', `points=${Math.round(verdict.points * 100) / 100}`));
    }
    return results;
  }

  if (pattern === 'moderation-%:target') {
    const match = /^moderation-(user|post):([^:]+):target$/.exec(scope);
    const kind = match[1]; const targetId = Number(match[2]);
    for (const row of rows) {
      if (row.event_key !== 'target') { results.push(makeResult(pattern, row, 'excluded', 'excluded_unsupported_scope', 'unexpected_event_key')); continue; }
      const meta = parseObject(row.metadata);
      const reportIds = (Array.isArray(meta.reportIds) ? meta.reportIds : []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0);
      if (!reportIds.length) { results.push(makeResult(pattern, row, 'excluded', 'excluded_source_missing', 'no_report_ids')); continue; }
      let validCount = 0; let sawRow = 0;
      for (const reportId of reportIds) {
        const report = await loader.getReport(reportId);
        if (!report) continue;
        sawRow += 1;
        const res = report.resolution || {};
        if (report.status !== 'resolved' || res.actionTaken !== true || res.trustRetraction) continue;
        const snapshotSubject = report.targetSnapshot?.subjectUser?.id ?? report.targetSnapshot?.user?.id ?? (report.targetKind === 'user' ? report.targetId : null);
        if (snapshotSubject != null && Number(snapshotSubject) !== Number(row.user_id)) continue;
        const subjectId = Number(row.user_id);
        if (kind === 'user' && Number(report.targetId) !== targetId) continue;
        if (kind === 'post' && Number(report.targetSnapshot?.post?.id ?? report.targetId) !== targetId) continue;
        const occurredDay = utcDay(report.createdAt);
        if (!occurredDay) continue;
        const factorScope = `moderation-${kind}:${targetId}:report:${reportId}`;
        addFactor(factorScope, {
          userId: subjectId, axis: 'risk', category: 'report_approved', kind: 'award', points: policy.v2.risk.reportApproved,
          occurredAt: isoOf(report.createdAt), occurredDay, visibility: 'coarse',
          sourceType: 'report', sourceId: reportId, sourceKey: `report:${reportId}`,
          metadata: { reportId, v1Scope: scope, targetKind: kind, targetId },
        });
        validCount += 1;
      }
      if (validCount > 0) results.push(makeResult(pattern, row, 'migrated', 'migrated', `reports=${validCount}`));
      else results.push(makeResult(pattern, row, 'excluded', sawRow > 0 ? 'excluded_no_evidence' : 'excluded_source_missing', 'no_valid_report'));
    }
    return results;
  }

  if (pattern === 'false-report:%') {
    for (const row of rows) results.push(makeResult(pattern, row, 'excluded', 'excluded_zero_effect', 'audit_only'));
    return results;
  }

  if (pattern === 'false-report-penalty:%') {
    const reporterId = Number(scope.split(':')[1]);
    for (const row of rows) {
      if (row.event_key !== 'repeat') { results.push(makeResult(pattern, row, 'excluded', 'excluded_unsupported_scope', 'unexpected_event_key')); continue; }
      const reports = await loader.getReporterReports(reporterId);
      const seen = new Set(); let distinct = 0; let factors = 0;
      for (const report of reports) {
        const res = report.resolution || {};
        const evidence = String(res.evidence ?? '').trim();
        if (res.falseReport !== true || evidence.length < 10 || res.trustRetraction) continue;
        const key = `${report.targetKind}:${report.targetId}`;
        if (seen.has(key)) continue;
        seen.add(key); distinct += 1;
        if (distinct < policy.v2.risk.falseReportFrom) continue;
        const occurredDay = utcDay(report.createdAt);
        if (!occurredDay) continue;
        addFactor(`false-report:${report.id}`, {
          userId: reporterId, axis: 'risk', category: 'false_report', kind: 'award', points: policy.v2.risk.falseReportEach,
          occurredAt: isoOf(report.createdAt), occurredDay, visibility: 'coarse',
          sourceType: 'report', sourceId: report.id, sourceKey: `false_report:${report.id}`,
          metadata: { reportId: report.id, distinctOrder: distinct },
        });
        factors += 1;
      }
      if (factors > 0) results.push(makeResult(pattern, row, 'migrated', 'migrated', `factors=${factors}`));
      else results.push(makeResult(pattern, row, 'excluded', reports.length ? 'excluded_no_evidence' : 'excluded_source_missing', 'no_false_report'));
    }
    return results;
  }

  if (pattern === 'report-retraction:%/note-retraction:%') {
    for (const row of rows) results.push(makeResult(pattern, row, 'excluded', 'excluded_zero_effect', 'audit_only'));
    return results;
  }

  if (pattern === 'manual-ban:%') {
    const userId = Number(scope.split(':')[1]);
    for (const row of rows) {
      if (row.dimension !== 'ban') { results.push(makeResult(pattern, row, 'excluded', 'excluded_unsupported_scope', 'unexpected_dimension')); continue; }
      const log = await loader.getManualBanEvidence(userId);
      if (!log || log.action !== 'trust_ban') { results.push(makeResult(pattern, row, 'excluded', 'excluded_manual_review', log ? `latest=${log.action}` : 'no_modlog')); continue; }
      const occurredAt = isoOf(log.created_at); const occurredDay = utcDay(log.created_at);
      if (!occurredDay) { results.push(makeResult(pattern, row, 'excluded', 'excluded_day_unknown', 'modlog_created_at')); continue; }
      addFactor(scope, {
        userId, axis: 'risk', category: 'manual_ban', kind: 'award', points: policy.v2.risk.manualBan,
        occurredAt, occurredDay, visibility: 'coarse', sourceType: 'user', sourceId: userId, sourceKey: 'ban',
        metadata: { modLogId: log.id, createdAt: occurredAt },
      });
      results.push(makeResult(pattern, row, 'migrated', 'migrated', `points=${policy.v2.risk.manualBan}`));
    }
    return results;
  }

  if (pattern === 'operator-trust-rank:%') {
    const userId = Number(scope.split(':')[1]);
    for (const row of rows) {
      const log = await loader.hasSetTrustRankLog(userId, row.day);
      if (!log) { results.push(makeResult(pattern, row, 'excluded', 'excluded_source_missing', 'no_set_trust_rank_log')); continue; }
      const amount = Number(row.amount);
      if (!Number.isFinite(amount) || amount === 0) { results.push(makeResult(pattern, row, 'excluded', 'excluded_zero_effect', 'zero_amount')); continue; }
      if (Math.abs(amount) > 200) { results.push(makeResult(pattern, row, 'excluded', 'excluded_legacy_operator', 'out_of_range')); continue; }
      legacyRows.push({
        scope, sourceKey: `legacy:${row.event_key}`,
        factor: {
          userId, axis: 'trust', category: 'legacy_operator_adjustment', kind: 'baseline', points: amount,
          occurredAt: isoOf(log.created_at) || `${row.day}T00:00:00.000Z`, occurredDay: row.day,
          visibility: 'coarse', sourceType: 'operator', sourceId: userId, sourceKey: `legacy:${row.event_key}`,
          metadata: { v1Amount: amount, modLogId: log.id },
        },
      });
      results.push(makeResult(pattern, row, 'excluded', 'excluded_legacy_operator', 'archived_baseline'));
    }
    return results;
  }

  for (const row of rows) results.push(makeResult(pattern, row, 'excluded', 'excluded_unsupported_scope', 'unknown_pattern'));
  return results;
}

function isValidPostDate(post) { return Boolean(utcDay(post.created_at)); }

async function loadScopes(pool) {
  const scopes = new Map();
  let lastScope = null; let lastKey = null;
  for (;;) {
    const { rows } = lastScope === null
      ? await pool.query('SELECT scope, event_key, user_id, dimension, amount, successes, day, metadata FROM reputation_events ORDER BY scope, event_key LIMIT 1000')
      : await pool.query('SELECT scope, event_key, user_id, dimension, amount, successes, day, metadata FROM reputation_events WHERE (scope, event_key) > ($1, $2) ORDER BY scope, event_key LIMIT 1000', [lastScope, lastKey]);
    if (!rows.length) break;
    for (const row of rows) {
      const parsed = { ...row, user_id: Number(row.user_id), amount: Number(row.amount), metadata: parseObject(row.metadata) };
      if (!scopes.has(row.scope)) scopes.set(row.scope, []);
      scopes.get(row.scope).push(parsed);
    }
    lastScope = rows[rows.length - 1].scope; lastKey = rows[rows.length - 1].event_key;
    if (rows.length < 1000) break;
  }
  return scopes;
}

function createAccumulator() {
  return new Map(PATTERNS.map(p => [p.key, { pattern: p.key, total: 0, migrated: 0, excluded: 0, breakdown: {}, samples: {} }]))
    .set('unknown', { pattern: 'unknown', total: 0, migrated: 0, excluded: 0, breakdown: {}, samples: {} });
}

function accumulate(acc, result, sampleLimit) {
  if (!acc.has(result.pattern)) acc.set(result.pattern, { pattern: result.pattern, total: 0, migrated: 0, excluded: 0, breakdown: {}, samples: {} });
  const bucket = acc.get(result.pattern);
  bucket.total += 1;
  if (result.status === 'migrated') bucket.migrated += 1; else bucket.excluded += 1;
  bucket.breakdown[result.reason] = (bucket.breakdown[result.reason] || 0) + 1;
  if (!bucket.samples[result.reason]) bucket.samples[result.reason] = [];
  if (bucket.samples[result.reason].length < sampleLimit) {
    bucket.samples[result.reason].push({ scope: result.scope, eventKey: result.eventKey, userId: result.userId, day: result.day, amount: result.amount, detail: result.detail });
  }
}

async function insertLegacyBaseline(adapter, row) {
  const f = row.factor;
  const result = await adapter.pool.query(
    `INSERT INTO trust_factors(user_id,axis,category,kind,points,occurred_at,occurred_day,expires_at,status,visibility,source_type,source_id,source_scope,source_key,reason,metadata)
     VALUES($1,$2,$3,$4,$5,$6::timestamptz,$7::date,$8::date,'archived',$9,$10,$11,$12,$13,$14,$15::jsonb)
     ON CONFLICT (source_scope, source_key) DO NOTHING`,
    [f.userId, f.axis, f.category, f.kind, f.points, f.occurredAt, f.occurredDay, null, f.visibility, f.sourceType, f.sourceId, row.scope, row.sourceKey, 'legacy_operator_adjustment', JSON.stringify(f.metadata || {})]);
  return Number(result?.rowCount ?? result?.affectedRows ?? 0) > 0;
}

async function runTrustBackfill(adapter, options = {}) {
  const mode = options.mode === 'apply' ? 'apply' : 'dry-run';
  const policy = options.policy || buildPolicy();
  const sampleLimit = options.sampleLimit || 20;
  const today = options.today || trustV2.todayUtc();
  const pool = adapter.pool;
  if (!pool) throw new Error('trustrank-v2-migrate requires a PostgreSQL adapter');
  const loader = createLoader(pool, policy);
  const scopes = await loadScopes(pool);
  const acc = createAccumulator();
  const factorOps = new Map();
  const legacyRows = [];
  let scopeIndex = 0;
  for (const [scope, rows] of scopes) {
    scopeIndex += 1;
    const results = await classifyScope(scope, rows, loader, factorOps, legacyRows);
    for (const result of results) accumulate(acc, result, sampleLimit);
    if (options.progress && scopeIndex % 500 === 0) options.progress(scopeIndex, scopes.size);
  }
  const patterns = [...acc.values()].filter(p => p.total > 0 || !['unknown'].includes(p.pattern));
  const summary = {
    mode, generatedAt: new Date().toISOString(), today,
    patterns: patterns.map(p => ({ ...p })),
    totals: { total: 0, migrated: 0, excluded: 0, factorScopes: factorOps.size, factors: 0, legacyBaselines: legacyRows.length },
    applied: null,
  };
  for (const p of summary.patterns) { summary.totals.total += p.total; summary.totals.migrated += p.migrated; summary.totals.excluded += p.excluded; }
  for (const list of factorOps.values()) summary.totals.factors += list.length;

  if (mode === 'apply') {
    const applied = { scopesWritten: 0, scopesSkippedExisting: 0, factorsWritten: 0, legacyInserted: 0, errors: [] };
    const batch = Math.max(1, Number(options.batch) || 500);
    let processed = 0;
    for (const [factorScope, factors] of factorOps) {
      processed += 1;
      try {
        const existing = await pool.query("SELECT 1 FROM trust_factors WHERE source_scope=$1 AND status='active' LIMIT 1", [factorScope]);
        if (existing.rows.length) { applied.scopesSkippedExisting += 1; continue; }
        await adapter.replaceTrustScope(factorScope, { factors, policy, today });
        applied.scopesWritten += 1; applied.factorsWritten += factors.length;
      } catch (error) {
        applied.errors.push({ scope: factorScope, error: error.message });
      }
      if (processed % batch === 0 && options.progress) options.progress(processed, factorOps.size);
    }
    for (const row of legacyRows) {
      try { if (await insertLegacyBaseline(adapter, row)) applied.legacyInserted += 1; }
      catch (error) { applied.errors.push({ scope: row.scope, error: error.message }); }
    }
    if (options.writeLog !== false) {
      for (const p of summary.patterns) {
        await pool.query(
          'INSERT INTO trust_v2_migration_log(mode, scope_pattern, total_rows, migrated_rows, excluded_rows, breakdown) VALUES($1,$2,$3,$4,$5,$6::jsonb)',
          ['apply', p.pattern, p.total, p.migrated, p.excluded, JSON.stringify({ reasons: p.breakdown })]);
      }
    }
    summary.applied = applied;
  }
  return summary;
}

async function runTrustVerify(adapter, options = {}) {
  const pool = adapter.pool;
  const policy = options.policy || buildPolicy();
  const today = options.today || trustV2.todayUtc();
  const report = { checkedAt: new Date().toISOString(), dateMismatch: 0, missingPositiveSource: 0, logMismatch: false, stateMismatches: [], checkedUsers: 0, ok: true };
  const dateBad = await pool.query("SELECT COUNT(*) AS total FROM trust_factors WHERE status='active' AND (occurred_day IS NULL OR occurred_at IS NULL OR occurred_day <> occurred_at::date)");
  report.dateMismatch = Number(dateBad.rows[0]?.total || 0);
  const missingSource = await pool.query(`SELECT COUNT(*) AS total FROM trust_factors f LEFT JOIN posts p ON p.id=f.source_id
    WHERE f.status='active' AND f.source_type='post' AND f.points > 0 AND p.id IS NULL`);
  report.missingPositiveSource = Number(missingSource.rows[0]?.total || 0);
  const logRows = await pool.query('SELECT COALESCE(SUM(total_rows),0) AS total, COALESCE(SUM(migrated_rows),0) AS migrated, COALESCE(SUM(excluded_rows),0) AS excluded FROM trust_v2_migration_log');
  const log = logRows.rows[0];
  if (log && Number(log.total) > 0) report.logMismatch = Number(log.total) !== Number(log.migrated) + Number(log.excluded);
  const users = await pool.query("SELECT DISTINCT user_id FROM trust_factors WHERE status='active' ORDER BY user_id LIMIT $1", [Number(options.sampleUsers) || 50]);
  for (const row of users.rows) {
    const uid = Number(row.user_id);
    report.checkedUsers += 1;
    const factors = (await pool.query("SELECT axis, category, points, occurred_day::text AS occurred_day FROM trust_factors WHERE user_id=$1 AND status='active'", [uid])).rows;
    const expected = {};
    for (const f of factors) {
      const tau = f.axis === 'risk' ? policy.v2.tauDays.risk : policy.v2.tauDays.trust;
      const e = expected[f.axis] || (expected[f.axis] = { raw: 0, days: new Map() });
      e.raw += Number(f.points);
      const day = f.occurred_day;
      e.days.set(day, (e.days.get(day) || 0) + Number(f.points));
    }
    const axisRows = (await pool.query('SELECT axis, value, raw_sum, as_of_day::text AS as_of_day FROM trust_axis_state WHERE user_id=$1', [uid])).rows;
    for (const axis of ['trust', 'risk']) {
      const exp = expected[axis];
      const stored = axisRows.find(r => r.axis === axis);
      if (!exp) { if (stored && Math.abs(Number(stored.value)) > 0.001) report.stateMismatches.push({ userId: uid, axis, reason: 'unexpected_state' }); continue; }
      if (!stored) { report.stateMismatches.push({ userId: uid, axis, reason: 'missing_state' }); continue; }
      const tau = axis === 'risk' ? policy.v2.tauDays.risk : policy.v2.tauDays.trust;
      // stored.value は as_of_day 時点の減衰後値。occurred_day <= as_of の因子から再計算する。
      const asOf = stored.as_of_day;
      let expectedValue = 0;
      for (const [day, sum] of exp.days) expectedValue += sum * trustV2.decayFactor(day, asOf < day ? day : asOf, tau);
      if (Math.abs(expectedValue - Number(stored.value)) > 0.001) report.stateMismatches.push({ userId: uid, axis, expected: expectedValue, actual: Number(stored.value) });
      if (Math.abs(exp.raw - Number(stored.raw_sum)) > 0.001) report.stateMismatches.push({ userId: uid, axis, reason: 'raw_sum', expected: exp.raw, actual: Number(stored.raw_sum) });
    }
  }
  report.ok = report.dateMismatch === 0 && report.missingPositiveSource === 0 && !report.logMismatch && report.stateMismatches.length === 0;
  void today; void adapter;
  return report;
}

function formatTable(summary) {
  const columns = ['pattern', 'total', 'migrate', 'excluded', 'source', 'no_evid', 'day_unk', 'mismatch', 'not_ind', 'zero', 'legacy', 'manual', 'unsup'];
  const reasonMap = { source: 'excluded_source_missing', no_evid: 'excluded_no_evidence', day_unk: 'excluded_day_unknown', mismatch: 'excluded_day_mismatch', not_ind: 'excluded_not_independent', zero: 'excluded_zero_effect', legacy: 'excluded_legacy_operator', manual: 'excluded_manual_review', unsup: 'excluded_unsupported_scope' };
  const widths = columns.map(c => c.length);
  const rows = summary.patterns.map(p => {
    const cells = [p.pattern, String(p.total), String(p.migrated), String(p.excluded), ...Object.keys(reasonMap).map(k => String(p.breakdown[reasonMap[k]] || 0))];
    cells.forEach((cell, i) => { widths[i] = Math.max(widths[i], cell.length); });
    return cells;
  });
  const line = cells => cells.map((c, i) => c.padEnd(widths[i])).join('  ');
  return [line(columns), ...rows.map(line)].join('\n');
}

module.exports = { runTrustBackfill, runTrustVerify, classifyScope, patternOf, REASONS, PATTERNS, formatTable };

if (require.main === module) {
  (async () => {
    require('dotenv').config({ path: path.join(__dirname, '../.env') });
    const args = process.argv.slice(2);
    const dryRun = args.includes('--dry-run');
    const apply = args.includes('--apply');
    const verify = args.includes('--verify');
    const arg = (name, fallback) => { const found = args.find(a => a.startsWith(`${name}=`)); return found ? found.slice(name.length + 1) : fallback; };
    const out = arg('--out', null);
    const batch = Number(arg('--batch', '500')) || 500;
    const sampleLimit = Number(arg('--sample', '20')) || 20;
    const { createDatabaseAdapter } = require('../adapters');
    const adapter = createDatabaseAdapter();
    if (typeof adapter.connect === 'function') await adapter.connect();
    if (!adapter.pool) throw new Error('trustrank-v2-migrate requires a PostgreSQL adapter');
    try {
      if (verify) {
        const report = await runTrustVerify(adapter, { sampleUsers: Number(arg('--users', '50')) || 50 });
        console.log(JSON.stringify(report, null, 2));
        if (!report.ok) process.exitCode = 1;
      } else {
        const mode = apply && !dryRun ? 'apply' : 'dry-run';
        const summary = await runTrustBackfill(adapter, { mode, batch, sampleLimit, progress: (i, total) => console.error(`[trustrank-v2-migrate] ${i}/${total}`) });
        console.log(formatTable(summary));
        console.log(JSON.stringify({ totals: summary.totals, applied: summary.applied }, null, 2));
        if (out) fs.writeFileSync(out, JSON.stringify(summary, null, 2));
      }
    } finally {
      if (typeof adapter.disconnect === 'function') await adapter.disconnect();
    }
    process.exit(process.exitCode || 0);
  })().catch(error => { console.error('[trustrank-v2-migrate] failed:', error); process.exit(1); });
}
