'use strict';

const crypto = require('crypto');
const {
  isOwnedAttachmentKey,
  normalizeContentType,
} = require('../adapters/storage/safeStoragePath');

// attachments はポストに添付するすべての追加コンテンツを指し、ファイルに限定されない。
// 各アタッチメントはポスト内で定義される短い id を持つ。id はシステムが定義するもので、
// ユーザーが決めるものではない。
// ファイルの保存先キーは id とは別の key が担う。投票は type: 'poll' のアタッチメントで、
// 集計データへの参照は poll_id が担う。
const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

function isValidAttachmentId(id) {
  return typeof id === 'string' && ATTACHMENT_ID_PATTERN.test(id);
}

function generateAttachmentId(existingIds = new Set()) {
  let id;
  do {
    id = crypto.randomBytes(8).toString('base64url').slice(0, 11);
  } while (existingIds.has(id));
  return id;
}

function decodeBase64File(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) {
    throw new Error('Invalid base64 file data');
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(value)) {
    throw new Error('Invalid base64 file data');
  }
  return Buffer.from(value, 'base64');
}

function validateAttachmentReferences(attachments, userId) {
  if (!Array.isArray(attachments)) {
    throw new Error('attachments must be an array');
  }

  const seenIds = new Set();
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') {
      throw new Error('Invalid attachment');
    }
    if (attachment.id !== undefined) {
      if (!isValidAttachmentId(attachment.id)) {
        throw new Error('Invalid attachment id');
      }
      if (seenIds.has(attachment.id)) {
        throw new Error('Duplicate attachment id');
      }
      seenIds.add(attachment.id);
    }
    if (attachment.type === 'poll') {
      if (attachment.poll_id !== undefined) {
        if (typeof attachment.poll_id !== 'string' && typeof attachment.poll_id !== 'number') {
          throw new Error('Invalid poll reference');
        }
        continue;
      }
      const options = Array.isArray(attachment.options) ? attachment.options : [];
      if (options.length < 2) {
        throw new Error('投票には最低2つの選択肢が必要です');
      }
      continue;
    }
    if (attachment.data !== undefined) {
      // MIMEタイプはクライアント申告値を保存するだけで、形式による拒否は行わない。
      normalizeContentType(attachment.contentType);
      decodeBase64File(attachment.data);
      continue;
    }
    if (typeof attachment.key !== 'string' || !isOwnedAttachmentKey(attachment.key, userId)) {
      throw new Error('Attachment does not belong to the current user');
    }
  }
}

module.exports = {
  ATTACHMENT_ID_PATTERN,
  isValidAttachmentId,
  generateAttachmentId,
  decodeBase64File,
  validateAttachmentReferences,
};
