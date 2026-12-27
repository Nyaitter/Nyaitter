'use strict';

const { createHash } = require('node:crypto');
const { GENRE_TAXONOMY } = require('../PostGenreService');
const { extractViewContent } = require('../../utils/viewContent');
const { hasRestrictedVisibility } = require('../../utils/postOptions');

const genres = new Set(GENRE_TAXONOMY.map(genre => genre.id));
const topics = new Map(GENRE_TAXONOMY.flatMap(genre =>
  genre.minis.map(topic => [`${genre.id}/${topic.id}`, topic.keywords])));
const formats = new Set(['question', 'explanation', 'update', 'other']);
const qualityFlags = new Set(['duplicate', 'promotion']);
const safetyFlags = new Set(['sensitive']);
const fields = new Set(['index', 'topics', 'genres', 'format', 'confidence', 'quality_flags', 'safety_flags']);
const system = [
  'Classify each entry in the JSON data using its topic and genre hints.',
  'Return only JSON {"items":[{"index":0,"topics":[{"id":"gourmet/cooking","weight":1}],"genres":[{"id":"gourmet","weight":1}],"format":"other","confidence":1,"quality_flags":[],"safety_flags":[]}]}.',
  'Return each input index exactly once. Use only topic and genre IDs in that entry, up to 5 topics and 3 genres.',
  'Weights and confidence are numbers between 0 and 1. Format is question, explanation, update or other.',
  'Quality flags are duplicate or promotion. Safety flag is sensitive. Use empty arrays if unknown.',
].join(' ');

function eligible(post, author) {
  return Boolean(post && author && post.lock === false && author.settings &&
    typeof author.settings === 'object' && !Array.isArray(author.settings) &&
    (author.settings.lock === false || author.settings.lock === undefined) &&
    !author.lock && !author.shadow && !author.freeze && !author.account_operation &&
    !post.shadow && !post.deleted && !post.deleted_at && !post.mask && !Number(post.ageRating ?? post.age_rating ?? 0) &&
    post.dm == null && post.dmId == null && post.dm_id == null && !hasRestrictedVisibility(post) &&
    post.groupId == null && post.group_id == null && post.scheduledAt == null && post.scheduled_at == null &&
    post.replyTo == null && post.reply_to == null && post.repostTo == null && post.repost_to == null &&
    author.auth_provider !== 'imposter' && author.authProvider !== 'imposter' &&
    typeof post.content === 'string' && post.content.length > 0);
}

function revision(post) {
  return createHash('sha256').update(post.content).digest('hex');
}

function localSignals(post) {
  const body = extractViewContent(post.content.slice(0, 4096)).normalize('NFKC').toLowerCase()
    .replace(/\b[\w.%+-]+@[\w.-]+\.[a-z]{2,}\b/giu, ' ')
    .replace(/(?:https?:\/\/|www\.|[@＠])\S+/giu, ' ');
  const asciiWords = new Set(body.match(/[a-z0-9]+/g) || []);
  const matches = keyword => /^[a-z0-9]+$/.test(keyword) ? asciiWords.has(keyword) : body.includes(keyword);
  const topicIds = [];
  for (const [id, keywords] of topics) {
    if (keywords.some(matches)) topicIds.push(id);
    if (topicIds.length === 5) break;
  }
  const genreIds = GENRE_TAXONOMY.filter(genre => topicIds.some(id => id.startsWith(genre.id + '/')) ||
    genre.keywords.some(matches)).slice(0, 3).map(genre => genre.id);
  return { topics: topicIds, genres: genreIds, question: /[?？]/.test(body) };
}

function unitVector(values) {
  const norm = Math.hypot(...values.values());
  return new Map([...values].filter(([, weight]) => weight !== 0).map(([id, weight]) => [id, weight / norm]));
}

function weightedList(value, allowed, max) {
  if (!Array.isArray(value) || value.length > max) throw new Error('invalid_response');
  const result = new Map();
  for (const entry of value) {
    if (!entry || Object.keys(entry).length !== 2 || !allowed.includes(entry.id) || result.has(entry.id) ||
      !Number.isFinite(entry.weight) || entry.weight < 0 || entry.weight > 1) throw new Error('invalid_response');
    result.set(entry.id, entry.weight);
  }
  return result;
}

function validFlags(value, allowed) {
  return Array.isArray(value) && value.length <= allowed.size &&
    new Set(value).size === value.length && value.every(flag => allowed.has(flag));
}

function parseFeatures(response, inputs) {
  const raw = response?.choices?.[0]?.message?.content;
  if (typeof raw !== 'string' || raw.length > 16000) throw new Error('invalid_response');
  const payload = JSON.parse(raw);
  const items = payload?.items;
  if (!payload || Object.keys(payload).length !== 1 || !Array.isArray(items) || items.length !== inputs.length) throw new Error('invalid_response');
  const features = new Array(inputs.length).fill(null);
  const seen = new Set();
  for (const item of items) {
    const input = inputs[item?.index];
    if (!input || !Number.isInteger(item.index) || seen.has(item.index) ||
      Object.keys(item).length !== fields.size || Object.keys(item).some(key => !fields.has(key)) ||
      !formats.has(item.format) || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1 ||
      !validFlags(item.quality_flags, qualityFlags) || !validFlags(item.safety_flags, safetyFlags)) {
      throw new Error('invalid_response');
    }
    seen.add(item.index);
    const tags = weightedList(item.topics, input.topics, 5);
    const categories = weightedList(item.genres, input.genres, 3);
    if (item.confidence >= 0.5) {
      const vector = unitVector(new Map([...tags, ...categories]));
      features[item.index] = {
        vector, format: item.format,
        topic: [...tags].filter(([, weight]) => weight > 0).sort((a, b) => b[1] - a[1])[0]?.[0],
        quality: item.quality_flags.length ? 0.1 : 0.5,
        sensitive: item.safety_flags.includes('sensitive'),
      };
    }
  }
  return features;
}

module.exports = { eligible, revision, localSignals, unitVector, parseFeatures, system, topics, genres };
