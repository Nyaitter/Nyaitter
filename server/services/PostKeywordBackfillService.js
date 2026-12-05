'use strict';

const { extractPostKeywords } = require('./PostKeywordService');
const { classifyPostGenres, normalizePostGenres } = require('./PostGenreService');
const { extractViewContent } = require('../utils/viewContent');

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
    const needsKeywords = post.tagsGeneratedAt == null && post.tags_generated_at == null;
    // 分類しても付かない投稿を繰り返しキューへ入れないよう、付く見込みがある場合だけ補う。
    const needsGenres = normalizePostGenres(post.genres).length === 0
      && classifyPostGenres(Array.isArray(post.tags) ? post.tags : []).length > 0;
    if (!needsKeywords && !needsGenres) {
      return false;
    }
    const postId = Number(post.id);
    if (!Number.isSafeInteger(postId) || postId <= 0 || this.pendingPostIds.has(postId)) {
      return false;
    }
    if (this.pendingPostIds.size >= this.maxPendingPosts) {
      console.warn('[post-keywords] backfill queue is full; skipping post', postId);
      return false;
    }

    this.pendingPostIds.add(postId);
    try {
      this.postActionQueue.enqueue('post-keyword-backfill', async () => {
        try {
          const currentPost = await db.getPostById(postId);
          if (!currentPost) {
            return;
          }
          if (currentPost.tagsGeneratedAt != null || currentPost.tags_generated_at != null) {
            // 主要語は補完済み。ジャンルだけが無ければ既存の主要語から分類する。
            if (normalizePostGenres(currentPost.genres).length > 0) return;
            const existingTags = Array.isArray(currentPost.tags) ? currentPost.tags : [];
            await db.updatePost(postId, { genres: classifyPostGenres(existingTags) });
            return;
          }
          const viewContent = extractViewContent(currentPost.content || '');
          const tags = await extractPostKeywords(viewContent);
          await db.updatePost(postId, {
            viewContent,
            view_content: viewContent,
            tags,
            genres: classifyPostGenres(tags),
            tagsGeneratedAt: new Date().toISOString(),
          });
        } finally {
          this.pendingPostIds.delete(postId);
        }
      });
      return true;
    } catch (error) {
      this.pendingPostIds.delete(postId);
      if (error.statusCode === 503) {
        console.warn('[post-keywords] backfill enqueue skipped:', error.message);
        return false;
      }
      throw error;
    }
  }

  stop() {
    this.stopped = true;
    this.pendingPostIds.clear();
  }
}

module.exports = PostKeywordBackfillService;
