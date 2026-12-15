#!/usr/bin/env node
'use strict';

// いいねがあるのに post-trust が付いていない投稿へ、反応による加点と公開ノートの減点を付け直す運用スクリプト。
// 使い方: node server/backfill-post-trust.js [--dry-run] [--since 2026-08-01] [--until 2026-11-01] [--limit N]
// 既定の期間は 2026-08-01 から 2026-11-01 まで。--dry-run では書き込まず、付くはずの額だけ数える。
require('dotenv').config({ path: require('path').join(__dirname, '.env') });
const { createDatabaseAdapter } = require('./adapters');
const reputation = require('./services/ReputationService');

function arg(name, fallback) {
  const found = process.argv.find((a) => a.startsWith(`${name}=`));
  return found ? found.slice(name.length + 1) : fallback;
}

async function countPostTrustScopes(db) {
  if (!db.pool) return null;
  const { rows } = await db.pool.query(`SELECT COUNT(*) AS total FROM reputation_events WHERE scope LIKE 'post-trust:%' AND scope NOT LIKE 'post-trust-penalty:%'`);
  return Number(rows[0].total);
}

async function findCandidates(db, since, until) {
  if (db.pool) {
    const { rows } = await db.pool.query(
      `SELECT p.id FROM posts p WHERE p.created_at >= $1 AND p.created_at < $2
       AND EXISTS (SELECT 1 FROM likes l WHERE l.post_id=p.id)
       AND NOT EXISTS (SELECT 1 FROM reputation_events e WHERE e.scope='post-trust:' || p.id::text)
       ORDER BY p.id`,
      [since, until]);
    return rows.map((r) => Number(r.id));
  }
  const ids = [];
  for (const post of db.posts?.values() || []) {
    const created = new Date(post.createdAt || post.created_at);
    if (created < new Date(since) || created >= new Date(until)) continue;
    if (!(db.likedUserIdsByPost?.get(Number(post.id))?.size > 0)) continue;
    if (db.reputationEvents?.has(`post-trust:${Number(post.id)}`)) continue;
    ids.push(Number(post.id));
  }
  return ids.sort((a, b) => a - b);
}

(async () => {
  const dryRun = process.argv.includes('--dry-run');
  const since = arg('--since', '2026-08-01');
  const until = arg('--until', '2026-11-01');
  const limit = Number(arg('--limit', '0')) || 0;
  const dbAdapter = createDatabaseAdapter();
  if (typeof dbAdapter.connect === 'function') await dbAdapter.connect();
  const scopesBefore = await countPostTrustScopes(dbAdapter);
  const candidates = await findCandidates(dbAdapter, since, until);
  const ids = limit > 0 ? candidates.slice(0, limit) : candidates;
  const summary = {
    window: { since, until }, candidates: ids.length, dryRun,
    positive: 0, penalized: 0, zero: 0, positiveTotal: 0, written: 0,
    scopesBefore, scopesAfter: null, sample: [],
  };
  for (let i = 0; i < ids.length; i++) {
    const postId = ids[i];
    const computed = await reputation.computePostTrust(dbAdapter, postId);
    if (!computed) { summary.zero++; continue; }
    if (computed.positive > 0) { summary.positive++; summary.positiveTotal += computed.positive; }
    else summary.zero++;
    if (computed.penalty < 0) summary.penalized++;
    if (summary.sample.length < 10) summary.sample.push({ postId, authorId: computed.authorId, positive: computed.positive, penalty: computed.penalty });
    if (!dryRun) {
      await reputation.syncPostTrust(dbAdapter, postId);
      summary.written++;
    }
    if ((i + 1) % 200 === 0) console.error(`[backfill] ${i + 1}/${ids.length}`);
  }
  summary.positiveTotal = Math.round(summary.positiveTotal * 100) / 100;
  summary.scopesAfter = await countPostTrustScopes(dbAdapter);
  console.log(JSON.stringify(summary, null, 2));
  if (typeof dbAdapter.disconnect === 'function') await dbAdapter.disconnect();
  process.exit(0);
})().catch((error) => {
  console.error('[backfill] failed:', error);
  process.exit(1);
});
