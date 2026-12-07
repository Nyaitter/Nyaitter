'use strict';

const { extractPostKeywords } = require('./PostKeywordService');
const { classifyPostGenres, normalizePostGenres } = require('./PostGenreService');
const { extractViewContent, EXTRACTION_VERSION } = require('../utils/viewContent');

function extractionVersionOf(post) {
  const version = Number(post?.extractionVersion ?? post?.extraction_version);
  return Number.isFinite(version) && version > 0 ? Math.trunc(version) : 0;
}

// 未生成か、検索・抽出の定義の版が古いポストが付け直しの対象。
function needsExtraction(post) {
  if (!post) return false;
  if (post.tagsGeneratedAt == null && post.tags_generated_at == null) return true;
  return extractionVersionOf(post) < EXTRACTION_VERSION;
}

/**
 * 旧投稿に対する主要語生成を、通常の投稿アクションと同じ順次キューで実行する。
 * DB上でtags_generated_atを持つ投稿は、本文が空でも補完済みとして扱う。
 * 主要語はあるがジャンルが無い投稿には、既存の主要語からジャンルだけを補う。
 */
class PostKeywordBackfillService {
  constructor({ postActionQueue, maxPendingPosts = 2000 } = {}) {
    if (!postActionQueue || typeof postActionQueue.enqueue !== 'function') {
      throw new TypeError('Post keyword backfill requires a post action queue');
    }
    this.postActionQueue = postActionQueue;
    this.maxPendingPosts = maxPendingPosts;
    this.pendingPostIds = new Set();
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
            return;
          }
          if (!needsExtraction(currentPost)) {
            // 主要語は現行の定義で生成済み。ジャンルだけが無ければ既存の主要語から分類する。
            if (normalizePostGenres(currentPost.genres).length > 0) return;
            const existingTags = Array.isArray(currentPost.tags) ? currentPost.tags : [];
            await db.updatePost(normalizedId, { genres: classifyPostGenres(existingTags) });
            return;
          }
          const viewContent = extractViewContent(currentPost.content || '');
          const tags = await extractPostKeywords(viewContent);
          await db.updatePost(normalizedId, {
            viewContent,
            view_content: viewContent,
            tags,
            genres: classifyPostGenres(tags),
            tagsGeneratedAt: new Date().toISOString(),
            extractionVersion: EXTRACTION_VERSION,
          });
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
  async sweep(db, { limit = 100 } = {}) {
    if (this.stopped || !db || typeof db.getStaleExtractionPostIds !== 'function') {
      return 0;
    }
    const postIds = await db.getStaleExtractionPostIds(EXTRACTION_VERSION, limit);
    if (!Array.isArray(postIds)) return 0;
    let enqueued = 0;
    for (const postId of postIds) {
      if (this.enqueueById(db, postId)) enqueued += 1;
    }
    return enqueued;
  }

  stop() {
    this.stopped = true;
    this.pendingPostIds.clear();
  }
}

function startPostExtractionSweep(
  postKeywordBackfillService,
  dbAdapter,
  { intervalMs = 60 * 1000, batchSize = 100, logger = console, autoStart = true } = {},
) {
  let running = false;

  const run = async () => {
    if (running || !postKeywordBackfillService || !dbAdapter) return;
    running = true;
    try {
      await postKeywordBackfillService.sweep(dbAdapter, { limit: batchSize });
    } catch (error) {
      logger.error?.('[post-keywords] extraction sweep failed:', error.message);
    } finally {
      running = false;
    }
  };

  if (autoStart) void run();
  const timer = setInterval(() => void run(), intervalMs);
  timer.unref?.();

  return {
    run,
    stop: () => clearInterval(timer),
  };
}

module.exports = PostKeywordBackfillService;
module.exports.startPostExtractionSweep = startPostExtractionSweep;
module.exports.needsExtraction = needsExtraction;
module.exports.EXTRACTION_VERSION = EXTRACTION_VERSION;
