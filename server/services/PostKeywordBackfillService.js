'use strict';

const { startBackoffSweep } = require('./periodicSweep');
const { extractPostKeywords } = require('./PostKeywordService');
const { classifyPostGenres, normalizePostGenres } = require('./PostGenreService');
const { extractViewContent, EXTRACTION_VERSION } = require('../utils/viewContent');
const timelineCacheManager = require('../utils/TimelineCacheManager');

function invalidateSerializedPost(postId) {
  require('../utils/serialize').invalidateImmutablePostCache(postId);
}

function extractionVersionOf(post) {
  const version = Number(post?.extractionVersion ?? post?.extraction_version);
  return Number.isFinite(version) && version > 0 ? Math.trunc(version) : 0;
}

// 未生成か、検索・抽出の定義の版が古いポストが付け直しの対象。
// 表示本文が無い行も対象にする。064 移行で版だけが付いた旧行が
// 検索から漏れたまま補填されないのを防ぐ。
function needsExtraction(post) {
  if (!post) return false;
  if (post.viewContent == null && post.view_content == null) return true;
  return needsKeywordExtraction(post);
}

function needsKeywordExtraction(post) {
  if (post.tagsGeneratedAt == null && post.tags_generated_at == null) return true;
  return extractionVersionOf(post) < EXTRACTION_VERSION;
}

/**
 * 旧投稿に対する主要語生成を、通常の投稿アクションと同じ順次キューで実行する。
 * DB上でtags_generated_atを持つ投稿は、本文が空でも補完済みとして扱う。
 * 主要語はあるがジャンルが無い投稿には、既存の主要語からジャンルだけを補う。
 */
// 失敗した投稿を sweep の窓から外す間隔。予約投稿の発行と同じ考え方。
const FAILURE_RETRY_DELAY_MS = 60 * 60 * 1000;
const MAX_SWEEP_LIMIT = 1000;

class PostKeywordBackfillService {
  constructor({ postActionQueue, maxPendingPosts = 2000, failureRetryDelayMs = FAILURE_RETRY_DELAY_MS } = {}) {
    if (!postActionQueue || typeof postActionQueue.enqueue !== 'function') {
      throw new TypeError('Post keyword backfill requires a post action queue');
    }
    this.postActionQueue = postActionQueue;
    this.maxPendingPosts = maxPendingPosts;
    this.failureRetryDelayMs = failureRetryDelayMs;
    this.pendingPostIds = new Set();
    // 投稿単位の失敗記録。繰り返し失敗する投稿が最古の窓を占有し続けないようにする。
    this.failuresByPostId = new Map();
    this.stopped = false;
  }

  enqueue(db, post) {
    if (this.stopped || !db || !post) {
      return false;
    }
    // 分類しても付かない投稿を繰り返しキューへ入れないよう、付く見込みがある場合だけ補う。
    const needsGenres = !needsExtraction(post)
      && normalizePostGenres(post.genres).length === 0
      && classifyPostGenres(Array.isArray(post.tags) ? post.tags : []).length > 0;
    if (!needsExtraction(post) && !needsGenres) {
      // 補完済みの投稿に失敗記録は要らない。通常フローで付け直された場合の掃除。
      this.failuresByPostId.delete(Number(post.id));
      return false;
    }
    return this.enqueueById(db, post.id);
  }

  enqueueById(db, postId) {
    if (this.stopped || !db) {
      return false;
    }
    const normalizedId = Number(postId);
    if (!Number.isSafeInteger(normalizedId) || normalizedId <= 0 || this.pendingPostIds.has(normalizedId)) {
      return false;
    }
    if (this.pendingPostIds.size >= this.maxPendingPosts) {
      console.warn('[post-keywords] backfill queue is full; skipping post', normalizedId);
      return false;
    }

    this.pendingPostIds.add(normalizedId);
    try {
      this.postActionQueue.enqueue('post-keyword-backfill', async () => {
        try {
          // PostgreSQL exposes the persisted extraction fields separately from
          // the public/cache-normalized post. Other adapters retain their path.
          const rawReader = typeof db.getPostKeywordBackfillState === 'function';
          const readState = () => rawReader
            ? db.getPostKeywordBackfillState(normalizedId)
            : db.getPostById(normalizedId);
          const writeState = (post, fields) => {
            if (!rawReader) return db.updatePost(normalizedId, fields);
            if (post.extraction_revision == null) throw new Error('Missing extraction revision');
            return db.updatePost(normalizedId, fields, { expectedExtractionRevision: post.extraction_revision });
          };
          const publishState = (updated, fallback) => {
            if (rawReader) {
              if (!updated) return; // revision lost; no write to publish
              // Guarded updates return a row without joined projections.
              // Keep all raw backfill branches on the same invalidation path.
              timelineCacheManager.invalidatePostEntries(normalizedId);
            } else {
              timelineCacheManager.updatePost(updated || fallback);
            }
            invalidateSerializedPost(normalizedId);
          };
          const currentPost = await readState();
          if (!currentPost) {
            this.failuresByPostId.delete(normalizedId);
            return;
          }
          if (rawReader && currentPost.view_content == null && !needsKeywordExtraction(currentPost)) {
            // The keywords already use the current definition; fill only the
            // persisted searchable view. Avoid the tokenizer, tag timestamp
            // changes, and keyword affinity writes. Preserve existing genres,
            // and fill missing classifiable genres from the existing tags.
            const viewContent = extractViewContent(String(currentPost.content || ''));
            const fields = { viewContent };
            if (normalizePostGenres(currentPost.genres).length === 0) {
              const genres = classifyPostGenres(Array.isArray(currentPost.tags) ? currentPost.tags : []);
              if (genres.length > 0) fields.genres = genres;
            }
            const updated = await writeState(currentPost, fields);
            publishState(updated);
            this.failuresByPostId.delete(normalizedId);
            return;
          }
          if (!needsExtraction(currentPost)) {
            // 主要語は現行の定義で生成済み。ジャンルだけが無ければ既存の主要語から分類する。
            if (normalizePostGenres(currentPost.genres).length > 0) {
              this.failuresByPostId.delete(normalizedId);
              return;
            }
            const existingTags = Array.isArray(currentPost.tags) ? currentPost.tags : [];
            const genres = classifyPostGenres(existingTags);
            if (genres.length > 0) {
              const updated = await writeState(currentPost, { genres });
              publishState(updated, { ...currentPost, genres });
            }
            this.failuresByPostId.delete(normalizedId);
            return;
          }
          const sourceContent = String(currentPost.content || '');
          const viewContent = extractViewContent(sourceContent);
          const tags = await extractPostKeywords(viewContent);
          // 抽出中に編集されていたら、古い本文から作った主要語は書き込まない。
          // 編集側で主要語も付け直されている。
          const latestPost = await readState().catch(() => null);
          if (!latestPost
            || String(latestPost.content || '') !== sourceContent
            || !needsExtraction(latestPost)) {
            this.failuresByPostId.delete(normalizedId);
            return;
          }
          const updateFields = {
            viewContent,
            view_content: viewContent,
            tags,
            genres: classifyPostGenres(tags),
            tagsGeneratedAt: new Date().toISOString(),
            extractionVersion: EXTRACTION_VERSION,
          };
          const updated = await writeState(latestPost, updateFields);
          publishState(updated, { ...currentPost, ...updateFields });
          this.failuresByPostId.delete(normalizedId);
        } catch (error) {
          const count = (this.failuresByPostId.get(normalizedId)?.count || 0) + 1;
          this.failuresByPostId.set(normalizedId, {
            count,
            retryAfter: count >= 2 ? Date.now() + this.failureRetryDelayMs : 0,
          });
          throw error;
        } finally {
          this.pendingPostIds.delete(normalizedId);
        }
      });
      return true;
    } catch (error) {
      this.pendingPostIds.delete(normalizedId);
      if (error.statusCode === 503) {
        console.warn('[post-keywords] backfill enqueue skipped:', error.message);
        return false;
      }
      throw error;
    }
  }

  // 版が古いポストのIDをDB側で絞って取得し、付け直しキューへ流す。
  // 失敗が続く投稿は retryAfter まで対象から外し、その分だけ取得窓を広げて
  // 後続の投稿が窓に入れるようにする。
  async sweep(db, { limit = 100 } = {}) {
    if (this.stopped || !db || typeof db.getStaleExtractionPostIds !== 'function') {
      return 0;
    }
    const nowMs = Date.now();
    let deferredCount = 0;
    for (const entry of this.failuresByPostId.values()) {
      if (entry.retryAfter > nowMs) deferredCount += 1;
    }
    const fetchLimit = Math.min(MAX_SWEEP_LIMIT, limit + deferredCount);
    const postIds = await db.getStaleExtractionPostIds(EXTRACTION_VERSION, fetchLimit);
    if (!Array.isArray(postIds)) return 0;
    // 窓に入らなかった投稿の記録は、遅延が切れていれば残す意味がない。
    // 削除された投稿や付け直し済みの投稿の記録が溜まり続けないようにする。
    const fetchedIds = new Set(postIds.map((postId) => Number(postId)));
    for (const [postId, entry] of this.failuresByPostId) {
      if (!fetchedIds.has(postId) && entry.retryAfter <= nowMs) {
        this.failuresByPostId.delete(postId);
      }
    }
    let enqueued = 0;
    for (const postId of postIds) {
      const failure = this.failuresByPostId.get(Number(postId));
      if (failure && failure.retryAfter > Date.now()) continue;
      if (this.enqueueById(db, postId)) enqueued += 1;
    }
    return enqueued;
  }

  stop() {
    this.stopped = true;
    this.pendingPostIds.clear();
    this.failuresByPostId.clear();
  }
}

function startPostExtractionSweep(
  postKeywordBackfillService,
  dbAdapter,
  options = {},
) {
  const { batchSize = 100, logger = console, initialDelayMs = 0 } = options;
  return startBackoffSweep(async (markActive) => {
    try {
      const enqueued = await postKeywordBackfillService.sweep(dbAdapter, { limit: batchSize });
      if (Number(enqueued) > 0) markActive();
    } catch (error) {
      logger.error?.('[post-keywords] extraction sweep failed:', error.message);
    }
  }, options, {
    defaultIntervalMs: 60 * 1000,
    defaultMaxIntervalMs: 10 * 60 * 1000,
    initialDelayMs,
    canRun: () => !!postKeywordBackfillService && !!dbAdapter,
  });
}

module.exports = PostKeywordBackfillService;
module.exports.startPostExtractionSweep = startPostExtractionSweep;
module.exports.needsExtraction = needsExtraction;
module.exports.EXTRACTION_VERSION = EXTRACTION_VERSION;
