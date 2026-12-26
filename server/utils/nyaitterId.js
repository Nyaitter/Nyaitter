'use strict';

function isNamespacedNyaitterId(provider, externalId) {
  return provider === 'nyaitter' && typeof externalId === 'string' && externalId.includes(':');
}

function selectNyaitterId(id, provider, externalId) {
  // 修飾された認証IDは表示せず、ローカルの番号を使う。
  if (provider === 'nyaitter' && externalId != null && !isNamespacedNyaitterId(provider, externalId)) {
    return externalId;
  }
  return id;
}

module.exports = { isNamespacedNyaitterId, selectNyaitterId };
