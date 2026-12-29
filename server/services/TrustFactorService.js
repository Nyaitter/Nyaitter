'use strict';

// TrustRank v2 のサービス層。
// Phase 0〜1 では v1 の書き込み・読み取りを正とし、その成功後に shadow で v2 台帳を更新する。
// v2 側の失敗は v1 の本番挙動に影響させない（ログのみ）。

const config = require('../config');
const policy = config.reputation;
const trustV2 = require('../utils/trustRankingV2');
const { normalizeTrustFactors, resolvePolicy } = require('../adapters/database/trustV2');
const { isImposter, getImposterMetadata } = require('./ImposterService');

const TRUST_SCOPE_SIGNATURE_MAX = 5000;

function shadowEnabled() {
  return Boolean(policy?.v2?.shadow);
}

// 正規化済み factors が前回と同じなら台帳の置換そのものを省く。
// 置換 API が直接呼ばれた場合はアダプタ側でこの署名を消す。
function scopeSignatures(db) {
  if (!db._trustScopeSignatures) db._trustScopeSignatures = new Map();
  return db._trustScopeSignatures;
}

function trustScopeSignature(scope, payload) {
  const cfg = resolvePolicy(payload?.policy);
  const factors = normalizeTrustFactors(scope, payload?.factors || [], cfg);
  return JSON.stringify([
    payload?.today || '',
    factors.map(f => [
      f.userId, f.axis, f.category, f.kind, f.points, f.occurredAt, f.occurredDay, f.expiresAt,
      f.visibility, f.sourceType, f.sourceId, f.sourceKey, f.reason, f.metadata,
    ]),
  ]);
}

function rememberScopeSignature(db, scope, signature) {
  const signatures = scopeSignatures(db);
  if (signatures.size >= TRUST_SCOPE_SIGNATURE_MAX && !signatures.has(scope)) {
    const oldest = signatures.keys().next().value;
    if (oldest !== undefined) signatures.delete(oldest);
  }
  signatures.set(scope, signature);
}

function supportsTrustV2(db) {
  return Boolean(db)
    && typeof db.replaceTrustScope === 'function'
    && typeof db.getTrustGraphSnapshot === 'function'
    && typeof db.getTrustV2RankStates === 'function'
    && typeof db.getUsersByIds === 'function'
    && typeof db.listTrustV2FactorsByCategory === 'function';
}

async function shadowReplaceScope(db, scope, payload) {
  if (!shadowEnabled() || typeof db?.replaceTrustScope !== 'function') return { ok: false, skipped: false, result: null };
  try {
    const signature = trustScopeSignature(scope, payload);
    const signatures = scopeSignatures(db);
    if (signatures.get(scope) === signature) return { ok: true, skipped: true, result: null };
    const result = await db.replaceTrustScope(scope, payload);
    rememberScopeSignature(db, scope, signature);
    return { ok: true, skipped: false, result };
  } catch (error) {
    console.warn(`[trustv2-shadow] ${scope}:`, error.message);
    return { ok: false, skipped: false, result: null };
  }
}

// ---------- 投稿反応（§3.5） ----------

const REACTOR_TRUST_SPAN = 50;

function reactorWeightV2(user, trustScore, rules) {
  const ageDays = (Date.now() - new Date(user.created_at || user.createdAt).getTime()) / 86400000;
  if (!Number.isFinite(ageDays)) return 0;
  const ageFactor = rules.minAgeDays > 0 ? Math.min(1, Math.max(0, ageDays) / rules.minAgeDays) : 1;
  const trustFactor = Math.min(1, Math.max(0.25, 1 + (Number(trustScore || 0) - rules.minTrust) / REACTOR_TRUST_SPAN));
  return ageFactor * trustFactor;
}

async function positivePostEvidenceV2(db, authorId, ids) {
  const wanted = [...new Set([...ids.map(Number), Number(authorId)])];
  const imposterUsersPromise = typeof db.getImpostersRelatedToUserIds === 'function'
    ? db.getImpostersRelatedToUserIds(wanted)
    : (typeof db.getImposterUsers === 'function' ? db.getImposterUsers() : []);
  const [imposterUsers, users, snapshot, states] = await Promise.all([
    imposterUsersPromise, db.getUsersByIds(wanted), db.getTrustGraphSnapshot(wanted), db.getTrustV2RankStates(wanted),
  ]);
  const byId = new Map((users || []).filter(Boolean).map(u => [Number(u.id), u]));
  const author = byId.get(Number(authorId));
  const blocks = [];
  for (const uid of wanted) {
    const user = byId.get(uid);
    for (const blocked of (user?.block || []).map(Number)) blocks.push([uid, blocked]);
  }
  const imposterGroups = [];
  for (const user of imposterUsers || []) {
    const metadata = getImposterMetadata(user);
    if (!metadata) continue;
    const members = [...new Set([Number(user.id), Number(metadata.parent_id), ...(metadata.members || []).map(m => Number(m.user_id))].filter(id => wanted.includes(id)))];
    if (members.length > 1) imposterGroups.push(members);
  }
  const reactors = [];
  for (const uid of ids.map(Number)) {
    const user = byId.get(uid);
    if (!user || user.freeze || isImposter(user)) continue;
    const state = states[uid];
    if (state?.banned || state?.rank === 'Banned') continue;
    if ((user.block || []).map(Number).includes(Number(authorId)) || (author?.block || []).map(Number).includes(uid)) continue;
    const weight = reactorWeightV2(user, state?.trustScore || 0, policy.positivePost);
    if (weight > 0) reactors.push({ userId: uid, weight });
  }
  return trustV2.computeReactorEvidenceV2({
    authorId: Number(authorId), reactors,
    relations: { follows: snapshot.follows || [], memberships: snapshot.memberships || [], blocks, imposterGroups },
    bridging: policy.v2.bridging,
  });
}

async function computePostTrustV2(db, postId, preloaded = {}) {
  const [post, notes] = preloaded.post !== undefined
    ? [preloaded.post, preloaded.notes || []]
    : await Promise.all([db.getPostById(postId), db.listNotesByPost(postId)]);
  if (!post) return null;
  const authorId = Number(post.userId ?? post.user_id);
  const createdAt = post.createdAt || post.created_at;
  const day = trustV2.todayUtc(new Date(createdAt || Date.now()));
  let positive = 0;
  if (!post.lock && !post.groupId && !post.group_id && !(post.scheduledAt ?? post.scheduled_at)) {
    const ids = Array.isArray(preloaded.reactorIds)
      ? preloaded.reactorIds.map(Number).filter(uid => uid !== authorId)
      : (await db.listPositivePostUsers(postId, policy.notes.maxRatings)).map(Number).filter(uid => uid !== authorId);
    if (ids.length) {
      const evidence = await positivePostEvidenceV2(db, authorId, ids);
      positive = trustV2.postAward(evidence, policy.v2.postAward);
    }
  }
  const penalty = notes.some(n => n.status === 'public') ? (policy.penalties.publicNote ?? -3) : 0;
  return {
    authorId, day,
    createdAt: createdAt ? new Date(createdAt).toISOString() : `${day}T00:00:00.000Z`,
    positive, penalty,
  };
}

async function shadowPostTrust(db, postId, preloaded = {}) {
  if (!shadowEnabled() || !supportsTrustV2(db)) return null;
  try {
    const computed = await computePostTrustV2(db, postId, preloaded);
    const reactionScope = `post-trust:${postId}`;
    const penaltyScope = `post-trust-penalty:${postId}`;
    if (!computed) {
      await shadowReplaceScope(db, reactionScope, { factors: [] });
      await shadowReplaceScope(db, penaltyScope, { factors: [] });
      return null;
    }
    const reactions = computed.positive > 0 ? [{
      userId: computed.authorId, axis: 'trust', category: 'post_reactions', points: computed.positive,
      occurredAt: computed.createdAt, occurredDay: computed.day,
      sourceType: 'post', sourceId: Number(postId), sourceKey: `post_reactions:${postId}`,
    }] : [];
    const reactionResult = await shadowReplaceScope(db, reactionScope, { factors: reactions });
    const penalty = computed.penalty < 0 ? [{
      userId: computed.authorId, axis: 'trust', category: 'post_trust_penalty', points: computed.penalty,
      occurredAt: computed.createdAt, occurredDay: computed.day,
      sourceType: 'post', sourceId: Number(postId), sourceKey: `post_trust_penalty:${postId}`,
    }] : [];
    await shadowReplaceScope(db, penaltyScope, { factors: penalty });
    return reactionResult.result?.ranks ? { ranks: reactionResult.result.ranks } : null;
  } catch (error) {
    console.warn('[trustv2-shadow] post', postId, error.message);
    return null;
  }
}

async function shadowClearPostScopes(db, postId) {
  if (!shadowEnabled() || typeof db?.replaceTrustScope !== 'function') return;
  await shadowReplaceScope(db, `post-trust:${postId}`, { factors: [] });
  await shadowReplaceScope(db, `post-trust-penalty:${postId}`, { factors: [] });
}

// ---------- コミュニティノート（§3.6） ----------

async function noteRejectionR30(db, note) {
  if (typeof db.listTrustV2FactorsByCategory !== 'function') return 0;
  const day = trustV2.todayUtc(new Date(note.createdAt));
  const fromDay = trustV2.addDays(day, -policy.v2.note.rejectedWindowDays);
  const rows = await db.listTrustV2FactorsByCategory(Number(note.userId), 'note_rejected', {
    fromDay, toDay: day, excludeScope: `note:${Number(note.id)}`, limit: 500,
  });
  return (rows || []).filter(row => row.occurredDay > fromDay && row.occurredDay <= day).length;
}

async function buildNoteWriterFactorV2({ db, note, status, basisRank, basisRankV2, count, ratio, weighted }) {
  const noteId = Number(note.id);
  const createdAt = new Date(note.createdAt).toISOString();
  const day = createdAt.slice(0, 10);
  if (status === 'public') {
    const independent = count >= policy.notes.minPublicSample && ratio >= policy.notes.publicRatio && weighted >= policy.notes.publicRatio;
    if (!independent) return null;
    const basis = basisRankV2 || basisRank || 'Neutral';
    const bonus = policy.trust[basis]?.publicBonus ?? 0;
    return {
      userId: Number(note.userId), axis: 'trust', category: 'note_public', kind: 'award', points: 2 + bonus,
      occurredAt: createdAt, occurredDay: day, sourceType: 'note', sourceId: noteId, sourceKey: 'writer',
      metadata: { noteId, independentWriter: true, basisRank: basis },
    };
  }
  if (status === 'rejected') {
    const r30 = await noteRejectionR30(db, note);
    const points = trustV2.noteRejectedPoints({ r30, weightedRatio: weighted, policy });
    if (!Number.isFinite(points) || points === 0) return null;
    return {
      userId: Number(note.userId), axis: 'trust', category: 'note_rejected', kind: 'penalty', points,
      occurredAt: createdAt, occurredDay: day, sourceType: 'note', sourceId: noteId, sourceKey: 'rejected',
      metadata: { noteId, noteCreatedAt: createdAt, weightedRatio: Number(weighted) || 0, r30, voteCount: Number(count) || 0 },
    };
  }
  return null;
}

async function syncReviewerOutcomeShadow(db, { userId, authorId, day }) {
  const scope = `reviewer-outcome:${Number(userId)}:${Number(authorId)}:${day}`;
  const claim = typeof db.getReviewerOutcomeClaim === 'function' ? await db.getReviewerOutcomeClaim(userId, authorId, day) : null;
  if (!claim || typeof db.getReputationEvidence !== 'function') {
    await shadowReplaceScope(db, scope, { factors: [] });
    return;
  }
  const evidence = await db.getReputationEvidence(Number(userId), scope);
  const event = (evidence || []).find(e => e.scope === scope && (e.event_key === 'outcome' || e.key === 'outcome'));
  if (!event) {
    await shadowReplaceScope(db, scope, { factors: [] });
    return;
  }
  let metadata = event.metadata;
  if (typeof metadata === 'string') { try { metadata = JSON.parse(metadata); } catch (_) { metadata = {}; } }
  metadata ||= {};
  const amount = Number(event.amount);
  const correct = amount > 0;
  const storedWeight = Number(metadata.wd);
  const weight = Number.isFinite(storedWeight) && storedWeight > 0 ? Math.min(1, Math.max(0.25, storedWeight)) : Math.min(1, Math.abs(amount) || 1);
  const occurredDay = event.day;
  const occurredAt = metadata.ratedAt && Number.isFinite(Date.parse(metadata.ratedAt)) ? new Date(metadata.ratedAt).toISOString() : `${occurredDay}T00:00:00.000Z`;
  await shadowReplaceScope(db, scope, {
    factors: [{
      userId: Number(userId), axis: 'trust', category: correct ? 'note_vote_correct' : 'note_vote_wrong',
      kind: correct ? 'award' : 'penalty', points: correct ? weight : -weight,
      occurredAt, occurredDay, sourceType: 'note', sourceId: Number(claim), sourceKey: 'outcome',
      metadata: { noteId: Number(claim), authorId: Number(authorId), day: occurredDay, ratedAt: occurredAt },
    }],
  });
}

async function shadowNoteEvaluation(db, { note, status, basisRank, count, ratio, weighted, reviewerGroups = [], priorGroups = [] }) {
  if (!shadowEnabled() || !supportsTrustV2(db)) return;
  try {
    const noteId = Number(note.id);
    const states = typeof db.getTrustV2RankStates === 'function' ? await db.getTrustV2RankStates([note.userId]) : {};
    const basisRankV2 = states[Number(note.userId)]?.rank || null;
    const factor = await buildNoteWriterFactorV2({
      db, note, status, basisRank, basisRankV2,
      count: Number(count) || 0, ratio: Number(ratio) || 0, weighted: Number(weighted) || 0,
    });
    await shadowReplaceScope(db, `note:${noteId}`, { factors: factor ? [factor] : [] });
    const groups = new Map();
    for (const g of [...reviewerGroups, ...priorGroups]) {
      if (!g) continue;
      groups.set(`${Number(g.userId)}:${Number(g.authorId)}:${g.day}`, { userId: Number(g.userId), authorId: Number(g.authorId), day: g.day });
    }
    for (const group of groups.values()) await syncReviewerOutcomeShadow(db, group);
  } catch (error) {
    console.warn('[trustv2-shadow] note', note?.id, error.message);
  }
}

// ノート削除（管理者削除・却下保留）。retainedRejected が true なら v1 と同じく却下要因を残す。
async function shadowNoteDeleted(db, { note, retainedRejected, priorGroups = [] }) {
  if (!shadowEnabled() || !supportsTrustV2(db)) return;
  try {
    const noteId = Number(note.id);
    let factor = null;
    if (retainedRejected) {
      const r30 = await noteRejectionR30(db, note);
      const points = trustV2.noteRejectedPoints({ r30, weightedRatio: 0, policy });
      const createdAt = new Date(note.createdAt).toISOString();
      factor = {
        userId: Number(note.userId), axis: 'trust', category: 'note_rejected', kind: 'penalty', points,
        occurredAt: createdAt, occurredDay: createdAt.slice(0, 10),
        sourceType: 'note', sourceId: noteId, sourceKey: 'rejected',
        metadata: { noteId, noteCreatedAt: createdAt, r30, snapshot: true },
      };
    }
    await shadowReplaceScope(db, `note:${noteId}`, { factors: factor ? [factor] : [] });
    for (const group of priorGroups) await syncReviewerOutcomeShadow(db, group);
  } catch (error) {
    console.warn('[trustv2-shadow] note delete', note?.id, error.message);
  }
}

// 管理者によるノート実績取消: 元の判定を台帳から取り除く（負の要因は明示取消でのみ消える）。
async function shadowNoteRetraction(db, { noteId, userId, reason }) {
  if (!shadowEnabled() || !supportsTrustV2(db)) return;
  try {
    const scope = `note:${Number(noteId)}`;
    const rows = typeof db.listTrustV2Factors === 'function'
      ? await db.listTrustV2Factors(Number(userId), { category: 'note_rejected', limit: 50 })
      : [];
    const target = (rows || []).find(r => r.sourceScope === scope);
    await shadowReplaceScope(db, scope, { factors: [] });
    if (target) {
      const today = trustV2.todayUtc();
      await shadowReplaceScope(db, `note-retraction:${Number(noteId)}`, {
        factors: [{
          userId: Number(userId), axis: 'trust', category: 'retraction', kind: 'reversal',
          points: Math.min(200, Math.max(-200, -Number(target.points) || 0.01)), occurredAt: new Date().toISOString(),
          occurredDay: today, sourceType: 'note', sourceId: Number(noteId), sourceKey: 'retraction',
          metadata: { noteId: Number(noteId), sourceScope: scope },
        }],
      });
    } else {
      await shadowReplaceScope(db, `note-retraction:${Number(noteId)}`, { factors: [] });
    }
  } catch (error) {
    console.warn('[trustv2-shadow] note retraction', noteId, error.message);
  }
}

// ---------- 通報（risk 軸） ----------

async function shadowReport(db, reportId, options = {}) {
  if (!shadowEnabled() || !supportsTrustV2(db)) return;
  try {
    const { reportBasis } = require('../adapters/database/reportReputation');
    const report = await db.getModerationReportById(Number(reportId));
    if (!report) return;
    const basis = reportBasis(report);
    const resolution = basis.resolution || {};
    const snapshot = report.target_snapshot ?? report.targetSnapshot;
    const target = typeof snapshot === 'string' ? JSON.parse(snapshot || '{}') : (snapshot || {});
    const subjectId = Number(target.subjectUser?.id ?? target.user?.id ?? (basis.targetKind === 'user' ? basis.targetId : null));
    const retracted = Boolean(options.retract || resolution.trustRetraction);
    const occurredAt = new Date(report.created_at ?? report.createdAt ?? Date.now()).toISOString();
    const occurredDay = occurredAt.slice(0, 10);
    const reportScope = basis.postId
      ? `moderation-post:${basis.postId}:report:${basis.id}`
      : `moderation-user:${subjectId}:report:${basis.id}`;
    if (subjectId > 0 && !retracted && resolution.actionTaken === true) {
      await shadowReplaceScope(db, reportScope, {
        factors: [{
          userId: subjectId, axis: 'risk', category: 'report_approved', kind: 'award',
          points: policy.v2.risk.reportApproved, occurredAt, occurredDay,
          visibility: 'coarse', sourceType: 'report', sourceId: basis.id, sourceKey: `report:${basis.id}`,
          metadata: { reportId: basis.id },
        }],
      });
    } else {
      await shadowReplaceScope(db, reportScope, { factors: [] });
    }
    // 虚偽通報（3 件目以降の異なる対象ごとに 1 件）
    const reporterId = Number(basis.reporterId);
    if (reporterId > 0 && typeof db.getModerationReportsForReporter === 'function') {
      const reports = await db.getModerationReportsForReporter(reporterId);
      const seenTargets = new Set();
      let distinct = 0;
      const qualified = new Map();
      const nowDay = trustV2.todayUtc();
      for (const row of reports) {
        const res = row.resolution || {};
        const evidence = String(res.evidence ?? '').trim();
        const isFalse = res.falseReport === true && evidence.length >= 10 && !res.trustRetraction;
        if (!isFalse) continue;
        const key = `${row.targetKind}:${row.targetId}`;
        if (seenTargets.has(key)) continue;
        seenTargets.add(key);
        distinct += 1;
        if (distinct >= policy.v2.risk.falseReportFrom) {
          qualified.set(Number(row.id), {
            userId: reporterId, axis: 'risk', category: 'false_report', kind: 'award',
            points: policy.v2.risk.falseReportEach, occurredAt: row.createdAt, occurredDay: new Date(row.createdAt).toISOString().slice(0, 10),
            visibility: 'coarse', sourceType: 'report', sourceId: Number(row.id), sourceKey: `false_report:${row.id}`,
            metadata: { reportId: Number(row.id), distinctOrder: distinct },
          });
        }
      }
      if (options.retract) {
        // 取り消された報告は虚偽通報の件数からも外れる
        const cleared = new Set([Number(reportId), ...reports.map(r => Number(r.id))]);
        for (const id of cleared) if (!qualified.has(id)) await shadowReplaceScope(db, `false-report:${id}`, { factors: [] });
      }
      for (const [id, factor] of qualified) await shadowReplaceScope(db, `false-report:${id}`, { factors: [factor] });
      for (const row of reports) if (!qualified.has(Number(row.id))) await shadowReplaceScope(db, `false-report:${Number(row.id)}`, { factors: [] });
      void nowDay;
    }
  } catch (error) {
    console.warn('[trustv2-shadow] report', reportId, error.message);
  }
}

// ---------- 運営操作 ----------

async function shadowManualBan(db, userId, banned, metadata = {}) {
  if (!shadowEnabled() || !supportsTrustV2(db)) return;
  try {
    const scope = `manual-ban:${Number(userId)}`;
    const today = trustV2.todayUtc();
    const factors = banned ? [{
      userId: Number(userId), axis: 'risk', category: 'manual_ban', kind: 'award',
      points: policy.v2.risk.manualBan, occurredAt: new Date().toISOString(), occurredDay: today,
      visibility: 'coarse', sourceType: 'user', sourceId: Number(userId), sourceKey: 'ban',
      metadata: { adminId: metadata.adminId, reason: metadata.reason },
    }] : [];
    await shadowReplaceScope(db, scope, { factors });
  } catch (error) {
    console.warn('[trustv2-shadow] manual ban', userId, error.message);
  }
}

async function shadowOperatorAdjustment(db, userId, targetScore, metadata = {}) {
  if (!shadowEnabled() || !supportsTrustV2(db)) return;
  try {
    const uid = Number(userId);
    const state = typeof db.getTrustV2State === 'function' ? await db.getTrustV2State(uid) : null;
    const today = trustV2.todayUtc();
    const current = trustV2.stateToday(state?.axes?.trust, today, policy.v2.tauDays.trust);
    // 置き換え対象の旧い運営調整を除いた値からの不足分を求める。
    const opCategory = (state?.categories || []).find(c => c.axis === 'trust' && c.category === 'operator_adjustment');
    const priorAdjustment = opCategory ? trustV2.stateToday({ value: opCategory.value, asOfDay: opCategory.asOfDay }, today, policy.v2.tauDays.trust) : 0;
    const shortfall = Math.round((Number(targetScore) - (current - priorAdjustment)) * 100) / 100;
    const scope = `operator-trust-rank:${uid}`;
    const factors = [];
    if (Math.abs(shortfall) >= 0.005) {
      let remaining = shortfall;
      let index = 0;
      while (Math.abs(remaining) > 200) {
        const amount = Math.sign(remaining) * 200;
        factors.push({
          userId: uid, axis: 'trust', category: 'operator_adjustment', kind: amount > 0 ? 'award' : 'penalty',
          points: amount, occurredAt: new Date().toISOString(), occurredDay: today,
          sourceType: 'operator', sourceId: uid, sourceKey: `adjust:${index++}`,
          metadata: { ...metadata, fromScore: current, toScore: Number(targetScore) },
        });
        remaining -= amount;
      }
      if (Math.abs(remaining) >= 0.005) {
        factors.push({
          userId: uid, axis: 'trust', category: 'operator_adjustment', kind: remaining > 0 ? 'award' : 'penalty',
          points: Math.round(remaining * 100) / 100, occurredAt: new Date().toISOString(), occurredDay: today,
          sourceType: 'operator', sourceId: uid, sourceKey: `adjust:${index}`,
          metadata: { ...metadata, fromScore: current, toScore: Number(targetScore) },
        });
      }
    }
    await shadowReplaceScope(db, scope, { factors });
  } catch (error) {
    console.warn('[trustv2-shadow] operator adjustment', userId, error.message);
  }
}

// ---------- 透明ビュー API ----------

function httpError(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

async function readStatusSnapshot(db, userId) {
  const today = trustV2.todayUtc();
  const state = typeof db.getTrustV2State === 'function'
    ? await db.getTrustV2State(Number(userId))
    : null;
  return { state: state || { axes: {}, categories: [], rank: null, version: 0 }, today };
}

async function getSummary(db, userId) {
  const snapshot = await readStatusSnapshot(db, userId);
  return trustV2.buildSummaryView({ ...snapshot, policy });
}

function statusReputationFromSnapshot(snapshot) {
  const summary = trustV2.buildSummaryView({ ...snapshot, policy });
  return {
    trust: {
      score: summary.trust.score, rank: summary.trust.rank,
      nextRank: summary.trust.nextRank, nextAt: summary.trust.nextAt,
      decayTauDays: policy.v2.tauDays.trust,
    },
    risk: {
      score: summary.risk.score, level: summary.risk.level, label: summary.risk.label,
      ceilingRank: summary.risk.ceilingRank,
    },
    asOfDay: summary.asOfDay,
    version: summary.version,
  };
}

async function getFactorsPage(db, userId, query = {}) {
  const axis = query.axis == null || query.axis === '' ? null : String(query.axis);
  if (axis && axis !== 'trust' && axis !== 'risk') throw httpError('axis は trust または risk を指定してください');
  const category = query.category == null || query.category === '' ? null : String(query.category);
  if (category && !/^[a-z_]{1,40}$/.test(category)) throw httpError('category の指定が正しくありません');
  const limitRaw = query.limit == null || query.limit === '' ? 20 : Number(query.limit);
  if (!Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > 50) throw httpError('limit は 1〜50 で指定してください');
  let cursor = null;
  if (query.cursor != null && query.cursor !== '') {
    cursor = trustV2.cursorDecode(String(query.cursor));
    if (!cursor) throw httpError('cursor の指定が正しくありません');
  }
  if (typeof db.listTrustV2Factors !== 'function') return { items: [], nextCursor: null, hasMore: false };
  const rows = await db.listTrustV2Factors(Number(userId), {
    axis, category, limit: limitRaw, cursorDay: cursor?.day ?? null, cursorId: cursor?.id ?? null,
  });
  const hasMore = rows.length > limitRaw;
  const page = rows.slice(0, limitRaw);
  const today = trustV2.todayUtc();
  const items = page.map(row => trustV2.buildFactorItem(row, today, policy));
  const last = page[page.length - 1];
  return {
    items,
    nextCursor: hasMore && last ? trustV2.cursorEncode(last.occurredDay, last.id) : null,
    hasMore,
  };
}

async function ratingWeightFor(db, raterRank, userId) {
  const base = policy.trust[raterRank].ratingWeight;
  if (!policy.v2.observed || typeof db?.getTrustV2State !== 'function') return base;
  try {
    const state = await db.getTrustV2State(Number(userId));
    const rawSum = (axis, category) => Number((state.categories || []).find(c => c.axis === axis && c.category === category)?.rawSum || 0);
    return trustV2.ratingWeightWithAccuracy({
      rankWeight: base, correctSum: rawSum('trust', 'note_vote_correct'), wrongSum: Math.abs(rawSum('trust', 'note_vote_wrong')),
      noteConfig: policy.v2.note, maxWeight: policy.notes.maxWeight,
    });
  } catch (error) {
    console.warn('[trustv2] rating weight:', error.message);
    return base;
  }
}

async function archiveExpired(db, options = {}) {
  if (typeof db?.archiveTrustV2Expired !== 'function') return { archived: 0, extended: 0 };
  return db.archiveTrustV2Expired({ today: options.today || trustV2.todayUtc(), limit: options.limit || 1000, policy });
}

async function rebuildTrustState(db, userId, options = {}) {
  if (typeof db?.rebuildTrustV2State !== 'function') throw new Error('rebuildTrustV2State is not supported');
  return db.rebuildTrustV2State(Number(userId), { today: options.today || trustV2.todayUtc(), policy });
}

module.exports = {
  shadowEnabled, supportsTrustV2, shadowReplaceScope, positivePostEvidenceV2, computePostTrustV2,
  shadowPostTrust, shadowClearPostScopes, noteRejectionR30, buildNoteWriterFactorV2,
  syncReviewerOutcomeShadow, shadowNoteEvaluation, shadowNoteDeleted, shadowNoteRetraction,
  shadowReport, shadowManualBan, shadowOperatorAdjustment, ratingWeightFor, getSummary,
  readStatusSnapshot, statusReputationFromSnapshot, getFactorsPage, archiveExpired, rebuildTrustState,
};
