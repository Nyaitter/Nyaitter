'use strict';

// 添付
const attachmentsMethods = {
  // body は FormData をそのまま渡す
  async uploadAttachment(body, options = {}) {
    return this.request('/attachments', {
      method: 'POST',
      body,
      query: { category: options.category },
    });
  },

  async listAttachments(options = {}) {
    return this._list('/attachments', { ...options, limit: options.limit ?? 30 });
  },

  async deleteAttachment(attachmentId) {
    return this.request(`/attachments/${encodeURIComponent(attachmentId)}`, { method: 'DELETE' });
  },
};

module.exports = { attachmentsMethods };
