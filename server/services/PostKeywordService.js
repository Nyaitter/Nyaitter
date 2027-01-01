'use strict';

const { extractViewContent } = require('../utils/viewContent');
const config = require('../config');
const { createPostKeywordAnalysis, stripNonContentSegments } = require('./PostKeywordAnalysis');
const { createKeywordTokenizerWorker, TOKENIZER_UNAVAILABLE } = require('./PostKeywordTokenizerWorker');

const MAX_POST_TAGS = config.limits.postMaxTags;
const limits = { maxPostTags: MAX_POST_TAGS, maxCandidateLength: config.limits.postTagMaxLength };
const TOKENIZER_IDLE_MS = Math.max(30 * 1000, Number(process.env.NYAITTER_TOKENIZER_IDLE_MS) || 5 * 60 * 1000);
const analysis = createPostKeywordAnalysis(limits);
const tokenizer = createKeywordTokenizerWorker({ limits, idleMs: TOKENIZER_IDLE_MS });
process.once('exit', () => tokenizer.stop());

// 辞書が未構築なら投稿を待たせず、後追いの補完に回す。
function warmUpTokenizer() {
  return tokenizer.warmUp().then((ready) => ready ? true : null);
}

async function extract(content, kind, { deferIfTokenizerNotReady = false } = {}) {
  const sanitized = stripNonContentSegments(extractViewContent(content));
  if (!sanitized.trim()) return kind === 'combined' ? { words: [], tags: [], combined: [] } : [];
  if (deferIfTokenizerNotReady && !tokenizer.isReady() && !tokenizer.hasInitializationFailed()) {
    void warmUpTokenizer();
    return null;
  }
  try {
    const result = await tokenizer.analyze(kind, sanitized);
    return result === null ? analysis.fallback(kind, sanitized) : result;
  } catch (error) {
    // A temporarily busy/unavailable worker is not a successful empty
    // extraction. The normal post path can backfill it later.
    if (deferIfTokenizerNotReady && error.code === TOKENIZER_UNAVAILABLE) return null;
    throw error;
  }
}

function extractPostWords(content) {
  return extract(content, 'words');
}

function extractPostTags(content) {
  return extract(content, 'tags');
}

function extractPostTagsAndWords(content, options) {
  return extract(content, 'combined', options);
}

async function extractPostKeywords(content, options) {
  const result = await extractPostTagsAndWords(content, options);
  return result ? result.combined : null;
}

module.exports = {
  extractPostKeywords,
  warmUpTokenizer,
  stopKeywordTokenizer: () => tokenizer.stop(),
  extractPostWords,
  extractPostTags,
  extractPostTagsAndWords,
  MAX_POST_TAGS,
};
