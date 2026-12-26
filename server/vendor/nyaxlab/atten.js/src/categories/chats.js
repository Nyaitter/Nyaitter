'use strict';

const { AttenApiError } = require('../errors');

function enc(value) {
  return encodeURIComponent(String(value).trim());
}

// チャット / DM
const chatsMethods = {
  async listChats(options = {}) {
    return this._list('/chats', options);
  },

  async getChat(channelId) {
    return this.request(`/chats/${encodeURIComponent(channelId)}`);
  },

  async createGroupChat(title) {
    return this.request('/chats', { method: 'POST', body: { title } });
  },

  async updateChat(channelId, fields = {}) {
    const body = {};
    if (fields.title !== undefined) body.title = fields.title;
    if (fields.everyoneCanInvite !== undefined) body.everyone_can_invite = fields.everyoneCanInvite;
    if (fields.iconId !== undefined) body.icon_id = fields.iconId;
    return this.request(`/chats/${encodeURIComponent(channelId)}`, { method: 'PATCH', body });
  },

  async deleteChat(channelId) {
    return this.request(`/chats/${encodeURIComponent(channelId)}`, { method: 'DELETE' });
  },

  async listChatMembers(channelId, options = {}) {
    return this._list(`/chats/${encodeURIComponent(channelId)}/members`, options);
  },

  async addChatMember(channelId, username) {
    return this.request(`/chats/${encodeURIComponent(channelId)}/members/${enc(username)}`, {
      method: 'POST',
    });
  },

  async removeChatMember(channelId, username) {
    return this.request(`/chats/${encodeURIComponent(channelId)}/members/${enc(username)}`, {
      method: 'DELETE',
    });
  },

  async joinChat(channelId) {
    return this.request(`/chats/${encodeURIComponent(channelId)}/members/:me`, {
      method: 'PATCH',
      body: { is_joined: true },
    });
  },

  async leaveChat(channelId) {
    return this.request(`/chats/${encodeURIComponent(channelId)}/members/:me`, {
      method: 'DELETE',
    });
  },

  async transferChatOwner(channelId, targetUserId) {
    return this.request(`/chats/${encodeURIComponent(channelId)}/owner`, {
      method: 'PUT',
      body: { target_user_id: targetUserId },
    });
  },

  async getUnreadChatCount() {
    return this.request('/chats/unread-count');
  },

  async markChatRead(channelId) {
    return this.request(`/chats/${encodeURIComponent(channelId)}/read`, { method: 'POST' });
  },

  async getDirectChat(username) {
    return this.request(`/users/${enc(username)}/chat`);
  },

  async createDirectChat(username) {
    return this.request(`/users/${enc(username)}/chat`, { method: 'POST' });
  },

  async getOrCreateDirectChat(username) {
    try {
      return await this.getDirectChat(username);
    } catch (error) {
      if (!(error instanceof AttenApiError) || error.status !== 404) throw error;
    }
    try {
      return await this.createDirectChat(username);
    } catch (error) {
      if (error instanceof AttenApiError && error.status === 409) {
        return this.getDirectChat(username);
      }
      throw error;
    }
  },

  async listMessages(channelId, options = {}) {
    return this._list(`/chats/${encodeURIComponent(channelId)}/messages`, options);
  },

  async getMessage(messageId) {
    return this.request(`/messages/${encodeURIComponent(messageId)}`);
  },

  async sendMessage(channelId, content, options = {}) {
    return this.request(`/chats/${encodeURIComponent(channelId)}/messages`, {
      method: 'POST',
      body: {
        content,
        attachment_ids: options.attachmentIds ?? [],
        reply_id: options.replyId ?? null,
      },
    });
  },

  async deleteMessage(messageId) {
    return this.request(`/messages/${encodeURIComponent(messageId)}`, { method: 'DELETE' });
  },

  async sendDirectMessage(username, content, options = {}) {
    const chat = await this.getOrCreateDirectChat(username);
    const channelId = chat && chat.id;
    if (channelId == null) {
      throw new Error('direct chat response did not include a channel id');
    }
    return this.sendMessage(channelId, content, options);
  },
};

module.exports = { chatsMethods };
