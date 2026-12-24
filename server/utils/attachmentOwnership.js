'use strict';

const {
  isDirectUploadKey,
  isOwnedAttachmentKey,
} = require('../adapters/storage/safeStoragePath');
const { resolveStoragePoolUserIds } = require('../services/ImposterService');

// インポスターと親アカウントはひとつのストレージプール（容量を共有するアカウント群）を
// つくる。添付の所有者判定をルートごとに user.id で直書きすると、インポスター操作や
// プール内の既存ファイルを扱うときにずれるため、判定はこのモジュールへ集約する。
//
// 書き込み（アップロード先・削除）は常に操作中アカウント自身のフォルダに限る。
// プールの別アカウントのフォルダに置かれたファイルは上書き・削除しない。
// プール判定は「別アカウントのフォルダにあるファイルを参照・閲覧してよいか」と
// 「差し替え時に自分のフォルダへ新しい保存先を発行するか」に使う。

function normalizeOwnerIds(ownerIds) {
  const list = Array.isArray(ownerIds) ? ownerIds : [ownerIds];
  const ids = [];
  for (const value of list) {
    const id = Number(value);
    if (Number.isSafeInteger(id) && id > 0 && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

// 操作中アカウント（userId）と、そのストレージプールに属するアカウント ID 一覧。
// 通常のユーザーは [自分のみ]、親アカウント・インポスターは [親, ...所有インポスター]。
// db を渡さない・解決に失敗した場合は自分のみに閉じる（権限を広げない）。
async function resolveAttachmentOwnerIds(db, userId, { user = null } = {}) {
  const id = Number(userId);
  if (!Number.isSafeInteger(id) || id <= 0) return [];
  let pool = [];
  if (db) {
    try {
      pool = await resolveStoragePoolUserIds(db, id, { user });
    } catch (_) {
      pool = [];
    }
  }
  return normalizeOwnerIds([id, ...(Array.isArray(pool) ? pool : [])]);
}

function isAttachmentKeyOwnedBy(key, ownerIds) {
  if (typeof key !== 'string') return false;
  return normalizeOwnerIds(ownerIds).some((id) => isOwnedAttachmentKey(key, id));
}

function isDirectUploadKeyOwnedBy(key, ownerIds) {
  if (typeof key !== 'string') return false;
  return normalizeOwnerIds(ownerIds).some((id) => isDirectUploadKey(key, id));
}

module.exports = {
  normalizeOwnerIds,
  resolveAttachmentOwnerIds,
  isAttachmentKeyOwnedBy,
  isDirectUploadKeyOwnedBy,
};
