const config = require('../config');

// そのセッションがキーコードを証明済みかどうか。
// 未設定・未確認は証明済みにしない。暗号化が無効な間は対象外として通す。
async function isDmKeyProved(db, userId, sessionHash) {
  if (!config.dm.e2eEnabled) return true;
  if (typeof db.getDmKeyProofState === 'function') {
    const proof = await db.getDmKeyProofState(userId, sessionHash);
    return Boolean(proof?.configured)
      && Number(proof.proved_version || 0) === Number(proof.version || 0);
  }
  if (typeof db.getDmKeyMaterial !== 'function'
    || typeof db.getDmUnlockState !== 'function') {
    return false;
  }
  const material = await db.getDmKeyMaterial(userId);
  if (!material?.wrapped_private_key) return false;
  const state = await db.getDmUnlockState(userId, sessionHash);
  return Number(state?.proved_version || 0) === Number(material.version || 0);
}

module.exports = { isDmKeyProved };
