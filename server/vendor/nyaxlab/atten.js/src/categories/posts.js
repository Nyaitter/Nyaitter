'use strict';

function pollBody(poll) {
  return { options: poll.options, duration_minutes: poll.durationMinutes };
}

// 投稿
const postsMethods = {
  async getPost(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}`);
  },

  async createPost(content, options = {}) {
    const body = { content, quote_id: options.quoteId ?? null, visibility: options.visibility };
    if (options.attachmentIds && options.attachmentIds.length > 0) {
      body.attachment_ids = options.attachmentIds;
    }
    if (options.poll) body.poll = pollBody(options.poll);
    if (options.theme) body.theme = { name: options.theme.name, data: options.theme.data };
    return this.request('/posts', { method: 'POST', body });
  },

  async replyToPost(postId, content, options = {}) {
    const body = { content, visibility: options.visibility };
    if (options.attachmentIds && options.attachmentIds.length > 0) {
      body.attachment_ids = options.attachmentIds;
    }
    if (options.poll) body.poll = pollBody(options.poll);
    return this.request(`/posts/${encodeURIComponent(postId)}/reply`, { method: 'POST', body });
  },

  async editPost(postId, content) {
    return this.request(`/posts/${encodeURIComponent(postId)}`, {
      method: 'PATCH',
      body: { content },
    });
  },

  async deletePost(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}`, { method: 'DELETE' });
  },

  async getPostReplies(postId, options = {}) {
    return this._list(`/posts/${encodeURIComponent(postId)}/replies`, options);
  },

  async getPostQuotes(postId, options = {}) {
    return this._list(`/posts/${encodeURIComponent(postId)}/quotes`, options);
  },

  async getPostReposts(postId, options = {}) {
    return this._list(`/posts/${encodeURIComponent(postId)}/reposts`, options);
  },

  async getPostLoves(postId, options = {}) {
    return this._list(`/posts/${encodeURIComponent(postId)}/loves`, options);
  },

  async getPostParents(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/parents`);
  },

  async getPostHistory(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/history`);
  },

  async lovePost(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/love`, { method: 'POST' });
  },

  async unlovePost(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/love`, { method: 'DELETE' });
  },

  async repostPost(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/repost`, { method: 'POST' });
  },

  async unrepostPost(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/repost`, { method: 'DELETE' });
  },

  async bookmarkPost(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/bookmark`, { method: 'POST' });
  },

  async unbookmarkPost(postId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/bookmark`, { method: 'DELETE' });
  },

  async votePoll(postId, optionId) {
    return this.request(`/posts/${encodeURIComponent(postId)}/poll/vote`, {
      method: 'POST',
      body: { option_id: optionId },
    });
  },

  async reportPost(postId, options = {}) {
    return this.request(`/posts/${encodeURIComponent(postId)}/report`, {
      method: 'POST',
      body: { kind: options.kind, cf_turnstile_response: options.turnstileResponse },
    });
  },
};

module.exports = { postsMethods };
