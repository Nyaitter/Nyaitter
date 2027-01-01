'use strict';

const KIND = Object.freeze(['direct', 'repeated', 'image']);

function exactExcerpt(content, excerpt) {
  return typeof excerpt === 'string' && excerpt.length <= 200
    && [...excerpt.trim()].length >= 4 && String(content || '').includes(excerpt);
}

function hasDistinctExcerpts(content, offer, action) {
  if (!exactExcerpt(content, offer) || !exactExcerpt(content, action) || offer === action) return false;
  const at = content.indexOf(offer);
  return content.indexOf(action, at + offer.length) >= 0
    || content.indexOf(offer, content.indexOf(action) + action.length) >= 0;
}

// This cue alone is never a violation; it verifies the claimed direct
// solicitation mechanism instead of accepting two arbitrary slices of an opinion.
function hasSolicitationCue(action) {
  const text = String(action || '').normalize('NFKC');
  return /(?:https?:\/\/|www\.|[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[a-z]{2,}|@[\p{L}\p{N}_]{2,})/iu.test(text)
    || /\b(?:dm|message|contact|send|forward|repost|share|buy|pay|subscribe|register|sign[ -]?up|join|click|follow|reply)\b/i.test(text)
    || /(?:連絡|送信|送金|振込|購入|登録|応募|拡散|転送|勧誘|参加|フォロー|リポスト|クリック|招待|問い合わせ|申し込)/u.test(text);
}

// Evidence remains transient classification input. Only the concise reason is persisted.
function supportsSpam(post, evidence, observedPosts = [], imageCount = 0) {
  if (!evidence || !KIND.includes(evidence.kind)) return false;
  const content = String(post?.content || '');
  if (evidence.kind === 'direct') {
    return hasDistinctExcerpts(content, evidence.excerpt, evidence.action) && hasSolicitationCue(evidence.action);
  }
  if (evidence.kind === 'image') {
    return Number.isInteger(evidence.imageIndex) && evidence.imageIndex > 0 && evidence.imageIndex <= imageCount;
  }
  if (!exactExcerpt(content, evidence.excerpt) || !Array.isArray(evidence.postIds)
      || evidence.postIds.length < 2 || evidence.postIds.length > 10) return false;
  const author = Number(post.userId ?? post.user_id);
  const ownId = Number(post.id);
  if (!Number.isSafeInteger(author) || author <= 0) return false;
  const ids = new Set(evidence.postIds);
  if (ids.size !== evidence.postIds.length || [...ids].some(id => !Number.isSafeInteger(id) || id <= 0 || id === ownId)) return false;
  const observed = new Map(observedPosts.map(row => [Number(row.id), row]));
  return [...ids].every(id => {
    const row = observed.get(id);
    return Number(row?.user_id) === author && exactExcerpt(row?.content, evidence.excerpt);
  });
}

module.exports = { KIND, supportsSpam };
