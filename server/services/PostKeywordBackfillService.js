'use strict';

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
          const currentPost = await db.getPostById(normalizedId);
          if (!currentPost) {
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
            const updated = await db.updatePost(normalizedId, { genres });
            timelineCacheManager.updatePost(updated || { ...currentPost, genres });
            invalidateSerializedPost(normalizedId);
            this.failuresByPostId.delete(normalizedId);
            return;
          }
          const sourceContent = String(currentPost.content || '');
          const viewContent = extractViewContent(sourceContent);
          const tags = await extractPostKeywords(viewContent);
          // 抽出中に編集されていたら、古い本文から作った主要語は書き込まない。
          // 編集側で主要語も付け直されている。
          const latestPost = await db.getPostById(normalizedId).catch(() => null);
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
          const updated = await db.updatePost(normalizedId, updateFields);
          timelineCacheManager.updatePost(updated || { ...currentPost, ...updateFields });
          invalidateSerializedPost(normalizedId);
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
  {
    intervalMs = 60 * 1000,
    maxIntervalMs = 10 * 60 * 1000,
    batchSize = 100,
    logger = console,
    autoStart = true,
    initialDelayMs = 0,
    setTimer = setTimeout,
    clearTimer = clearTimeout,
  } = {},
) {
  const baseIntervalMs = Math.max(1, Number(intervalMs) || 60 * 1000);
  const maxMs = Math.max(baseIntervalMs, Number(maxIntervalMs) || 10 * 60 * 1000);
  let currentIntervalMs = baseIntervalMs;
  let running = false;
  let stopped = false;
  let timer = null;

  const schedule = () => {
    if (stopped || !autoStart) return;
    if (timer) clearTimer(timer);
    timer = setTimer(() => void run(), currentIntervalMs);
    timer.unref?.();
  };

  const run = async () => {
    if (running || !postKeywordBackfillService || !dbAdapter) return;
    running = true;
    let active = false;
    try {
      const enqueued = await postKeywordBackfillService.sweep(dbAdapter, { limit: batchSize });
      active = Number(enqueued) > 0;
    } catch (error) {
      logger.error?.('[post-keywords] extraction sweep failed:', error.message);
    } finally {
      running = false;
    }
    currentIntervalMs = active
      ? baseIntervalMs
      : Math.min(maxMs, currentIntervalMs * 2);
    schedule();
  };

  if (autoStart) {
    const delayMs = Math.max(0, Number(initialDelayMs) || 0);
    if (delayMs > 0) {
      timer = setTimer(() => void run(), delayMs);
      timer.unref?.();
    } else {
      void run();
    }
  }

  return {
    run,
    stop: () => {
      stopped = true;
      if (timer) clearTimer(timer);
      timer = null;
    },
  };
}

module.exports = PostKeywordBackfillService;
module.exports.startPostExtractionSweep = startPostExtractionSweep;
module.exports.needsExtraction = needsExtraction;
module.exports.EXTRACTION_VERSION = EXTRACTION_VERSION;
