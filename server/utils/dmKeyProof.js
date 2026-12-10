const config = require('../config');

// そのセッションがキーコードを証明済みかどうか。未設定・未確認は通さない。
// knownMaterial は呼び出し側が取得済みの鍵素材で、渡すと素材の再取得を省く。
async function isDmKeyProved(db, userId, sessionHash, knownMaterial = null) {
  if (!config.dm.e2eEnabled) return true;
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

module.exports = { isDmKeyProved };
