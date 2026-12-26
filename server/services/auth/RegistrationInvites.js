'use strict';

const { createHash, randomBytes } = require('node:crypto');
const { invalidSignup, signupUnavailable } = require('./PendingSignups');
const CODE_FORMAT = /^nyai_[A-Za-z0-9_-]{32}$/;

function generateSignupInvite() {
  return 'nyai_' + randomBytes(24).toString('base64url');
}

function hashSignupInvite(code) {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

function isInviteRequired(config) {
  return config?.auth?.signupInvites?.required === true;
}

function invalidInvite() {
  return Object.assign(new Error('利用できない招待コードです。'), {
    status: 422, code: 'signup_invite_invalid',
  });
}

function isSignupInviteError(error) {
  return error?.status === 422 && ['signup_invite_required', 'signup_invite_invalid'].includes(error.code);
}

function getSignupInviteHash(context) {
  const rawCode = context.payload?.invite_code;
  if (rawCode == null || rawCode === '') {
    throw Object.assign(new Error('新規登録には招待コードが必要です。'), {
      status: 422, code: 'signup_invite_required',
    });
  }
  const code = typeof rawCode === 'string' && rawCode.length <= 64 ? rawCode.trim() : '';
  if (!CODE_FORMAT.test(code)) throw invalidInvite();
  return hashSignupInvite(code);
}

function resolveExistingUser(user, context) {
  if (context.registrationOnly) throw invalidSignup();
  return user;
}

async function createRegistrationUser(db, userData, context = {}, initialAuthProvider) {
  context.registrationOnly?.assertCurrent();
  if (!isInviteRequired(context.config)) {
    if (context.registrationOnly) throw invalidSignup();
    return await db.createUser(userData);
  }

  const codeHash = getSignupInviteHash(context);
  if (typeof db.createUserWithSignupInvite !== 'function') throw signupUnavailable();
  const user = await db.createUserWithSignupInvite(userData, codeHash, initialAuthProvider);
  if (!user) throw invalidInvite();
  return user;
}

module.exports = {
  generateSignupInvite, hashSignupInvite, isInviteRequired, isSignupInviteError, getSignupInviteHash,
  createRegistrationUser, resolveExistingUser,
};
