'use strict';

// TrustRank v2 の台帳・状態の読み書き（Postgres / InMemory / D1 Worker）。
// 数式は utils/trustRankingV2.js の純関数に寄せ、3 実装で同じ計算結果になるようにする。

const {
  isValidDay, addDays, applyDeltas, stateToday, computeRankV2, catalogFor, factorKindFor, todayUtc,
  buildV2Profile, buildV2ProfileFromRank,
} = require('../../utils/trustRankingV2');

function resolvePolicy(override) {
  if (override) return override;
  try { return require('../../config').reputation; } catch (_) { return require('../../utils/reputationPolicy').buildPolicy(); }
}

// TRUSTRANK_MODE=v2 のときだけ、読み取りを v2 台帳（trust_rank_state / trust_axis_state）へ切り替える。
function v2ReadEnabled(policyOverride = null) {
  try { return Boolean(resolvePolicy(policyOverride)?.v2?.enabled); } catch (_) { return false; }
}

// 1 人分の v2 プロフィール（v1 の getReputationProfile と同じ形）。台帳に記録が無ければ null。
function v2ProfileFromState(state, options = {}) {
  if (!state || (!state.rank && !state.axes?.trust && !state.axes?.risk)) return null;
  return buildV2Profile(state, { today: options.today || todayUtc(), policy: resolvePolicy(options.policy) });
}


function normalizeTrustFactor(input, { scope, policy, today }) {
  const cfg = resolvePolicy(policy);
  const userId = Number(input?.userId);
  if (!Number.isSafeInteger(userId) || userId <= 0) throw new Error('Invalid trust factor userId');
  const axis = input.axis;
  if (axis !== 'trust' && axis !== 'risk') throw new Error('Invalid trust factor axis');
  const category = String(input.category || '');
  if (!/^[a-z][a-z0-9_]{0,39}$/.test(category)) throw new Error('Invalid trust factor category');
  const points = Number(input.points);
  if (!Number.isFinite(points) || points === 0 || Math.abs(points) > 200) throw new Error('Invalid trust factor points');
  const occurredDay = input.occurredDay || (input.occurredAt ? new Date(input.occurredAt).toISOString().slice(0, 10) : null);
  if (!isValidDay(occurredDay)) throw new Error('Invalid trust factor occurredDay');
  let occurredAt;
  if (input.occurredAt && Number.isFinite(Date.parse(input.occurredAt))) occurredAt = new Date(input.occurredAt).toISOString();
  else occurredAt = `${occurredDay}T00:00:00.000Z`;
  const catalog = catalogFor(category);
  const kind = input.kind && ['award', 'penalty', 'reversal', 'baseline'].includes(input.kind)
    ? input.kind : factorKindFor(category, points);
  const visibility = input.visibility && ['detail', 'coarse', 'hidden'].includes(input.visibility)
    ? input.visibility : (catalog?.visibility || 'detail');
  const expiresAt = axis === 'trust'
    ? (input.expiresAt === null ? null : (isValidDay(input.expiresAt) ? input.expiresAt : addDays(occurredDay, cfg.v2.archiveAfterDays)))
    : (isValidDay(input.expiresAt) ? input.expiresAt : null);
  const sourceType = String(input.sourceType || 'system').slice(0, 40);
  const rawSourceId = input.sourceId ?? null;
  const sourceId = rawSourceId != null && Number.isSafeInteger(Number(rawSourceId)) && Number(rawSourceId) > 0 ? Number(rawSourceId) : null;
  const sourceKey = String(input.sourceKey || `${category}:${occurredDay}`).slice(0, 120);
  const reason = input.reason == null ? null : String(input.reason).slice(0, 200);
  const metadata = input.metadata && typeof input.metadata === 'object' && !Array.isArray(input.metadata) ? input.metadata : {};
  return {
    userId, axis, category, kind, points, occurredAt, occurredDay, expiresAt,
    visibility, sourceType, sourceId, sourceScope: scope, sourceKey, reason,
    metadata, status: 'active', expiresAtProvided: input.expiresAt !== undefined,
  };
}

function normalizeTrustFactors(scope, factors, policy) {
  const today = todayUtc();
  const list = (Array.isArray(factors) ? factors : []).map(f => normalizeTrustFactor(f, { scope, policy, today }));
  const seen = new Set();
  for (const f of list) {
    if (seen.has(f.sourceKey)) throw new Error(`Duplicate trust factor source_key: ${f.sourceKey}`);
    seen.add(f.sourceKey);
  }
  return list;
}

function factorFromRow(row) {
  return {
    id: row.id == null ? null : Number(row.id),
    userId: Number(row.user_id ?? row.userId),
    axis: row.axis,
    category: row.category,
    kind: row.kind,
    points: Number(row.points),
    occurredDay: row.occurred_day ?? row.occurredDay,
    occurredAt: row.occurred_at ?? row.occurredAt,
    expiresAt: row.expires_at ?? row.expiresAt ?? null,
    status: row.status || 'active',
  };
}

// 1 scope の置き換えで生じる状態差分と再計算結果を求める純関数。
// oldFactors は status='active' の旧行、newFactors は正規化済みの新行。
function planTrustScopeReplacement({
  oldFactors = [], newFactors = [], axisStates = [], categoryStates = [], rankStates = [],
  manualBanCounts = {}, policy, today = todayUtc(),
}) {
  const cfg = resolvePolicy(policy);
  const tauFor = axis => (axis === 'risk' ? cfg.v2.tauDays.risk : cfg.v2.tauDays.trust);
  const axisByKey = new Map((axisStates || []).map(s => [`${Number(s.userId)}:${s.axis}`, s]));
  const catByKey = new Map((categoryStates || []).map(s => [`${Number(s.userId)}:${s.axis}:${s.category}`, s]));
  const rankByUser = new Map((rankStates || []).map(s => [Number(s.userId), s]));
  const cats = new Map();
  const ensureCat = (userId, axis, category) => {
    const key = `${userId}:${axis}:${category}`;
    if (!cats.has(key)) cats.set(key, { userId, axis, category, deltas: [], countDelta: 0 });
    return cats.get(key);
  };
  for (const f of oldFactors) {
    if (f.status && f.status !== 'active') continue;
    const entry = ensureCat(Number(f.userId), f.axis, f.category);
    entry.deltas.push({ points: -Number(f.points), day: f.occurredDay });
    entry.countDelta -= 1;
  }
  for (const f of newFactors) {
    const entry = ensureCat(Number(f.userId), f.axis, f.category);
    entry.deltas.push({ points: Number(f.points), day: f.occurredDay });
    entry.countDelta += 1;
  }
  const categoryUpserts = [];
  const axisDeltas = new Map(); // `${userId}:${axis}` -> { deltas, countDelta }
  for (const entry of cats.values()) {
    const old = catByKey.get(`${entry.userId}:${entry.axis}:${entry.category}`) || null;
    let next = applyDeltas(old ? { value: old.value, rawSum: old.rawSum, asOfDay: old.asOfDay, activeCount: Number(old.activeCount || 0) } : { value: 0, rawSum: 0, asOfDay: null, activeCount: 0 }, entry.deltas, tauFor(entry.axis), today);
    if (!next) {
      if (entry.countDelta === 0) continue;
      next = old ? { value: old.value, rawSum: old.rawSum, asOfDay: old.asOfDay, activeCount: Number(old.activeCount || 0) } : { value: 0, rawSum: 0, asOfDay: today, activeCount: 0 };
    }
    next.activeCount = Math.max(0, Number(old?.activeCount || 0) + entry.countDelta);
    categoryUpserts.push({ userId: entry.userId, axis: entry.axis, category: entry.category, ...next });
    const axisKey = `${entry.userId}:${entry.axis}`;
    if (!axisDeltas.has(axisKey)) axisDeltas.set(axisKey, { userId: entry.userId, axis: entry.axis, deltas: [], countDelta: 0 });
    const bucket = axisDeltas.get(axisKey);
    bucket.deltas.push(...entry.deltas);
    bucket.countDelta += entry.countDelta;
  }
  const axisUpserts = [];
  const affectedUsers = new Set();
  for (const bucket of axisDeltas.values()) {
    const old = axisByKey.get(`${bucket.userId}:${bucket.axis}`) || null;
    let next = applyDeltas(old ? { value: old.value, rawSum: old.rawSum, asOfDay: old.asOfDay, activeCount: Number(old.activeCount || 0) } : { value: 0, rawSum: 0, asOfDay: null, activeCount: 0 }, bucket.deltas, tauFor(bucket.axis), today);
    if (!next) {
      if (bucket.countDelta === 0) continue;
      next = old ? { value: old.value, rawSum: old.rawSum, asOfDay: old.asOfDay, activeCount: Number(old.activeCount || 0) } : { value: 0, rawSum: 0, asOfDay: today, activeCount: 0 };
    }
    next.activeCount = Math.max(0, Number(old?.activeCount || 0) + bucket.countDelta);
    axisUpserts.push({ userId: bucket.userId, axis: bucket.axis, ...next, version: Number(old?.version || 0) + 1 });
    affectedUsers.add(bucket.userId);
  }
  // カテゴリだけ更新された場合は軸も必ず更新される（deltas 同一）ため affectedUsers は上で揃う。
  const axisAfter = new Map();
  for (const s of axisStates || []) axisAfter.set(`${Number(s.userId)}:${s.axis}`, s);
  for (const s of axisUpserts) axisAfter.set(`${s.userId}:${s.axis}`, s);
  const rankStateUpserts = [];
  const ranks = {};
  for (const uid of affectedUsers) {
    const trustState = axisAfter.get(`${uid}:trust`) || null;
    const riskState = axisAfter.get(`${uid}:risk`) || null;
    const trustScore = stateToday(trustState, today, cfg.v2.tauDays.trust);
    const riskScore = stateToday(riskState, today, cfg.v2.tauDays.risk);
    const prev = rankByUser.get(uid) || null;
    const banned = (manualBanCounts[uid] ?? (prev?.banned ? 1 : 0)) > 0;
    const computed = computeRankV2({ trustToday: trustScore, riskToday: riskScore, prevRank: prev?.trustRank ?? null, banned, policy: cfg });
    ranks[uid] = computed.rank;
    const changed = !prev
      || prev.trustRank !== computed.rank || prev.riskLevel !== computed.level || Boolean(prev.banned) !== banned
      || Math.abs(Number(prev.trustScore || 0) - trustScore) > 1e-9 || Math.abs(Number(prev.riskScore || 0) - riskScore) > 1e-9;
    if (changed) {
      rankStateUpserts.push({
        userId: uid, trustScore, trustRank: computed.rank, riskScore, riskLevel: computed.level,
        banned, version: Number(prev?.version || 0) + 1,
      });
    }
  }
  return { categoryUpserts, axisUpserts, rankStateUpserts, ranks };
}

// ---------- Postgres ----------

function stateFromPgRow(row) {
  return {
    value: Number(row.value || 0), rawSum: Number(row.raw_sum || 0), asOfDay: row.as_of_day,
    activeCount: Number(row.active_count || 0), version: row.version == null ? undefined : Number(row.version),
  };
}

function installPostgres(Adapter) {
  Adapter.prototype.getTrustGraphSnapshot = async function (ids) {
    const unique = [...new Set((ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (unique.length === 0) return { follows: [], memberships: [] };
    const [follows, memberships] = await Promise.all([
      this.pool.query('SELECT follower_id AS a, following_id AS b FROM follows WHERE follower_id = ANY($1::bigint[]) AND following_id = ANY($1::bigint[])', [unique]),
      this.pool.query("SELECT group_id, user_id FROM group_memberships WHERE user_id = ANY($1::bigint[]) AND status = 'active'", [unique]),
    ]);
    return {
      follows: follows.rows.map(r => [Number(r.a), Number(r.b)]),
      memberships: memberships.rows.map(r => [String(r.group_id), Number(r.user_id)]),
    };
  };

  Adapter.prototype.getTrustV2RankStates = async function (ids) {
    const unique = [...new Set((ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (unique.length === 0) return {};
    const { rows } = await this.pool.query('SELECT user_id, trust_score, trust_rank, risk_score, risk_level, banned FROM trust_rank_state WHERE user_id = ANY($1::bigint[])', [unique]);
    const result = {};
    for (const row of rows) {
      result[Number(row.user_id)] = {
        rank: row.trust_rank, trustScore: Number(row.trust_score), riskScore: Number(row.risk_score),
        riskLevel: row.risk_level, banned: Boolean(row.banned),
      };
    }
    return result;
  };

  // v2 読み替え用の一括プロフィール取得（timeline / profile のランク表示）。
  // trust_axis_state は今日時点に減衰させ、trust_rank_state は保存ランク（ヒステリシス・risk 上限の素）に使う。
  // ランク表示用の読み取りはタイムラインの直列化ごとに走るため、ユーザー単位で短い TTL を持たせ
  // （上限付き）、状態を書き換える経路では即座に捨てる。
  const TRUST_V2_PROFILE_CACHE_TTL_MS = 30 * 1000;
  const TRUST_V2_PROFILE_CACHE_MAX = 5000;
  Adapter.prototype.getTrustV2Profiles = async function (ids) {
    const unique = [...new Set((ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    const profiles = {};
    if (unique.length === 0) return profiles;
    const nowMs = Date.now();
    if (!this._trustV2ProfileCache) this._trustV2ProfileCache = new Map();
    const cache = this._trustV2ProfileCache;
    const missing = [];
    for (const uid of unique) {
      const entry = cache.get(uid);
      if (entry && entry.expiresAt > nowMs) {
        if (entry.profile) profiles[uid] = entry.profile;
      } else {
        missing.push(uid);
      }
    }
    if (missing.length === 0) return profiles;
    const cfg = resolvePolicy();
    const today = todayUtc();
    const [axisRows, rankRows] = await Promise.all([
      this.pool.query("SELECT user_id, axis, value, as_of_day::text AS as_of_day FROM trust_axis_state WHERE user_id = ANY($1::bigint[]) AND axis IN ('trust','risk')", [missing]),
      this.pool.query('SELECT user_id, trust_score, trust_rank, risk_score, risk_level, banned FROM trust_rank_state WHERE user_id = ANY($1::bigint[])', [missing]),
    ]);
    const states = new Map();
    for (const row of axisRows.rows) {
      const uid = Number(row.user_id);
      if (!states.has(uid)) states.set(uid, { axes: {}, rank: null });
      states.get(uid).axes[row.axis] = { value: Number(row.value), asOfDay: row.as_of_day };
    }
    for (const row of rankRows.rows) {
      const uid = Number(row.user_id);
      if (!states.has(uid)) states.set(uid, { axes: {}, rank: null });
      states.get(uid).rank = {
        trustScore: Number(row.trust_score), trustRank: row.trust_rank, riskScore: Number(row.risk_score),
        riskLevel: row.risk_level, banned: Boolean(row.banned),
      };
    }
    if (cache.size > TRUST_V2_PROFILE_CACHE_MAX) {
      for (const [key, entry] of cache) {
        if (entry.expiresAt <= nowMs) cache.delete(key);
      }
      if (cache.size > TRUST_V2_PROFILE_CACHE_MAX) cache.clear();
    }
    const expiresAt = nowMs + TRUST_V2_PROFILE_CACHE_TTL_MS;
    for (const uid of missing) {
      const state = states.get(uid);
      const profile = state ? v2ProfileFromState(state, { today, policy: cfg }) : null;
      if (profile) profiles[uid] = profile;
      cache.set(uid, { profile: profile || null, expiresAt });
    }
    return profiles;
  };

  Adapter.prototype.replaceTrustScope = async function (scope, payload = {}) {
    if (typeof scope !== 'string' || !scope || scope.length > 256) throw new Error('Invalid trust scope');
    const cfg = resolvePolicy(payload.policy);
    const today = payload.today || todayUtc();
    const factors = normalizeTrustFactors(scope, payload.factors || [], cfg);
    const result = await this._withTransaction(async (client) => {
      await client.query('INSERT INTO reputation_scopes(scope) VALUES($1) ON CONFLICT DO NOTHING', [scope]);
      await client.query('SELECT scope FROM reputation_scopes WHERE scope=$1 FOR UPDATE', [scope]);
      const oldRows = (await client.query('SELECT id, user_id, axis, category, kind, points, occurred_day::text AS occurred_day, status FROM trust_factors WHERE source_scope=$1 ORDER BY id', [scope])).rows;
      const oldActive = oldRows.filter(r => r.status === 'active').map(factorFromRow);
      const userIds = [...new Set([...oldActive.map(f => f.userId), ...factors.map(f => f.userId)])].sort((a, b) => a - b);
      if (userIds.length > 0) {
        await client.query(
          'SELECT pg_advisory_xact_lock(19710, uid::int) FROM unnest($1::bigint[]) WITH ORDINALITY AS list(uid, ord) ORDER BY ord',
          [userIds],
        );
      }
      await client.query('DELETE FROM trust_factors WHERE source_scope=$1', [scope]);
      for (const f of factors) {
        await client.query(
          `INSERT INTO trust_factors(user_id,axis,category,kind,points,occurred_at,occurred_day,expires_at,status,visibility,source_type,source_id,source_scope,source_key,reason,metadata)
           VALUES($1,$2,$3,$4,$5,$6::timestamptz,$7::date,$8::date,$9,$10,$11,$12,$13,$14,$15,$16::jsonb)`,
          [f.userId, f.axis, f.category, f.kind, f.points, f.occurredAt, f.occurredDay, f.expiresAt, 'active', f.visibility,
            f.sourceType, f.sourceId, scope, f.sourceKey, f.reason, JSON.stringify(f.metadata || {})]);
      }
      if (userIds.length === 0) return { inserted: factors.length, updated: 0, ranks: {} };
      const { rows: stateRows } = await client.query(
        `WITH axis AS (
           SELECT json_agg(json_build_object('user_id', user_id, 'axis', axis, 'value', value, 'raw_sum', raw_sum, 'as_of_day', as_of_day::text, 'active_count', active_count, 'version', version)) AS rows
           FROM trust_axis_state WHERE user_id = ANY($1::bigint[])
         ), cat AS (
           SELECT json_agg(json_build_object('user_id', user_id, 'axis', axis, 'category', category, 'value', value, 'raw_sum', raw_sum, 'as_of_day', as_of_day::text, 'active_count', active_count)) AS rows
           FROM trust_category_state WHERE user_id = ANY($1::bigint[])
         ), rank AS (
           SELECT json_agg(json_build_object('user_id', user_id, 'trust_score', trust_score, 'trust_rank', trust_rank, 'risk_score', risk_score, 'risk_level', risk_level, 'banned', banned, 'version', version)) AS rows
           FROM trust_rank_state WHERE user_id = ANY($1::bigint[])
         ), ban AS (
           SELECT json_agg(json_build_object('user_id', user_id, 'total', total)) AS rows
           FROM (SELECT user_id, COUNT(*) AS total FROM trust_factors WHERE user_id = ANY($1::bigint[]) AND axis='risk' AND category='manual_ban' AND status='active' GROUP BY user_id) b
         )
         SELECT (SELECT rows FROM axis) AS axis_rows, (SELECT rows FROM cat) AS cat_rows,
                (SELECT rows FROM rank) AS rank_rows, (SELECT rows FROM ban) AS ban_rows`,
        [userIds],
      );
      const stateRow = stateRows[0] || {};
      const axisRows = stateRow.axis_rows || [];
      const catRows = stateRow.cat_rows || [];
      const rankRows = stateRow.rank_rows || [];
      const manualBanCounts = {};
      for (const uid of userIds) manualBanCounts[uid] = 0;
      for (const row of stateRow.ban_rows || []) manualBanCounts[Number(row.user_id)] = Number(row.total);
      const plan = planTrustScopeReplacement({
        oldFactors: oldActive, newFactors: factors,
        axisStates: axisRows.map(r => ({ userId: Number(r.user_id), axis: r.axis, ...stateFromPgRow(r) })),
        categoryStates: catRows.map(r => ({ userId: Number(r.user_id), axis: r.axis, category: r.category, ...stateFromPgRow(r) })),
        rankStates: rankRows.map(r => ({ userId: Number(r.user_id), trustScore: Number(r.trust_score), trustRank: r.trust_rank, riskScore: Number(r.risk_score), riskLevel: r.risk_level, banned: Boolean(r.banned), version: Number(r.version) })),
        manualBanCounts, policy: cfg, today,
      });
      for (const s of plan.categoryUpserts) {
        await client.query(
          `INSERT INTO trust_category_state(user_id,axis,category,value,raw_sum,as_of_day,active_count)
           VALUES($1,$2,$3,$4,$5,$6::date,$7)
           ON CONFLICT(user_id,axis,category) DO UPDATE SET value=EXCLUDED.value,raw_sum=EXCLUDED.raw_sum,as_of_day=EXCLUDED.as_of_day,active_count=EXCLUDED.active_count`,
          [s.userId, s.axis, s.category, s.value, s.rawSum, s.asOfDay, s.activeCount]);
      }
      for (const s of plan.axisUpserts) {
        await client.query(
          `INSERT INTO trust_axis_state(user_id,axis,value,raw_sum,as_of_day,active_count,version,updated_at)
           VALUES($1,$2,$3,$4,$5::date,$6,$7,NOW())
           ON CONFLICT(user_id,axis) DO UPDATE SET value=EXCLUDED.value,raw_sum=EXCLUDED.raw_sum,as_of_day=EXCLUDED.as_of_day,active_count=EXCLUDED.active_count,version=EXCLUDED.version,updated_at=NOW()`,
          [s.userId, s.axis, s.value, s.rawSum, s.asOfDay, s.activeCount, s.version]);
      }
      for (const s of plan.rankStateUpserts) {
        await client.query(
          `INSERT INTO trust_rank_state(user_id,trust_score,trust_rank,risk_score,risk_level,banned,version,computed_at)
           VALUES($1,$2,$3,$4,$5,$6,$7,NOW())
           ON CONFLICT(user_id) DO UPDATE SET trust_score=EXCLUDED.trust_score,trust_rank=EXCLUDED.trust_rank,risk_score=EXCLUDED.risk_score,risk_level=EXCLUDED.risk_level,banned=EXCLUDED.banned,version=EXCLUDED.version,computed_at=NOW()`,
          [s.userId, s.trustScore, s.trustRank, s.riskScore, s.riskLevel, s.banned, s.version]);
      }
      return { inserted: factors.length, updated: userIds.length, ranks: plan.ranks };
    });
    this._trustScopeSignatures?.delete(scope);
    this._trustV2ProfileCache?.clear();
    return result;
  };

  // 軸・カテゴリ・ランクの3読み取りを1本の SQL にまとめ、接続消費を1回にする。
  Adapter.prototype.getTrustV2State = async function (userId) {
    const uid = Number(userId);
    const { rows } = await this.pool.query(
      `SELECT
         (SELECT COALESCE(json_agg(json_build_object(
            'axis', axis, 'value', value, 'raw_sum', raw_sum, 'as_of_day', as_of_day::text,
            'active_count', active_count, 'version', version) ORDER BY axis), '[]'::json)
          FROM trust_axis_state WHERE user_id=$1) AS axis_rows,
         (SELECT COALESCE(json_agg(json_build_object(
            'axis', axis, 'category', category, 'value', value, 'raw_sum', raw_sum,
            'as_of_day', as_of_day::text, 'active_count', active_count) ORDER BY axis, value DESC), '[]'::json)
          FROM trust_category_state WHERE user_id=$1) AS cat_rows,
         (SELECT COALESCE(json_agg(json_build_object(
            'trust_score', trust_score, 'trust_rank', trust_rank, 'risk_score', risk_score,
            'risk_level', risk_level, 'banned', banned, 'version', version)), '[]'::json)
          FROM (SELECT trust_score, trust_rank, risk_score, risk_level, banned, version
                FROM trust_rank_state WHERE user_id=$1 LIMIT 1) r) AS rank_rows`,
      [uid],
    );
    const stateRow = rows[0] || {};
    const axes = {};
    let version = 0;
    for (const row of stateRow.axis_rows || []) {
      axes[row.axis] = stateFromPgRow(row);
      version = Math.max(version, Number(row.version || 0));
    }
    const rankRow = (stateRow.rank_rows || [])[0];
    const rank = rankRow ? {
      trustScore: Number(rankRow.trust_score), trustRank: rankRow.trust_rank, riskScore: Number(rankRow.risk_score),
      riskLevel: rankRow.risk_level, banned: Boolean(rankRow.banned), version: Number(rankRow.version),
    } : null;
    if (rank) version = Math.max(version, rank.version);
    return {
      axes, rank, version,
      categories: (stateRow.cat_rows || []).map((r) => ({ axis: r.axis, category: r.category, ...stateFromPgRow(r) })),
    };
  };

  Adapter.prototype.listTrustV2Factors = async function (userId, options = {}) {
    const uid = Number(userId);
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 50);
    const params = [uid];
    const where = ['user_id=$1', "status='active'"];
    if (options.axis) { params.push(options.axis); where.push(`axis=$${params.length}`); }
    if (options.category) { params.push(options.category); where.push(`category=$${params.length}`); }
    if (options.cursorDay && options.cursorId != null) {
      params.push(options.cursorDay); const d = params.length;
      params.push(String(options.cursorId)); const i = params.length;
      where.push(`(occurred_day, id) < ($${d}::date, $${i}::bigint)`);
    }
    params.push(limit + 1);
    const { rows } = await this.pool.query(
      `SELECT id, axis, category, kind, points, occurred_at, occurred_day::text AS occurred_day,
              expires_at::text AS expires_at, visibility, source_type, source_id, source_scope, reason, metadata
       FROM trust_factors WHERE ${where.join(' AND ')}
       ORDER BY occurred_day DESC, id DESC LIMIT $${params.length}`, params);
    return rows.map(row => ({
      id: Number(row.id), axis: row.axis, category: row.category, kind: row.kind, points: Number(row.points),
      occurredAt: row.occurred_at ? new Date(row.occurred_at).toISOString() : null, occurredDay: row.occurred_day,
      expiresAt: row.expires_at || null, visibility: row.visibility, sourceType: row.source_type,
      sourceId: row.source_id == null ? null : Number(row.source_id), sourceScope: row.source_scope, reason: row.reason,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {}),
    }));
  };

  Adapter.prototype.listTrustV2FactorsByCategory = async function (userId, category, options = {}) {
    const params = [Number(userId), String(category)];
    const where = ['user_id=$1', 'category=$2', "status='active'"];
    if (options.fromDay) { params.push(options.fromDay); where.push(`occurred_day >= $${params.length}::date`); }
    if (options.toDay) { params.push(options.toDay); where.push(`occurred_day <= $${params.length}::date`); }
    if (options.excludeScope) { params.push(options.excludeScope); where.push(`source_scope <> $${params.length}`); }
    params.push(Math.min(Math.max(Number(options.limit) || 1000, 1), 5000));
    const { rows } = await this.pool.query(
      `SELECT id, user_id, axis, category, kind, points, occurred_at, occurred_day::text AS occurred_day,
              expires_at::text AS expires_at, visibility, source_type, source_id, source_scope, source_key, reason, metadata
       FROM trust_factors WHERE ${where.join(' AND ')} ORDER BY occurred_day DESC, id DESC LIMIT $${params.length}`, params);
    return rows.map(row => ({
      id: Number(row.id), userId: Number(row.user_id), axis: row.axis, category: row.category, kind: row.kind,
      points: Number(row.points), occurredAt: row.occurred_at ? new Date(row.occurred_at).toISOString() : null,
      occurredDay: row.occurred_day, expiresAt: row.expires_at || null, visibility: row.visibility,
      sourceType: row.source_type, sourceId: row.source_id == null ? null : Number(row.source_id),
      sourceScope: row.source_scope, sourceKey: row.source_key, reason: row.reason,
      metadata: typeof row.metadata === 'string' ? JSON.parse(row.metadata) : (row.metadata || {}),
    }));
  };

  Adapter.prototype.getModerationReportsForReporter = async function (reporterId) {
    const { rows } = await this.pool.query(
      `SELECT id, status, resolution, target_kind, target_id, created_at FROM moderation_reports
       WHERE reporter_user_id=$1 AND status='resolved' ORDER BY created_at, id`, [Number(reporterId)]);
    return rows.map(row => ({
      id: Number(row.id), status: row.status,
      resolution: typeof row.resolution === 'string' ? JSON.parse(row.resolution || '{}') : (row.resolution || {}),
      targetKind: row.target_kind, targetId: row.target_id, createdAt: new Date(row.created_at).toISOString(),
    }));
  };

  Adapter.prototype.getReviewerOutcomeClaim = async function (userId, authorId, day) {
    const { rows } = await this.pool.query('SELECT note_id FROM reviewer_outcome_claims WHERE user_id=$1 AND author_id=$2 AND day=$3', [Number(userId), Number(authorId), String(day)]);
    return rows[0] ? Number(rows[0].note_id) : null;
  };

  Adapter.prototype.listReviewerOutcomeGroupsForNote = async function (noteId) {
    const { rows } = await this.pool.query('SELECT user_id, author_id, day FROM reviewer_outcome_claims WHERE note_id=$1', [Number(noteId)]);
    return rows.map(r => ({ userId: Number(r.user_id), authorId: Number(r.author_id), day: r.day }));
  };

  Adapter.prototype.rebuildTrustV2State = async function (userId, options = {}) {
    const uid = Number(userId);
    const cfg = resolvePolicy(options.policy);
    const today = options.today || todayUtc();
    const result = await this._withTransaction(async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(19710,$1)', [uid]);
      const rows = (await client.query(
        `SELECT user_id, axis, category, points, occurred_day::text AS occurred_day FROM trust_factors
         WHERE user_id=$1 AND status='active' ORDER BY occurred_day, id`, [uid])).rows.map(factorFromRow);
      const tauFor = axis => (axis === 'risk' ? cfg.v2.tauDays.risk : cfg.v2.tauDays.trust);
      const build = (list) => {
        if (list.length === 0) return null;
        const asOf = list.reduce((max, f) => (f.occurredDay > max ? f.occurredDay : max), list[0].occurredDay);
        let value = 0; let raw = 0;
        for (const f of list) { value += f.points * Math.exp(-Math.max(0, (Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${f.occurredDay}T00:00:00Z`)) / 86400000) / tauFor(f.axis)); raw += f.points; }
        return { value, rawSum: raw, asOfDay: asOf, activeCount: list.length };
      };
      await client.query('DELETE FROM trust_category_state WHERE user_id=$1', [uid]);
      await client.query('DELETE FROM trust_axis_state WHERE user_id=$1', [uid]);
      const catGroups = new Map();
      const axisGroups = new Map();
      for (const f of rows) {
        const ck = `${f.axis}:${f.category}`;
        if (!catGroups.has(ck)) catGroups.set(ck, []);
        catGroups.get(ck).push(f);
        if (!axisGroups.has(f.axis)) axisGroups.set(f.axis, []);
        axisGroups.get(f.axis).push(f);
      }
      for (const [key, list] of catGroups) {
        const [axis, category] = key.split(':');
        const s = build(list);
        await client.query('INSERT INTO trust_category_state(user_id,axis,category,value,raw_sum,as_of_day,active_count) VALUES($1,$2,$3,$4,$5,$6::date,$7)', [uid, axis, category, s.value, s.rawSum, s.asOfDay, s.activeCount]);
      }
      const axisStates = {};
      for (const [axis, list] of axisGroups) {
        const s = build(list);
        await client.query('INSERT INTO trust_axis_state(user_id,axis,value,raw_sum,as_of_day,active_count,version,updated_at) VALUES($1,$2,$3,$4,$5::date,$6,1,NOW())', [uid, axis, s.value, s.rawSum, s.asOfDay, s.activeCount]);
        axisStates[axis] = s;
      }
      const trustScore = stateToday(axisStates.trust, today, cfg.v2.tauDays.trust);
      const riskScore = stateToday(axisStates.risk, today, cfg.v2.tauDays.risk);
      const manualBan = rows.some(f => f.axis === 'risk' && f.category === 'manual_ban');
      const prev = (await client.query('SELECT trust_rank FROM trust_rank_state WHERE user_id=$1', [uid])).rows[0]?.trust_rank ?? null;
      const computed = computeRankV2({ trustToday: trustScore, riskToday: riskScore, prevRank: prev, banned: manualBan, policy: cfg });
      await client.query(
        `INSERT INTO trust_rank_state(user_id,trust_score,trust_rank,risk_score,risk_level,banned,version,computed_at)
         VALUES($1,$2,$3,$4,$5,$6,1,NOW())
         ON CONFLICT(user_id) DO UPDATE SET trust_score=EXCLUDED.trust_score,trust_rank=EXCLUDED.trust_rank,risk_score=EXCLUDED.risk_score,risk_level=EXCLUDED.risk_level,banned=EXCLUDED.banned,version=trust_rank_state.version+1,computed_at=NOW()`,
        [uid, trustScore, computed.rank, riskScore, computed.level, manualBan]);
      return { userId: uid, trustScore, riskScore, rank: computed.rank, factors: rows.length };
    });
    this._trustV2ProfileCache?.clear();
    return result;
  };

  // 期限切れ・寄与が十分に小さくなった因子をアーカイブし、まだ寄与が残る
  // ものは期限を延長する。1 トランザクションの対象行を 200 行程度に抑え、
  // 行ごとの個別 UPDATE ではなくグループごとの一括 UPDATE で状態を進める。
  Adapter.prototype.archiveTrustV2Expired = async function (options = {}) {
    const cfg = resolvePolicy(options.policy);
    const today = options.today || todayUtc();
    const limit = Math.min(Math.max(Number(options.limit) || 1000, 1), 1000);
    const batchSize = Math.min(Math.max(Number(options.batchSize) || 200, 1), limit);
    const minContribution = cfg.v2.archiveMinContribution;
    let archived = 0;
    let extended = 0;
    while (archived + extended < limit) {
      const take = Math.min(batchSize, limit - archived - extended);
      const result = await this._archiveTrustV2ExpiredBatch({
        cfg, today, limit: take, minContribution,
      });
      archived += result.archived;
      extended += result.extended;
      if (result.scanned < take) break;
    }
    this._trustV2ProfileCache?.clear();
    return { archived, extended };
  };

  Adapter.prototype._archiveTrustV2ExpiredBatch = async function ({ cfg, today, limit, minContribution }) {
    return this._withTransaction(async (client) => {
      const rows = (await client.query(
        `SELECT id, user_id, axis, category, points, occurred_day::text AS occurred_day, expires_at::text AS expires_at
         FROM trust_factors WHERE status='active' AND expires_at IS NOT NULL AND expires_at <= $1::date
         ORDER BY expires_at, id LIMIT $2 FOR UPDATE SKIP LOCKED`, [today, limit])).rows;
      if (rows.length === 0) return { archived: 0, extended: 0, scanned: 0 };

      const archiveIds = [];
      const extendIds = [];
      const categoryGroups = new Map();
      const axisGroups = new Map();
      for (const row of rows) {
        const tau = row.axis === 'risk' ? cfg.v2.tauDays.risk : cfg.v2.tauDays.trust;
        const now = stateToday({ value: Number(row.points), asOfDay: row.occurred_day }, today, tau);
        if (Math.abs(now) < minContribution) {
          archiveIds.push(Number(row.id));
          const f = factorFromRow(row);
          const delta = { points: -f.points, day: f.occurredDay };
          const catKey = `${f.userId}:${f.axis}:${f.category}`;
          if (!categoryGroups.has(catKey)) {
            categoryGroups.set(catKey, { userId: f.userId, axis: f.axis, category: f.category, deltas: [], count: 0 });
          }
          const catGroup = categoryGroups.get(catKey);
          catGroup.deltas.push(delta);
          catGroup.count += 1;
          const axisKey = `${f.userId}:${f.axis}`;
          if (!axisGroups.has(axisKey)) {
            axisGroups.set(axisKey, { userId: f.userId, axis: f.axis, deltas: [], count: 0 });
          }
          const axisGroup = axisGroups.get(axisKey);
          axisGroup.deltas.push(delta);
          axisGroup.count += 1;
        } else {
          extendIds.push(Number(row.id));
        }
      }

      if (archiveIds.length > 0) {
        await client.query(
          `UPDATE trust_factors SET status='archived', updated_at=NOW() WHERE id = ANY($1::bigint[])`,
          [archiveIds],
        );
      }
      if (extendIds.length > 0) {
        await client.query(
          `UPDATE trust_factors SET expires_at=$2::date, updated_at=NOW() WHERE id = ANY($1::bigint[])`,
          [extendIds, addDays(today, 180)],
        );
      }

      const catGroups = [...categoryGroups.values()];
      if (catGroups.length === 0) {
        return { archived: archiveIds.length, extended: extendIds.length, scanned: rows.length };
      }
      const userIds = [...new Set(catGroups.map((group) => group.userId))].sort((a, b) => a - b);
      const { rows: stateRows } = await client.query(
        `SELECT user_id, axis, category, value, raw_sum, as_of_day::text AS as_of_day, active_count
         FROM trust_category_state WHERE user_id = ANY($1::bigint[])
         ORDER BY user_id, axis, category
         FOR UPDATE`, [userIds]);
      const stateByKey = new Map(stateRows.map((row) => [`${Number(row.user_id)}:${row.axis}:${row.category}`, row]));
      const updates = [];
      for (const group of catGroups) {
        const old = stateByKey.get(`${group.userId}:${group.axis}:${group.category}`);
        if (!old) continue;
        const tau = group.axis === 'risk' ? cfg.v2.tauDays.risk : cfg.v2.tauDays.trust;
        const next = applyDeltas(
          { value: old.value, rawSum: old.raw_sum, asOfDay: old.as_of_day, activeCount: old.active_count },
          group.deltas, tau, today,
        );
        if (!next) continue;
        updates.push({
          userId: group.userId, axis: group.axis, category: group.category,
          value: next.value, rawSum: next.rawSum, asOfDay: next.asOfDay,
          activeCount: Math.max(0, Number(old.active_count || 0) - group.count),
        });
      }
      if (updates.length > 0) {
        await client.query(
          `UPDATE trust_category_state AS c
           SET value = v.value, raw_sum = v.raw_sum, as_of_day = v.as_of_day::date, active_count = v.active_count
           FROM unnest($1::bigint[], $2::text[], $3::text[], $4::double precision[], $5::double precision[], $6::text[], $7::int[])
             AS v(user_id, axis, category, value, raw_sum, as_of_day, active_count)
           WHERE c.user_id = v.user_id AND c.axis = v.axis AND c.category = v.category`,
          [
            updates.map((u) => u.userId), updates.map((u) => u.axis), updates.map((u) => u.category),
            updates.map((u) => u.value), updates.map((u) => u.rawSum), updates.map((u) => u.asOfDay), updates.map((u) => u.activeCount),
          ],
        );
      }

      const axisGroupsList = [...axisGroups.values()];
      const { rows: axisRows } = await client.query(
        `SELECT user_id, axis, value, raw_sum, as_of_day::text AS as_of_day, active_count, version
         FROM trust_axis_state WHERE user_id = ANY($1::bigint[])
         ORDER BY user_id, axis
         FOR UPDATE`, [userIds]);
      const axisByKey = new Map(axisRows.map((row) => [`${Number(row.user_id)}:${row.axis}`, row]));
      const axisUpdates = [];
      for (const group of axisGroupsList) {
        const old = axisByKey.get(`${group.userId}:${group.axis}`);
        if (!old) continue;
        const tau = group.axis === 'risk' ? cfg.v2.tauDays.risk : cfg.v2.tauDays.trust;
        const next = applyDeltas(
          { value: old.value, rawSum: old.raw_sum, asOfDay: old.as_of_day, activeCount: old.active_count },
          group.deltas, tau, today,
        );
        if (!next) continue;
        axisUpdates.push({
          userId: group.userId, axis: group.axis,
          value: next.value, rawSum: next.rawSum, asOfDay: next.asOfDay,
          activeCount: Math.max(0, Number(old.active_count || 0) - group.count),
          version: Number(old.version || 0) + group.count,
        });
      }
      if (axisUpdates.length > 0) {
        await client.query(
          `UPDATE trust_axis_state AS a
           SET value = v.value, raw_sum = v.raw_sum, as_of_day = v.as_of_day::date, active_count = v.active_count,
               version = v.version, updated_at = NOW()
           FROM unnest($1::bigint[], $2::text[], $3::double precision[], $4::double precision[], $5::text[], $6::int[], $7::int[])
             AS v(user_id, axis, value, raw_sum, as_of_day, active_count, version)
           WHERE a.user_id = v.user_id AND a.axis = v.axis`,
          [
            axisUpdates.map((u) => u.userId), axisUpdates.map((u) => u.axis),
            axisUpdates.map((u) => u.value), axisUpdates.map((u) => u.rawSum), axisUpdates.map((u) => u.asOfDay),
            axisUpdates.map((u) => u.activeCount), axisUpdates.map((u) => u.version),
          ],
        );
      }

      return { archived: archiveIds.length, extended: extendIds.length, scanned: rows.length };
    });
  };
}

// ---------- InMemory ----------

function installMemory(Adapter) {
  function ensure(adapter) {
    adapter.trustFactors ||= new Map();
    adapter.trustAxisState ||= new Map();
    adapter.trustCategoryState ||= new Map();
    adapter.trustRankState ||= new Map();
    if (!Number.isSafeInteger(adapter.trustFactorSeq)) adapter.trustFactorSeq = 0;
  }
  const axisKey = (uid, axis) => `${Number(uid)}:${axis}`;
  const catKey = (uid, axis, category) => `${Number(uid)}:${axis}:${category}`;

  Adapter.prototype.getTrustGraphSnapshot = async function (ids) {
    const wanted = new Set((ids || []).map(Number));
    const follows = [];
    for (const [follower, set] of this.followingIdsByUser || []) {
      if (!wanted.has(Number(follower))) continue;
      for (const following of set || []) if (wanted.has(Number(following))) follows.push([Number(follower), Number(following)]);
    }
    const memberships = [];
    for (const membership of this.groupMemberships?.values() || []) {
      if (membership?.status !== 'active') continue;
      const uid = Number(membership.userId ?? membership.user_id);
      if (!wanted.has(uid)) continue;
      memberships.push([String(membership.groupId ?? membership.group_id), uid]);
    }
    return { follows, memberships };
  };

  Adapter.prototype.getTrustV2RankStates = async function (ids) {
    ensure(this);
    const result = {};
    for (const id of new Set((ids || []).map(Number))) {
      const row = this.trustRankState.get(id);
      if (row) result[id] = { rank: row.trustRank, trustScore: row.trustScore, riskScore: row.riskScore, riskLevel: row.riskLevel, banned: Boolean(row.banned) };
    }
    return result;
  };

  Adapter.prototype.replaceTrustScope = async function (scope, payload = {}) {
    ensure(this);
    if (typeof scope !== 'string' || !scope || scope.length > 256) throw new Error('Invalid trust scope');
    const cfg = resolvePolicy(payload.policy);
    const today = payload.today || todayUtc();
    const factors = normalizeTrustFactors(scope, payload.factors || [], cfg);
    const oldList = this.trustFactors.get(scope) || [];
    const oldActive = oldList.filter(f => f.status === 'active');
    const userIds = [...new Set([...oldActive.map(f => f.userId), ...factors.map(f => f.userId)])].sort((a, b) => a - b);
    const axisStates = [];
    const categoryStates = [];
    for (const uid of userIds) for (const axis of ['trust', 'risk']) {
      const row = this.trustAxisState.get(axisKey(uid, axis));
      if (row) axisStates.push({ userId: uid, axis, ...row });
      for (const [key, cat] of this.trustCategoryState) {
        if (cat.userId === uid && cat.axis === axis) categoryStates.push({ ...cat });
      }
    }
    const rankStates = userIds.map(uid => this.trustRankState.get(uid)).filter(Boolean)
      .map(r => ({ userId: r.userId, trustScore: r.trustScore, trustRank: r.trustRank, riskScore: r.riskScore, riskLevel: r.riskLevel, banned: Boolean(r.banned), version: r.version || 0 }));
    const manualBanCounts = {};
    for (const uid of userIds) {
      const other = [...this.trustFactors.entries()].filter(([key]) => key !== scope).flatMap(([, list]) => list);
      manualBanCounts[uid] = other.concat(factors).filter(f => f.userId === uid && f.axis === 'risk' && f.category === 'manual_ban' && f.status === 'active').length;
    }
    const plan = planTrustScopeReplacement({ oldFactors: oldActive, newFactors: factors, axisStates, categoryStates, rankStates, manualBanCounts, policy: cfg, today });
    // 旧 scope を置き換える（新 factors からは旧 manual_ban が消える場合もあるため件数は再計算に使わない）
    const withIds = factors.map(f => {
      this.trustFactorSeq += 1;
      return { ...f, id: this.trustFactorSeq };
    });
    this.trustFactors.set(scope, withIds);
    for (const s of plan.categoryUpserts) {
      this.trustCategoryState.set(catKey(s.userId, s.axis, s.category), { userId: s.userId, axis: s.axis, category: s.category, value: s.value, rawSum: s.rawSum, asOfDay: s.asOfDay, activeCount: s.activeCount });
    }
    for (const s of plan.axisUpserts) {
      this.trustAxisState.set(axisKey(s.userId, s.axis), { userId: s.userId, axis: s.axis, value: s.value, rawSum: s.rawSum, asOfDay: s.asOfDay, activeCount: s.activeCount, version: s.version });
    }
    for (const s of plan.rankStateUpserts) {
      this.trustRankState.set(s.userId, { userId: s.userId, trustScore: s.trustScore, trustRank: s.trustRank, riskScore: s.riskScore, riskLevel: s.riskLevel, banned: s.banned, version: s.version, computedAt: new Date() });
    }
    this._trustScopeSignatures?.delete(scope);
    return { inserted: withIds.length, updated: userIds.length, ranks: plan.ranks };
  };

  Adapter.prototype.getTrustV2State = async function (userId) {
    ensure(this);
    const uid = Number(userId);
    const axes = {};
    let version = 0;
    for (const axis of ['trust', 'risk']) {
      const row = this.trustAxisState.get(axisKey(uid, axis));
      if (row) { axes[axis] = { value: row.value, rawSum: row.rawSum, asOfDay: row.asOfDay, activeCount: row.activeCount, version: row.version }; version = Math.max(version, row.version || 0); }
    }
    const categories = [];
    for (const row of this.trustCategoryState.values()) {
      if (row.userId !== uid) continue;
      categories.push({ axis: row.axis, category: row.category, value: row.value, rawSum: row.rawSum, asOfDay: row.asOfDay, activeCount: row.activeCount });
    }
    const rankRow = this.trustRankState.get(uid);
    const rank = rankRow ? { trustScore: rankRow.trustScore, trustRank: rankRow.trustRank, riskScore: rankRow.riskScore, riskLevel: rankRow.riskLevel, banned: Boolean(rankRow.banned), version: rankRow.version || 0 } : null;
    if (rank) version = Math.max(version, rank.version);
    return { axes, rank, version, categories };
  };

  Adapter.prototype.getTrustV2Profiles = async function (ids) {
    const profiles = {};
    const today = todayUtc();
    const cfg = resolvePolicy();
    for (const id of new Set((ids || []).map(Number))) {
      const profile = v2ProfileFromState(await this.getTrustV2State(id), { today, policy: cfg });
      if (profile) profiles[id] = profile;
    }
    return profiles;
  };

  Adapter.prototype.listTrustV2Factors = async function (userId, options = {}) {
    ensure(this);
    const uid = Number(userId);
    const limit = Math.min(Math.max(Number(options.limit) || 20, 1), 50);
    let rows = [...this.trustFactors.values()].flat().filter(f => f.userId === uid && f.status === 'active');
    if (options.axis) rows = rows.filter(f => f.axis === options.axis);
    if (options.category) rows = rows.filter(f => f.category === options.category);
    rows.sort((a, b) => (a.occurredDay < b.occurredDay ? 1 : a.occurredDay > b.occurredDay ? -1 : b.id - a.id));
    if (options.cursorDay && options.cursorId != null) {
      const cd = options.cursorDay; const cid = Number(options.cursorId);
      rows = rows.filter(f => f.occurredDay < cd || (f.occurredDay === cd && f.id < cid));
    }
    return rows.slice(0, limit + 1).map(f => ({
      id: f.id, axis: f.axis, category: f.category, kind: f.kind, points: f.points,
      occurredAt: f.occurredAt, occurredDay: f.occurredDay, expiresAt: f.expiresAt, visibility: f.visibility,
      sourceType: f.sourceType, sourceId: f.sourceId, sourceScope: f.sourceScope, reason: f.reason, metadata: f.metadata,
    }));
  };

  Adapter.prototype.listTrustV2FactorsByCategory = async function (userId, category, options = {}) {
    ensure(this);
    const uid = Number(userId);
    let rows = [...this.trustFactors.values()].flat().filter(f => f.userId === uid && f.status === 'active' && f.category === category);
    if (options.fromDay) rows = rows.filter(f => f.occurredDay >= options.fromDay);
    if (options.toDay) rows = rows.filter(f => f.occurredDay <= options.toDay);
    if (options.excludeScope) rows = rows.filter(f => f.sourceScope !== options.excludeScope);
    rows.sort((a, b) => (a.occurredDay < b.occurredDay ? 1 : a.occurredDay > b.occurredDay ? -1 : b.id - a.id));
    return rows.slice(0, Math.min(Math.max(Number(options.limit) || 1000, 1), 5000)).map(f => ({
      id: f.id, userId: f.userId, axis: f.axis, category: f.category, kind: f.kind, points: f.points,
      occurredAt: f.occurredAt, occurredDay: f.occurredDay, expiresAt: f.expiresAt, visibility: f.visibility,
      sourceType: f.sourceType, sourceId: f.sourceId, sourceScope: f.sourceScope, sourceKey: f.sourceKey, reason: f.reason, metadata: f.metadata,
    }));
  };

  Adapter.prototype.getModerationReportsForReporter = async function (reporterId) {
    const uid = Number(reporterId);
    return [...this.moderationReports?.values() || []]
      .filter(r => Number(r.reporterUserId ?? r.reporter_user_id) === uid && r.status === 'resolved')
      .map(r => ({
        id: Number(r.id), status: r.status,
        resolution: typeof r.resolution === 'string' ? JSON.parse(r.resolution || '{}') : (r.resolution || {}),
        targetKind: r.targetKind ?? r.target_kind, targetId: r.targetId ?? r.target_id,
        createdAt: new Date(r.createdAt ?? r.created_at).toISOString(),
      }))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
  };

  Adapter.prototype.getReviewerOutcomeClaim = async function (userId, authorId, day) {
    const value = this.reviewerOutcomeClaims?.get(`${Number(userId)}:${Number(authorId)}:${day}`);
    return value == null ? null : Number(value);
  };

  Adapter.prototype.listReviewerOutcomeGroupsForNote = async function (noteId) {
    const out = [];
    for (const [key, value] of this.reviewerOutcomeClaims || []) {
      if (Number(value) !== Number(noteId)) continue;
      const [userId, authorId, day] = key.split(':');
      out.push({ userId: Number(userId), authorId: Number(authorId), day });
    }
    return out;
  };

  Adapter.prototype.rebuildTrustV2State = async function (userId, options = {}) {
    ensure(this);
    const uid = Number(userId);
    const cfg = resolvePolicy(options.policy);
    const today = options.today || todayUtc();
    const rows = [...this.trustFactors.values()].flat().filter(f => f.userId === uid && f.status === 'active');
    for (const key of [...this.trustCategoryState.keys()]) if (this.trustCategoryState.get(key).userId === uid) this.trustCategoryState.delete(key);
    for (const axis of ['trust', 'risk']) this.trustAxisState.delete(axisKey(uid, axis));
    const tauFor = axis => (axis === 'risk' ? cfg.v2.tauDays.risk : cfg.v2.tauDays.trust);
    const build = (list) => {
      if (list.length === 0) return null;
      const asOf = list.reduce((max, f) => (f.occurredDay > max ? f.occurredDay : max), list[0].occurredDay);
      let value = 0; let raw = 0;
      for (const f of list) { value += f.points * Math.exp(-Math.max(0, (Date.parse(`${asOf}T00:00:00Z`) - Date.parse(`${f.occurredDay}T00:00:00Z`)) / 86400000) / tauFor(f.axis)); raw += f.points; }
      return { value, rawSum: raw, asOfDay: asOf, activeCount: list.length };
    };
    const catGroups = new Map(); const axisGroups = new Map();
    for (const f of rows) {
      const ck = `${f.axis}:${f.category}`;
      if (!catGroups.has(ck)) catGroups.set(ck, []);
      catGroups.get(ck).push(f);
      if (!axisGroups.has(f.axis)) axisGroups.set(f.axis, []);
      axisGroups.get(f.axis).push(f);
    }
    for (const [key, list] of catGroups) {
      const [axis, category] = key.split(':');
      const s = build(list);
      this.trustCategoryState.set(catKey(uid, axis, category), { userId: uid, axis, category, ...s });
    }
    const built = {};
    for (const [axis, list] of axisGroups) {
      const s = build(list);
      this.trustAxisState.set(axisKey(uid, axis), { userId: uid, axis, ...s, version: 1 });
      built[axis] = s;
    }
    const trustScore = stateToday(built.trust, today, cfg.v2.tauDays.trust);
    const riskScore = stateToday(built.risk, today, cfg.v2.tauDays.risk);
    const manualBan = rows.some(f => f.axis === 'risk' && f.category === 'manual_ban');
    const prev = this.trustRankState.get(uid)?.trustRank ?? null;
    const computed = computeRankV2({ trustToday: trustScore, riskToday: riskScore, prevRank: prev, banned: manualBan, policy: cfg });
    this.trustRankState.set(uid, { userId: uid, trustScore, trustRank: computed.rank, riskScore, riskLevel: computed.level, banned: manualBan, version: (this.trustRankState.get(uid)?.version || 0) + 1, computedAt: new Date() });
    return { userId: uid, trustScore, riskScore, rank: computed.rank, factors: rows.length };
  };

  Adapter.prototype.archiveTrustV2Expired = async function (options = {}) {
    ensure(this);
    const cfg = resolvePolicy(options.policy);
    const today = options.today || todayUtc();
    const limit = Math.min(Math.max(Number(options.limit) || 1000, 1), 1000);
    const targets = [];
    for (const [scope, list] of this.trustFactors) for (const f of list) {
      if (f.status === 'active' && f.expiresAt && f.expiresAt <= today) targets.push([scope, f]);
    }
    targets.sort((a, b) => String(a[1].expiresAt).localeCompare(String(b[1].expiresAt)));
    let archived = 0; let extended = 0;
    for (const [scope, f] of targets.slice(0, limit)) {
      const tau = f.axis === 'risk' ? cfg.v2.tauDays.risk : cfg.v2.tauDays.trust;
      const now = stateToday({ value: f.points, asOfDay: f.occurredDay }, today, tau);
      if (Math.abs(now) < cfg.v2.archiveMinContribution) {
        f.status = 'archived';
        const list = this.trustFactors.get(scope) || [];
        await this.replaceTrustScope(scope, { factors: list.filter(item => item.status === 'active' && item !== f).map(stripFactor), policy: cfg, today });
        archived += 1;
      } else {
        f.expiresAt = addDays(today, 180);
        extended += 1;
      }
    }
    return { archived, extended };
  };
}

function stripFactor(f) {
  return {
    userId: f.userId, axis: f.axis, category: f.category, kind: f.kind, points: f.points,
    occurredAt: f.occurredAt, occurredDay: f.occurredDay, expiresAt: f.expiresAt ?? null,
    visibility: f.visibility, sourceType: f.sourceType, sourceId: f.sourceId, sourceKey: f.sourceKey,
    reason: f.reason, metadata: f.metadata,
  };
}

// ---------- D1 Worker ----------

function sqliteStateFromRow(row) {
  return { value: Number(row.value || 0), rawSum: Number(row.raw_sum || 0), asOfDay: row.as_of_day, activeCount: Number(row.active_count || 0), version: row.version == null ? undefined : Number(row.version) };
}

// Worker 側の replace-scope 用: 読み取りと書き込み文をまとめて返す。
async function buildSqliteReplaceStatements(db, scope, payload = {}, policyOverride = null) {
  const cfg = resolvePolicy(policyOverride);
  const today = payload.today || todayUtc();
  const factors = normalizeTrustFactors(scope, payload.factors || [], cfg);
  const oldRows = (await db.prepare('SELECT id, user_id, axis, category, kind, points, occurred_day, status FROM trust_factors WHERE source_scope=?').bind(scope).all()).results || [];
  const oldActive = oldRows.filter(r => r.status === 'active').map(factorFromRow);
  const userIds = [...new Set([...oldActive.map(f => f.userId), ...factors.map(f => f.userId)])].sort((a, b) => a - b);
  const placeholders = userIds.map(() => '?').join(',');
  let axisRows = []; let catRows = []; let rankRows = []; const manualBanCounts = {};
  for (const uid of userIds) manualBanCounts[uid] = 0;
  if (userIds.length) {
    const [a, c, r, m] = await db.batch([
      db.prepare(`SELECT user_id, axis, value, raw_sum, as_of_day, active_count, version FROM trust_axis_state WHERE user_id IN (${placeholders})`).bind(...userIds),
      db.prepare(`SELECT user_id, axis, category, value, raw_sum, as_of_day, active_count FROM trust_category_state WHERE user_id IN (${placeholders})`).bind(...userIds),
      db.prepare(`SELECT user_id, trust_score, trust_rank, risk_score, risk_level, banned, version FROM trust_rank_state WHERE user_id IN (${placeholders})`).bind(...userIds),
      db.prepare(`SELECT user_id, COUNT(*) AS total FROM trust_factors WHERE user_id IN (${placeholders}) AND axis='risk' AND category='manual_ban' AND status='active' GROUP BY user_id`).bind(...userIds),
    ]);
    axisRows = a.results || []; catRows = c.results || []; rankRows = r.results || [];
    for (const row of m.results || []) manualBanCounts[Number(row.user_id)] = Number(row.total);
  }
  const plan = planTrustScopeReplacement({
    oldFactors: oldActive, newFactors: factors,
    axisStates: axisRows.map(row => ({ userId: Number(row.user_id), axis: row.axis, ...sqliteStateFromRow(row) })),
    categoryStates: catRows.map(row => ({ userId: Number(row.user_id), axis: row.axis, category: row.category, ...sqliteStateFromRow(row) })),
    rankStates: rankRows.map(row => ({ userId: Number(row.user_id), trustScore: Number(row.trust_score), trustRank: row.trust_rank, riskScore: Number(row.risk_score), riskLevel: row.risk_level, banned: Boolean(row.banned), version: Number(row.version) })),
    manualBanCounts, policy: cfg, today,
  });
  const statements = [db.prepare('DELETE FROM trust_factors WHERE source_scope=?').bind(scope)];
  for (const f of factors) {
    statements.push(db.prepare(`INSERT INTO trust_factors(user_id,axis,category,kind,points,occurred_at,occurred_day,expires_at,status,visibility,source_type,source_id,source_scope,source_key,reason,metadata)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).bind(f.userId, f.axis, f.category, f.kind, f.points, f.occurredAt, f.occurredDay, f.expiresAt, 'active', f.visibility, f.sourceType, f.sourceId, scope, f.sourceKey, f.reason, JSON.stringify(f.metadata || {})));
  }
  for (const s of plan.categoryUpserts) {
    statements.push(db.prepare(`INSERT INTO trust_category_state(user_id,axis,category,value,raw_sum,as_of_day,active_count) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(user_id,axis,category) DO UPDATE SET value=excluded.value,raw_sum=excluded.raw_sum,as_of_day=excluded.as_of_day,active_count=excluded.active_count`)
      .bind(s.userId, s.axis, s.category, s.value, s.rawSum, s.asOfDay, s.activeCount));
  }
  for (const s of plan.axisUpserts) {
    statements.push(db.prepare(`INSERT INTO trust_axis_state(user_id,axis,value,raw_sum,as_of_day,active_count,version,updated_at) VALUES(?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(user_id,axis) DO UPDATE SET value=excluded.value,raw_sum=excluded.raw_sum,as_of_day=excluded.as_of_day,active_count=excluded.active_count,version=excluded.version,updated_at=CURRENT_TIMESTAMP`)
      .bind(s.userId, s.axis, s.value, s.rawSum, s.asOfDay, s.activeCount, s.version));
  }
  for (const s of plan.rankStateUpserts) {
    statements.push(db.prepare(`INSERT INTO trust_rank_state(user_id,trust_score,trust_rank,risk_score,risk_level,banned,version,computed_at) VALUES(?,?,?,?,?,?,?,CURRENT_TIMESTAMP)
      ON CONFLICT(user_id) DO UPDATE SET trust_score=excluded.trust_score,trust_rank=excluded.trust_rank,risk_score=excluded.risk_score,risk_level=excluded.risk_level,banned=excluded.banned,version=excluded.version,computed_at=CURRENT_TIMESTAMP`)
      .bind(s.userId, s.trustScore, s.trustRank, s.riskScore, s.riskLevel, s.banned ? 1 : 0, s.version));
  }
  return { statements, inserted: factors.length, userIds };
}

function installD1(Adapter) {
  Adapter.prototype.getTrustGraphSnapshot = async function (ids) {
    const unique = [...new Set((ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!unique.length) return { follows: [], memberships: [] };
    const snapshot = await this._write('/trust/v2/graph-snapshot', { ids: unique });
    return { follows: snapshot?.follows || [], memberships: snapshot?.memberships || [] };
  };
  Adapter.prototype.getTrustV2RankStates = async function (ids) {
    const unique = [...new Set((ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!unique.length) return {};
    return this._write('/trust/v2/rank-states', { ids: unique });
  };
  // D1 では一括読みの保存ランクを使う（減衰の繰り越しは単体の getTrustV2State のみ）。
  Adapter.prototype.getTrustV2Profiles = async function (ids) {
    const unique = [...new Set((ids || []).map(Number).filter(id => Number.isSafeInteger(id) && id > 0))];
    if (!unique.length) return {};
    const cfg = resolvePolicy();
    const states = await this.getTrustV2RankStates(unique);
    const profiles = {};
    for (const id of unique) {
      if (!states[id]) continue;
      profiles[id] = buildV2ProfileFromRank(states[id], { policy: cfg });
    }
    return profiles;
  };
  Adapter.prototype.replaceTrustScope = async function (scope, payload = {}) {
    const result = await this._write('/trust/v2/replace-scope', { scope, payload: { factors: payload.factors || [], today: payload.today } });
    this._trustScopeSignatures?.delete(scope);
    return result;
  };
  Adapter.prototype.getTrustV2State = async function (userId) {
    return this._read(`/trust/v2/state?userId=${Number(userId)}`, { cacheSeconds: 0 });
  };
  Adapter.prototype.listTrustV2Factors = async function (userId, options = {}) {
    const query = new URLSearchParams({ userId: String(Number(userId)), limit: String(options.limit || 20) });
    if (options.axis) query.set('axis', options.axis);
    if (options.category) query.set('category', options.category);
    if (options.cursorDay && options.cursorId != null) { query.set('cursorDay', options.cursorDay); query.set('cursorId', String(options.cursorId)); }
    return this._read(`/trust/v2/factors?${query.toString()}`, { cacheSeconds: 0 });
  };
  Adapter.prototype.listTrustV2FactorsByCategory = async function (userId, category, options = {}) {
    const query = new URLSearchParams({ userId: String(Number(userId)), category: String(category), limit: String(options.limit || 1000) });
    if (options.fromDay) query.set('fromDay', options.fromDay);
    if (options.toDay) query.set('toDay', options.toDay);
    if (options.excludeScope) query.set('excludeScope', options.excludeScope);
    return this._read(`/trust/v2/category-factors?${query.toString()}`, { cacheSeconds: 0 });
  };
  Adapter.prototype.getReviewerOutcomeClaim = async function (userId, authorId, day) {
    const query = new URLSearchParams({ userId: String(Number(userId)), authorId: String(Number(authorId)), day: String(day) });
    const result = await this._read(`/reputation/reviewer-outcome-claim?${query.toString()}`, { cacheSeconds: 0 });
    return result?.noteId == null ? null : Number(result.noteId);
  };
  Adapter.prototype.listReviewerOutcomeGroupsForNote = async function (noteId) {
    return this._read(`/reputation/reviewer-outcome-groups-for-note?noteId=${Number(noteId)}`, { cacheSeconds: 0 });
  };
  Adapter.prototype.rebuildTrustV2State = async function (userId, options = {}) {
    return this._write('/trust/v2/rebuild', { userId: Number(userId), today: options.today });
  };
}

module.exports = {
  installPostgres, installMemory, installD1, planTrustScopeReplacement, normalizeTrustFactor,
  normalizeTrustFactors, factorFromRow, buildSqliteReplaceStatements, sqliteStateFromRow, resolvePolicy,
  v2ReadEnabled, v2ProfileFromState,
};
