'use strict';

const BaseAuthProvider = require('./BaseAuthProvider');
const AttenCodeService = require('../AttenCodeService');
const AttenDmService = require('../AttenDmService');

class AttenAuthProvider extends BaseAuthProvider {
constructor() {
super();
this.codeService = new AttenCodeService();
this.dmService = new AttenDmService();
}

get name() {
return 'atten';
}

get displayName() {
return 'Atten';
}

_methodConfig(config) {
return config?.auth?.methods?.atten || {};
}

isEnabled(config) {
const method = this._methodConfig(config);
this.dmService.config = config;
return Boolean(method.enabled && this.dmService.isConfigured());
}

getPublicConfig(config, req = null) {
const method = this._methodConfig(config);
return {
name: this.name,
displayName: this.displayName,
enabled: this.isEnabled(config, req),
allowSignup: this.isSignupAllowed(config, req),
codeLength: Number(method.codeLength) || 6,
turnstileRequired: Boolean(config?.turnstile?.enabled),
};
}

async initiate(req, payload = {}, context = {}) {
const { config, verifyTurnstile} = context;
const method = this._methodConfig(config);
const attenId = this.codeService.normalizeAttenId(payload.attenId?? payload.id?? payload.username);

if (!attenId) {
const err = new Error('AttenのIDを入力してください。');
err.status = 400;
throw err;
}
if (!this.codeService.isValidAttenId(attenId)) {
const err = new Error('AttenのIDの形式が正しくありません。');
err.status = 400;
throw err;
}

if (config?.turnstile?.enabled && typeof verifyTurnstile === 'function') {
const turnstileResult = await verifyTurnstile(payload.turnstile_token);
if (turnstileResult.success!== true) {
const err = new Error('Turnstileチャレンジを完了してください。');
err.status = 403;
err.code = 'turnstile_required';
throw err;
}
}

this.codeService.config = config;
const { code, sessionToken, expiresAt, expiresIn} = this.codeService.generateCode(attenId, {
expiryMinutes: Number(method.codeExpiryMinutes) || 10,
codeLength: Number(method.codeLength) || 6,
});

this.dmService.config = config;
try {
await this.dmService.sendDirectMessages(attenId, ['ログイン認証コード:', code]);
} catch (err) {
this.codeService.consumeCode(attenId);
throw err;
}

return {
success: true,
attenId,
session_token: sessionToken,
expiresAt,
expiresIn,
message: '認証コードを Atten の DM に送信しました。',
};
}

async verify(req, payload = {}, context = {}) {
const { config, verifyTurnstile} = context;
const attenId = this.codeService.normalizeAttenId(payload.attenId?? payload.id?? payload.username);
const { code} = payload;

if (!attenId ||!code) {
const err = new Error('AttenのIDと認証コードを入力してください。');
err.status = 400;
throw err;
}

if (config?.turnstile?.enabled && typeof verifyTurnstile === 'function') {
const turnstileResult = await verifyTurnstile(payload.turnstile_token);
if (turnstileResult.success!== true) {
const err = new Error('Turnstileチャレンジを完了してください。');
err.status = 403;
err.code = 'turnstile_required';
throw err;
}
}

const result = this.codeService.verifyCode(attenId, code, { consume: false, sessionToken: payload.session_token});
if (!result.success) {
const err = new Error(result.reason || '認証コードの検証に失敗しました。');
err.status = 400;
throw err;
}

const providedName = payload.name? String(payload.name).trim(): null;
let displayName = null;
if (!providedName) {
this.dmService.config = config;
displayName = await this.dmService.getDisplayName(attenId);
}

return {
success: true,
identity: {
authProvider: 'atten',
externalId: attenId,
name: providedName || displayName || attenId,
},
profile: {
attenId,
displayName,
},
};
}

consumeVerification(authResult) {
if (authResult?.identity?.externalId) {
this.codeService.consumeCode(authResult.identity.externalId);
}
}

// Atten ID はコードの保管キーと同じく小文字化して照合する。
normalizeDestination(value) {
return this.codeService.normalizeAttenId(value).toLowerCase();
}

async resolveUser(db, authResult, context = {}) {
const providedName = String(context.payload?.name || context.payload?.username || '').trim();
let user;
try {
user = await super.resolveUser(db, authResult, context);
} catch (err) {
const message = String(err?.message || '');
const isNameTooLong = err?.status === 400 && message.includes('ユーザー名は');
if (!providedName && isNameTooLong) {
const fallback = new Error('ユーザー名を設定してください。');
fallback.status = 400;
fallback.code = 'username_required';
throw fallback;
}
throw err;
}
if (authResult?.identity?.externalId) {
this.codeService.consumeCode(authResult.identity.externalId);
}
return user;
}
}

module.exports = AttenAuthProvider;
