'use strict';

const count = v => Number.isFinite(Number(v)) ? Math.max(0, Number(v)) : 0;

// Unique reaction and detail audiences can overlap. Blend their separate rates,
// never add them together as if they were distinct people. Unmeasured reach is neutral.
function engagementRateLift(evidence) {
  const n = count(evidence?.reach);
  if (!n) return 0;
  const reactions = Math.min(n, count(evidence.reactors));
  const details = Math.min(n, count(evidence.details));
  const lift = (0.8 * (reactions - 0.10 * n) + 0.2 * (details - 0.20 * n)) / (n + 32);
  return Math.tanh(lift / 0.20);
}

function shareSelectivity(recentCount) {
  const frequency = Math.max(1, Math.min(32, count(recentCount)));
  return 1 / (1 + 0.65 * Math.log2(1 + (frequency - 1) / 2));
}

function shareFactor(evidence) {
  return evidence?.sourceId ? 0.65 + 0.35 * shareSelectivity(evidence.sharerRecentCount) : 1;
}

function seenFactor(head, postId, evidence) {
  if (!head) return 1;
  return Math.min(head.seenFactors.get(postId) ?? 1, head.seenFactors.get(evidence?.sourceId) ?? 1);
}

function recommendationIdentity(post) {
  const source = Number(post.repostTo ?? post.repost_to);
  const a = post.attachments;
  return source > 0 && source !== Number(post.id) && !post.scheduledAt && !post.scheduled_at && !post.isArticle
    && !String(post.content || '').trim() && (a == null || (Array.isArray(a) && !a.length))
    ? source : Number(post.id);
}

function repostEndorsement(evidence, { viewerId, authorId, blockedAuthors, directFollows } = {}) {
  const unique = new Set();
  let total = 0;
  for (const { actorId, recentCount } of evidence?.reposts || []) {
    const actor = Number(actorId);
    if (!Number.isSafeInteger(actor) || actor <= 0 || actor === authorId || actor === viewerId
        || blockedAuthors?.has(actor) || unique.has(actor)) continue;
    unique.add(actor);
    const weight = shareSelectivity(recentCount);
    total += weight * (directFollows?.has(actor) ? 1.2 : 1);
  }
  return Math.min(4, total);
}

// The full value term shares the existing engagement ceiling; it cannot displace
// a strong interest match simply because the post reached a large audience.
function recommendationValue(post, evidence, audience = {}, { likeWeight, scale = 8 } = {}) {
  const s = Math.max(1, count(scale));
  const saturate = (v, bound) => -bound * Math.expm1(-count(v) / bound);
  const likes = saturate(likeWeight ?? post.like_count ?? post.likeCount, 2 * s);
  const stars = saturate(post.star_count ?? post.starCount, s);
  const replies = saturate(post.reply_count ?? post.replyCount, s / 2);
  const weighted = likes + 1.5 * stars + 0.75 * replies + 2 * repostEndorsement(evidence, audience);
  return Math.max(0, Math.min(1, 0.78 * -Math.expm1(-weighted / s) + 0.32 * engagementRateLift(evidence)));
}

// Evidence never grants visibility; if the optional measurement fails, keep
// ranking the same permitted candidates by interests and ordinary reactions.
const lastError = new WeakMap();
async function readValueEvidence(db, posts) {
  try {
    return await db.getRecommendationValueEvidence?.(posts) ?? null;
  } catch (error) {
    if (Date.now() - (lastError.get(db) || 0) > 60000) {
      lastError.set(db, Date.now());
      console.warn('[recommendations] value data unavailable', error?.code || error?.name);
    }
    return null;
  }
}

module.exports = { recommendationValue, repostEndorsement, engagementRateLift, shareFactor, seenFactor, recommendationIdentity, readValueEvidence };
