const crypto = require('crypto');
const config = require('../../config');
const { createKeyedLock } = require('../../utils/keyedLock');
const { claimLastUsedWrite } = require('../../utils/lastUsedWriteThrottle');

// 一覧で返る件数に合わせる。これを超えると管理画面から見えず削除もできない。
const MAX_BOT_TOKENS_PER_USER = 200;
const MAX_BOT_TOKEN_NAME_LENGTH = 100;

// 同じ利用者の発行を直列化し、件数確認と作成の間に割り込まれないようにする。
const runCreateSerialized = createKeyedLock();

function badRequest(message) {
  return Object.assign(new Error(message), { statusCode: 400 });
}

class BotTokenManager {
  constructor({ dbAdapter }) {
    this.db = dbAdapter;
  }

  async createBotToken(userId, options = {}) {
    return runCreateSerialized(String(userId), () => this._createBotToken(userId, options));
  }

  async _createBotToken(userId, options = {}) {
    const rawName = options.name == null ? '' : options.name;
    if (typeof rawName !== 'string' || /[\x00-\x1f\x7f]/.test(rawName)) {
      throw badRequest('Botトークンの名前が正しくありません。');
    }
    const name = rawName.trim() || `Bot Token ${new Date().toISOString().slice(0, 10)}`;
    if ([...name].length > MAX_BOT_TOKEN_NAME_LENGTH) {
      throw badRequest(`Botトークンの名前は${MAX_BOT_TOKEN_NAME_LENGTH}文字以内で入力してください。`);
    }

    if (!this.db || !this.db.createBotToken) {
      throw new Error('DatabaseAdapterがBotトークン機能に対応していません');
    }

    if (typeof this.db.getUserBotTokens === 'function') {
      const existing = await this.db.getUserBotTokens(userId);
      if (Array.isArray(existing) && existing.length >= MAX_BOT_TOKENS_PER_USER) {
        throw badRequest(`Botトークンは最大${MAX_BOT_TOKENS_PER_USER}件までです。不要なトークンを削除してください。`);
      }
    }

    const tokenId = crypto.randomBytes(config.auth.botTokenIdBytes).toString('hex');
    const rawToken = crypto.randomBytes(config.auth.sessionTokenBytes).toString('hex');
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    await this.db.createBotToken(userId, tokenId, tokenHash, name);

    const fullToken = `${config.auth.botTokenPrefix}${tokenId}_${rawToken}`;

    return {
      token: fullToken,
      tokenId,
      name,
      createdAt: new Date(),
    };
  }

  async validateBotToken(token) {
    if (!token || !token.startsWith(config.auth.botTokenPrefix) || !this.db) return null;

    const prefix = config.auth.botTokenPrefix;
    if (!token.startsWith(prefix)) return null;

    const withoutPrefix = token.slice(prefix.length);
    const parts = withoutPrefix.split('_');
    if (parts.length !== 2) return null;

    const tokenId = parts[0];
    const rawToken = parts[1];
    const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

    const record = await this.db.getBotTokenById(tokenId);
    if (!record || record.tokenHash !== tokenHash) return null;

		if (this.db.updateBotTokenLastUsed
			&& claimLastUsedWrite(`bot-token:${tokenId}`, record.lastUsedAt)) {
			void this.db.updateBotTokenLastUsed(tokenId).catch(() => {});
		}

    return {
      userId: record.userId,
      tokenId: record.tokenId,
      name: record.name,
      isBot: true,
    };
  }

  async getUserBotTokens(userId) {
    if (!this.db || !this.db.getUserBotTokens) return [];
    return this.db.getUserBotTokens(userId);
  }

  async revokeBotToken(userId, tokenId) {
    if (!this.db || !this.db.revokeBotToken) return false;
    return this.db.revokeBotToken(userId, tokenId);
  }

  async revokeAllBotTokens(userId) {
    return 0;
  }
}

module.exports = BotTokenManager;
module.exports.MAX_BOT_TOKENS_PER_USER = MAX_BOT_TOKENS_PER_USER;
module.exports.MAX_BOT_TOKEN_NAME_LENGTH = MAX_BOT_TOKEN_NAME_LENGTH;
