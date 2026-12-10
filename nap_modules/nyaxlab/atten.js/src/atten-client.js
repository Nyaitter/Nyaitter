'use strict';

const { AttenClientCore } = require('./client-core');
const { AttenRealtime } = require('./realtime');
const { sessionMethods } = require('./categories/session');
const { usersMethods } = require('./categories/users');
const { chatsMethods } = require('./categories/chats');
const { postsMethods } = require('./categories/posts');
const { noticesMethods } = require('./categories/notices');
const { exploreMethods } = require('./categories/explore');
const { attachmentsMethods } = require('./categories/attachments');
const { accountMethods } = require('./categories/account');

class AttenClient extends AttenClientCore {
  /**
   * リアルタイム接続を開く。
   */
  connectRealtime(options = {}) {
    const wsBase = this.apiBaseUrl.replace(/^http/, 'ws');
    const realtime = new AttenRealtime({
      url: `${wsBase}/ws`,
      cookie: `production_access_token=${this.accessToken}`,
      headers: { Origin: this.webOrigin, 'User-Agent': this.userAgent },
      webSocketFactory: options.webSocketFactory,
    });
    realtime.connect();
    return realtime;
  }
}

Object.assign(
  AttenClient.prototype,
  sessionMethods,
  usersMethods,
  chatsMethods,
  postsMethods,
  noticesMethods,
  exploreMethods,
  attachmentsMethods,
  accountMethods,
);

module.exports = { AttenClient };
