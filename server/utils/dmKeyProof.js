const config = require('../config');
const crypto = require('node:crypto');

function dmKeyProofSubject(principal) {
  if (principal?.tokenType === 'session') return principal.sessionTokenHash || null;
  if (principal?.tokenType === 'bot' && principal.botTokenId) {
    return `bot:${crypto.createHash('sha256').update(String(principal.botTokenId)).digest('hex')}`;
  }
  return null;
}

// その主体がキーコードを証明済みかどうか。未設定・未確認は通さない。
// knownMaterial は呼び出し側が取得済みの鍵素材で、渡すと素材の再取得を省く。
async function isDmKeyProved(db, userId, sessionHash, knownMaterial = null) {
  if (!config.dm.e2eEnabled) return true;
  if (!sessionHash) return false;
  if (knownMaterial && !knownMaterial.wrapped_private_key) return false;
  const proof = knownMaterial
    ? {
      configured: true,
      version: knownMaterial.version,
      proved_version: (await db.getDmUnlockState(userId, sessionHash))?.proved_version,
    }
    : await db.getDmKeyProofState(userId, sessionHash);
  return Boolean(proof?.configured)
    && Number(proof.proved_version || 0) === Number(proof.version || 0);
}

// DMのゲートを通れるかどうか。キーコード未設定のアカウントは、
// allowUnconfigured の主体だけが通れる。設定済みなら証明が要る。
async function isDmKeyGatePassed(db, userId, subject, { allowUnconfigured = false } = {}) {
  if (!config.dm.e2eEnabled) return true;
  const proof = await db.getDmKeyProofState(userId, subject || '');
  if (!proof?.configured) return allowUnconfigured;
  return Boolean(subject)
    && Number(proof.proved_version || 0) === Number(proof.version || 0);
}

async function hasDmKeyAccess(db, principal, knownMaterial = null) {
  const subject = dmKeyProofSubject(principal);
  if (principal?.tokenType === 'session') return Boolean(subject) && isDmKeyProved(db, principal.id, subject, knownMaterial);
  if (knownMaterial) return !knownMaterial.wrapped_private_key
    || (Boolean(subject) && isDmKeyProved(db, principal.id, subject, knownMaterial));
  return isDmKeyGatePassed(db, principal.id, subject, { allowUnconfigured: true });
}

module.exports = { isDmKeyProved, isDmKeyGatePassed, dmKeyProofSubject, hasDmKeyAccess };
