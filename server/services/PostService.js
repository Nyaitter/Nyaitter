const { extractViewContent } = require('../utils/viewContent');
const { updateUserReaction } = require('../utils/UserReactionCache');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const { generateAttachmentId, isValidAttachmentId } = require('../utils/attachments');

class PostService {
  constructor({ dbAdapter, storageAdapter }) {
    this.db = dbAdapter;
    this.storage = storageAdapter;
  }

  /**
   * attachments はポストに添付するすべての追加コンテンツで、ファイルに限定されない。
   * 受け付ける形式:
   * - raw files: { buffer, fileName, contentType, id? }
   * - アップロード済みファイル: { id, key, type, name }
   * - 投票: { id, type: 'poll' }。集計データへの参照 poll_id は作成後に付く。
   */
  async createPost({ userId, content, viewContent = null, tags = [], genres = [], tagsGeneratedAt = null, extractionVersion = null, attachments = [], mask = false, maskReason = null, mask_reason = null, lock = false, announcement = false, groupId = null, groupAnnouncement = false, replyControl = 'everyone', reply_control = 'everyone', replyTo = null, repostTo = null, scheduledAt = null }) {
    const attachmentData = [];
    const uploadedKeys = [];
    const usedAttachmentIds = new Set();
    const takeAttachmentId = (att) => {
      const id = isValidAttachmentId(att.id) && !usedAttachmentIds.has(att.id)
        ? att.id
        : generateAttachmentId(usedAttachmentIds);
      usedAttachmentIds.add(id);
      return id;
    };
    const normalizedViewContent = viewContent != null ? String(viewContent) : extractViewContent(content);
    const normalizedReplyControl = String(replyControl || reply_control || 'everyone');

    try {
      for (const att of attachments) {
        if (att.type === 'poll') {
          attachmentData.push({ id: takeAttachmentId(att), type: 'poll' });
          continue;
        }

        // 先に /uploads で所有者検証済みのファイルは、key の参照だけで投稿へ関連付ける。
        if (att.key) {
          const type = att.type || (att.contentType?.startsWith('image/') ? 'image' : (att.contentType?.startsWith('video/') ? 'video' : 'file'));
          attachmentData.push({
            id: takeAttachmentId(att),
            key: att.key,
            type,
            name: att.name || att.fileName || '添付ファイル',
            ...(type === 'image' && Number.isInteger(att.width) && att.width > 0 && Number.isInteger(att.height) && att.height > 0
              ? { width: att.width, height: att.height }
              : {}),
            ...(att.mask ? { mask: true } : {}),
          });
          continue;
        }

        if (!att.buffer || !this.storage) {
          throw new Error('Invalid attachment or unavailable storage adapter');
        }

        const uploaded = await this.storage.upload({
          file: att.buffer,
          fileName: att.fileName,
          contentType: att.contentType,
          folder: `attachments/${userId}`,
        });
        uploadedKeys.push(uploaded.id);
        attachmentData.push({
          id: takeAttachmentId(att),
          key: uploaded.id,
          type: att.contentType?.startsWith('image/') ? 'image' : (att.contentType?.startsWith('video/') ? 'video' : 'file'),
          name: att.fileName,
          ...(Number.isInteger(uploaded.width) && uploaded.width > 0 && Number.isInteger(uploaded.height) && uploaded.height > 0
            ? { width: uploaded.width, height: uploaded.height }
            : {}),
          ...(att.mask ? { mask: true } : {}),
        });
      }

      return await this.db.createPost({
        userId,
        content,
        viewContent: normalizedViewContent,
        view_content: normalizedViewContent,
        tags,
        genres,
        tagsGeneratedAt,
        extractionVersion,
        attachments: attachmentData.length > 0 ? attachmentData : null,
        mask,
        maskReason: maskReason ?? mask_reason ?? null,
        mask_reason: maskReason ?? mask_reason ?? null,
        lock,
        announcement,
        groupId,
        groupAnnouncement,
        scheduledAt,
        replyControl: normalizedReplyControl,
        reply_control: normalizedReplyControl,
        replyTo,
        repostTo,
      });
    } catch (error) {
		if (this.storage && uploadedKeys.length > 0) {
			try {
				if (typeof this.storage.deleteMany === 'function') {
					await this.storage.deleteMany(uploadedKeys);
				} else if (typeof this.storage.delete === 'function') {
					await Promise.all(uploadedKeys.map((key) => this.storage.delete(key)));
				}
			} catch (cleanupError) {
				console.warn('[PostService] Attachment cleanup failed:', cleanupError.message);
			}
		}
      throw error;
    }
  }

  async getPost(postId) {
    return this.db.getPostById(postId);
  }

  async getPostDetail(postId, currentUserId = null) {
    if (!this.db.getPostDetail) {
      const post = await this.db.getPostById(postId);
      return post;
    }
    return this.db.getPostDetail(postId, currentUserId);
  }

  async toggleLike(userId, postId) {
    if (!this.db.toggleLike) {
      throw new Error('DatabaseAdapter does not support likes yet');
    }

    const result = await this.db.toggleLike(userId, postId);
    updateUserReaction(this.db,userId,postId,'like',result.liked);
    timelineCacheManager.updatePostMetrics(postId, {
      like_count: result.count,
      likeCount: result.count,
    });
    await require('./ReputationService').syncPostTrust(this.db,postId);
    return result;
  }

  async getLikeCount(postId) {
    if (!this.db.getLikeCount) {
      return 0;
    }
    return this.db.getLikeCount(postId);
  }

  async toggleStar(userId, postId) {
    if (!this.db.toggleStar) {
      throw new Error('DatabaseAdapter does not support stars yet');
    }
    const result = await this.db.toggleStar(userId, postId);
    updateUserReaction(this.db,userId,postId,'star',result.starred);
    timelineCacheManager.updatePostMetrics(postId, {
      star_count: result.count,
      starCount: result.count,
    });
    await require('./ReputationService').syncPostTrust(this.db,postId);
    return result;
  }

  async getStarCount(postId) {
    if (!this.db.getStarCount) return 0;
    return this.db.getStarCount(postId);
  }
}

module.exports = PostService;
