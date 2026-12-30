'use strict';

const { recommendationValue, shareFactor, seenFactor } = require('../../utils/recommendationValue');
const { buildAffinityProfile, prepareKeywordInterest, prepareNegativeFeedback, toCountMap } = require('../../utils/recommendation');
const { localSignals, unitVector, topics, genres } = require('./PostAnalysis');

function similarity(a, b) {
  let sum = 0;
  for (const [key, value] of a) sum += value * (b.get(key) || 0);
  return sum;
}

function rank(posts, features, profile, trust, now, observations = [], recommendationHead = null, valueEvidence = null, viewerId = null) {
  const weights = new Map();
  const add = (key, weight) => weights.set(key, (weights.get(key) || 0) + weight);
  const decay = (at, hours) => 2 ** (-Math.max(0, now - (Date.parse(at) || now)) / (hours * 3600000));
  for (const { genre, score, updated_at } of profile.genreAffinities || []) {
    if (genres.has(genre) || topics.has(genre)) add(genre, score * decay(updated_at, 336));
  }
  for (const { keyword, score, updated_at } of profile.affinities || []) {
    for (const [key, keywords] of topics) {
      if (keywords.includes(keyword)) add(key, score * decay(updated_at, 336));
    }
  }
  for (const { vector, weight } of observations) {
    for (const [key, value] of vector) add(key, weight * value);
  }
  const interest = unitVector(weights);
  // Repeated evidence for one niche is still evidence, even without a broad taxonomy profile.
  const mass = [...weights.values()].reduce((sum, value) => sum + Math.abs(value), 0);
  const strength = mass / (mass + 8);
  const keyword = prepareKeywordInterest(posts, buildAffinityProfile(profile.affinities, { now }));
  const negativeTopicStrength = prepareNegativeFeedback(profile.negativeTagCounts);
  const dislikedAuthorCounts = toCountMap(profile.dislikedAuthorCounts, { numericKeys: true });
  const following = new Set(profile.follows || []);
  const network = new Set(profile.extendedFollows || []);
  const disliked = new Set(profile.dislikedPostIds || []);
  const reacted = new Set(profile.reacted || []);
  const excluded = new Set([...(profile.blockedAuthors || []), ...(profile.mutedAuthors || [])]);
  const candidates = posts.flatMap((post, index) => {
    const id = Number(post.id);
    const author = authorId(post);
    if (disliked.has(id) || excluded.has(author)) return [];
    const feature = features.get(id);
    const vector = feature?.vector || new Map();
    const semantic = similarity(vector, interest) * strength;
    const exact = keyword.match(index);
    const positiveMatch = semantic < 0 ? semantic + exact.score : Math.max(semantic, exact.score);
    const affinity = positiveMatch - 0.5 * negativeTopicStrength(keyword.tags[index]);
    const fresh = decay(post.createdAt ?? post.created_at, 18);
    const graph = following.has(author) ? 1 : network.has(author) ? 0.4 : 0;
    const popularity = recommendationValue(post, valueEvidence?.get(id),
      { viewerId, authorId: author, blockedAuthors: excluded, directFollows: following });
    const matchingTopic = [...vector].filter(([key]) => topics.has(key) && interest.get(key) > 0)
      .sort((a, b) => b[1] * interest.get(b[0]) - a[1] * interest.get(a[0]))[0]?.[0];
    const signals = [
      { code: 'topic_match', topic_id: matchingTopic && semantic >= exact.score ? matchingTopic : undefined, score: 0.34 * affinity },
      { code: 'recent', score: 0.17 * fresh },
      { code: graph === 1 ? 'following' : 'follow_network', score: 0.15 * graph },
      { code: 'popular', score: 0.12 * popularity },
    ];
    const authorTrust = trust[author];
    const demotion = Math.max(
      Math.min(1, Math.max(0, -(authorTrust?.trust?.score || 0) / 50)),
      Math.min(1, Math.max(0, (authorTrust?.risk?.score || 0) / 50)),
    ) * 0.15;
    const baseScore = signals.reduce((sum, signal) => sum + signal.score, 0) +
      0.12 / (1 + index / 8) + 0.10 * (feature?.quality ?? 0.5) - demotion - Math.max(0, -affinity) * 0.2 -
      (feature?.sensitive ? 0.04 : 0) - (reacted.has(id) ? 0.06 : 0) -
      Math.min(0.12, 0.04 * (dislikedAuthorCounts.get(author) || 0));
    const evidence = valueEvidence?.get(id);
    const viewFactor = seenFactor(recommendationHead, id, evidence) * shareFactor(evidence);
    const score = baseScore - Math.abs(baseScore) * (1 - viewFactor);
    const reasons = signals.filter(signal => signal.score > 0).sort((a, b) => b.score - a.score).slice(0, 2)
      .map(({ code, topic_id }) => topic_id ? { code, topic_id } : { code });
    return { post, author, vector, topic: exact.facet ? 'tag:' + exact.facet : feature?.topic, score, reasons, overlap: 0 };
  });

  const selected = [];
  const authors = new Map();
  const seenTopics = new Map();
  while (candidates.length) {
    let best = -1;
    let bestScore = -Infinity;
    for (const [index, candidate] of candidates.entries()) {
      const repeats = authors.get(candidate.author) || 0;
      const topicRepeats = seenTopics.get(candidate.topic) || 0;
      const score = candidate.score - 0.12 * candidate.overlap - 0.12 * repeats -
        (selected.length < 20 && (repeats >= 2 || (candidate.topic && topicRepeats >= 4)) ? 2 : 0);
      if (score > bestScore || (score === bestScore && newer(candidate.post, candidates[best].post))) {
        best = index;
        bestScore = score;
      }
    }
    const [entry] = candidates.splice(best, 1);
    selected.push(entry);
    for (const candidate of candidates) {
      candidate.overlap = Math.max(candidate.overlap, similarity(entry.vector, candidate.vector));
    }
    authors.set(entry.author, (authors.get(entry.author) || 0) + 1);
    if (entry.topic) seenTopics.set(entry.topic, (seenTopics.get(entry.topic) || 0) + 1);
  }
  return selected;
}

function authorId(post) {
  return Number(post.userId ?? post.user_id);
}

function newer(a, b) {
  return (Date.parse(a.createdAt ?? a.created_at) - Date.parse(b.createdAt ?? b.created_at) || Number(a.id) - Number(b.id)) > 0;
}

function localFeature(post) {
  const signals = localSignals(post);
  return {
    vector: unitVector(new Map([...signals.topics, ...signals.genres].map(id => [id, 1]))),
    topic: signals.topics[0],
  };
}

module.exports = { rank, authorId, localFeature };
