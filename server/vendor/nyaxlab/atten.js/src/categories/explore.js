'use strict';

// 探索 / タイムライン / 検索
const exploreMethods = {
  async getExploreMix(options = {}) {
    return this.request('/explore/mix', { query: { limit: options.limit } });
  },

  async getExploreRecent(options = {}) {
    return this._list('/explore/recent', options);
  },

  async getExploreFollowing(options = {}) {
    return this._list('/explore/following', options);
  },

  async getExploreThemes(options = {}) {
    return this._list('/explore/themes', options);
  },

  async getExploreTrend() {
    return this.request('/explore/trend');
  },

  async search(options = {}, pageOptions = {}) {
    const result = await this._requestWithRetry(
      '/explore/search',
      {
        method: 'QUERY',
        body: {
          query: options.query ?? '',
          users: options.users,
          visibility: options.visibility,
          is_reply: options.isReply,
          before: options.before,
          after: options.after,
        },
        cursor: this._pageOptions(pageOptions),
      },
      0,
    );
    return { items: result.data, page: result.page };
  },
};

module.exports = { exploreMethods };
