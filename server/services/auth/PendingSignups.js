'use strict';

const { createHash, randomBytes } = require('node:crypto');

const TTL_MS = 10 * 60 * 1000;
const MAX_PENDING = 256;
const TOKEN_FORMAT = /^[A-Za-z0-9_-]{43}$/;
const isSignupToken = value => typeof value === 'string' && TOKEN_FORMAT.test(value);
const makeSignupToken = () => randomBytes(32).toString('base64url');
const digest = value => createHash('sha256').update(value).digest('hex');

const profileFields = {
  scratch: ['scratchUsername'],
  email: ['email'],
  whatsapp: ['phone'],
  atten: ['attenId', 'displayName'],
  telegram: ['telegram_id', 'username', 'first_name', 'last_name', 'photo_url'],
  nyaitter: ['name', 'icon_data', 'me', 'header_image', 'scid', 'handle', 'handle_id'],
  google: ['sub', 'name', 'email', 'email_verified', 'picture'],
  microsoft: ['sub', 'name', 'email', 'email_verified', 'picture'],
  github: ['sub', 'name', 'email', 'email_verified', 'picture'],
};

function pickFields(input, fields, maxLength) {
  return Object.fromEntries(fields.flatMap(key => {
    const value = input?.[key];
    if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)
      || (typeof value === 'string' && value.length <= maxLength)) {
      return [[key, value]];
    }
    return [];
  }));
}

function invalidSignup() {
  return Object.assign(new Error('新規登録を続けられません。もう一度認証してください。'), {
    status: 400, code: 'signup_pending_invalid',
  });
}

function signupUnavailable() {
  return Object.assign(new Error('新規登録は現在利用できません。'), {
    status: 503, code: 'signup_unavailable',
  });
}

class PendingSignups {
  constructor() {
    this.records = new Map();
  }

  issue(provider, browserBinding, authResult, name) {
    if (!isSignupToken(browserBinding) || !Object.hasOwn(profileFields, provider)) throw signupUnavailable();
    const identity = pickFields(authResult.identity, ['authProvider', 'externalId', 'scid', 'name', 'providerDomain'], 1024);
    if (identity.authProvider !== provider || !(identity.externalId || identity.scid)) throw signupUnavailable();
    const profile = authResult.profile ? pickFields(authResult.profile, profileFields[provider], 8192) : null;

    // 同一身元の保留記録は1件だけ持つ。再検証では古い記録を置き換える。
    const identityKey = `${provider}\0${identity.externalId || identity.scid}`;
    for (const [key, existing] of this.records) {
      if (existing.identityKey === identityKey) {
        clearTimeout(existing.timer);
        this.records.delete(key);
      }
    }
    if (this.records.size >= MAX_PENDING) throw signupUnavailable();
    const token = makeSignupToken();
    const key = digest(token);
    const record = {
      provider,
      identityKey,
      bindingHash: digest(browserBinding),
      authResult: { success: true, identity, profile },
      name: typeof name === 'string' && name.length <= 1024 ? name : undefined,
      expiresAt: Date.now() + TTL_MS,
      busy: false,
    };
    record.timer = setTimeout(() => this.records.delete(key), TTL_MS);
    record.timer.unref();
    this.records.set(key, record);
    return token;
  }

  take(provider, browserBinding, token) {
    if (!isSignupToken(token) || !isSignupToken(browserBinding)) throw invalidSignup();
    const key = digest(token);
    const record = this.records.get(key);
    if (!record || record.provider !== provider || record.bindingHash !== digest(browserBinding)
      || record.expiresAt <= Date.now()) throw invalidSignup();
    if (record.busy) {
      throw Object.assign(new Error('新規登録の処理中です。少し待ってからお試しください。'), {
        status: 409, code: 'signup_pending_in_progress',
      });
    }
    record.busy = true;
    return {
      authResult: structuredClone(record.authResult),
      name: record.name,
      assertCurrent: () => {
        if (record.expiresAt <= Date.now()) throw invalidSignup();
      },
      finish: retry => {
        if (retry && record.expiresAt > Date.now()) {
          record.busy = false;
        } else {
          clearTimeout(record.timer);
          this.records.delete(key);
        }
      },
    };
  }
}

module.exports = { PendingSignups, TTL_MS, makeSignupToken, isSignupToken, invalidSignup, signupUnavailable };
