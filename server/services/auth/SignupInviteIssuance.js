'use strict';

const { generateSignupInvite, hashSignupInvite } = require('./RegistrationInvites');

function signupInviteIssuanceError(db, settings) {
  if (settings?.required !== true) return 'invite_issuance_disabled';
  if (typeof db?.issueSignupInvite !== 'function') return 'invite_issuance_unavailable';
  return null;
}

async function issueSignupInvite(db, settings, issuerUserId) {
  const unavailable = signupInviteIssuanceError(db, settings);
  if (unavailable) throw Object.assign(new Error(unavailable), { code: unavailable });

  const code = generateSignupInvite();
  const { expiresAt } = await db.issueSignupInvite({
    codeHash: hashSignupInvite(code),
    issuerUserId,
    expiresInSeconds: settings.expiresInSeconds,
    verifiedLimit: settings.verifiedLimit,
  });
  return { code, expiresAt };
}

module.exports = { signupInviteIssuanceError, issueSignupInvite };
