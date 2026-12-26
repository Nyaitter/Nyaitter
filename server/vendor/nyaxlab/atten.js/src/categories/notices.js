'use strict';

// 通知
const noticesMethods = {
  async listNotices(options = {}) {
    return this._list('/notices', options);
  },

  async getUnreadNoticeCount() {
    return this.request('/notices/unread-count');
  },

  async markNoticesReadUpTo(noticeId) {
    return this.request('/notices/read-up-to', { method: 'PUT', body: { notice_id: noticeId } });
  },
};

module.exports = { noticesMethods };
