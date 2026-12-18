'use strict';

const { createHash, randomBytes } = require('node:crypto');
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

async function createRegistrationUser(db, userData, context = {}, initialAuthProvider) {
  if (!isInviteRequired(context.config)) return await db.createUser(userData);

  const rawCode = context.payload?.invite_code;
  if (rawCode == null || rawCode === '') {
    throw Object.assign(new Error('新規登録には招待コードが必要です。'), {
      status: 422, code: 'signup_invite_required',
    });
  }
  const code = typeof rawCode === 'string' && rawCode.length <= 64 ? rawCode.trim() : '';
  const invalid = () => Object.assign(new Error('利用できない招待コードです。'), {
    status: 422, code: 'signup_invite_invalid',
  });
  if (!CODE_FORMAT.test(code)) throw invalid();
  if (typeof db.createUserWithSignupInvite !== 'function') {
    // The instance must never fall back to open registration in invite-only mode.
    throw Object.assign(new Error('新規登録は現在利用できません。'), {
      status: 503, code: 'signup_unavailable',
    });
  }
  const user = await db.createUserWithSignupInvite(userData, hashSignupInvite(code), initialAuthProvider);
  if (!user) throw invalid();
  return user;
}

module.exports = { generateSignupInvite, hashSignupInvite, isInviteRequired, createRegistrationUser };
