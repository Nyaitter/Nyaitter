'use strict';

function enc(username) {
  return encodeURIComponent(String(username).trim());
}

// ユーザー / プロフィール / 設定 / フォロー
const usersMethods = {
  async getUser(username) {
    return this.request(`/users/${enc(username)}`);
  },

  async updateUser(username, fields = {}) {
    const body = {};
    if (fields.displayName !== undefined) body.display_name = fields.displayName;
    if (fields.bio !== undefined) body.bio = fields.bio;
    if (fields.iconId !== undefined) body.icon_id = fields.iconId;
    if (fields.bannerId !== undefined) body.banner_id = fields.bannerId;
    if (fields.pinnedId !== undefined) body.pinned_id = fields.pinnedId;
    return this.request(`/users/${enc(username)}`, { method: 'PATCH', body });
  },

  // username には ':me' も指定できる
  async getUserSettings(username) {
    const target = String(username).trim() === ':me' ? ':me' : enc(username);
    return this.request(`/users/${target}/settings`);
  },

  async updateUserSettings(username, fields = {}) {
    const target = String(username).trim() === ':me' ? ':me' : enc(username);
    const body = {};
    if (fields.pushFlags !== undefined) body.push_flags = String(fields.pushFlags);
    if (fields.dmInvitePolicy !== undefined) body.dm_invite_policy = fields.dmInvitePolicy;
    if (fields.groupInvitePolicy !== undefined) body.group_invite_policy = fields.groupInvitePolicy;
    if (fields.receivePostAccessRequest !== undefined) {
      body.receive_post_access_request = fields.receivePostAccessRequest;
    }
    return this.request(`/users/${target}/settings`, { method: 'PATCH', body });
  },

  async getUserPosts(username, options = {}) {
    return this._list(`/users/${enc(username)}/posts`, {
      ...options,
      query: { sort: options.sort },
    });
  },

  async getUserLoves(username, options = {}) {
    return this._list(`/users/${enc(username)}/loves`, options);
  },

  async getUserMedias(username, options = {}) {
    return this._list(`/users/${enc(username)}/medias`, options);
  },

  async getUserBookmarks(username, options = {}) {
    return this._list(`/users/${enc(username)}/bookmarks`, options);
  },

  async getUserFollowers(username, options = {}) {
    return this._list(`/users/${enc(username)}/followers`, options);
  },

  async getUserFollowing(username, options = {}) {
    return this._list(`/users/${enc(username)}/following`, options);
  },

  async followUser(username) {
    return this.request(`/users/${enc(username)}/follow`, { method: 'POST' });
  },

  async unfollowUser(username) {
    return this.request(`/users/${enc(username)}/follow`, { method: 'DELETE' });
  },

  async muteUser(username) {
    return this.request(`/users/${enc(username)}/mute`, { method: 'POST' });
  },

  async unmuteUser(username) {
    return this.request(`/users/${enc(username)}/mute`, { method: 'DELETE' });
  },

  async listMyMutes(options = {}) {
    return this._list('/users/:me/mutes', options);
  },

  async getUserBan(username) {
    return this.request(`/users/${enc(username)}/ban`);
  },

  async reportUser(username, options = {}) {
    return this.request(`/users/${enc(username)}/report`, {
      method: 'POST',
      body: { kind: options.kind, cf_turnstile_response: options.turnstileResponse },
    });
  },

  // プロフィール閲覧リクエスト (access) と閲覧者 (viewers)
  async requestPostAccess(username) {
    return this.request(`/users/${enc(username)}/access`, { method: 'POST' });
  },

  async cancelPostAccess(username) {
    return this.request(`/users/${enc(username)}/access`, { method: 'DELETE' });
  },

  async listPostAccessRequests(username, options = {}) {
    return this._list(`/users/${enc(username)}/accesses`, options);
  },

  async listProfileViewers(username, options = {}) {
    return this._list(`/users/${enc(username)}/viewers`, options);
  },

  async acceptProfileViewer(username, viewerUsername) {
    return this.request(`/users/${enc(username)}/viewers/${enc(viewerUsername)}/accept`, {
      method: 'POST',
    });
  },

  async declineProfileViewer(username, viewerUsername) {
    return this.request(`/users/${enc(username)}/viewers/${enc(viewerUsername)}/decline`, {
      method: 'POST',
    });
  },

  async removeProfileViewer(username, viewerUsername) {
    return this.request(`/users/${enc(username)}/viewers/${enc(viewerUsername)}`, {
      method: 'DELETE',
    });
  },

  // 新規登録の完了。payload は公式クライアントがそのまま渡す登録情報。
  async createUser(payload) {
    return this.request('/users', { method: 'POST', body: payload });
  },
};

module.exports = { usersMethods };
