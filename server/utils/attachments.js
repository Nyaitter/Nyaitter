'use strict';

const { normalizeAlt } = require('./postOptions');
const crypto = require('crypto');
const config = require('../config');
const {
  normalizeContentType,
} = require('../adapters/storage/safeStoragePath');
const { isAttachmentKeyOwnedBy } = require('./attachmentOwnership');

// attachments はポストに添付するすべての追加コンテンツを指し、ファイルに限定されない。
// 各アタッチメントはポスト内で定義される短い id を持つ。id はシステムが定義するもので、
// ユーザーが決めるものではない。
// ファイルの保存先キーは id とは別の key が担う。投票は type: 'poll' のアタッチメントで、
// 集計データへの参照は poll_id が担う。
const ATTACHMENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;

function isValidAttachmentId(id) {
  return typeof id === 'string' && ATTACHMENT_ID_PATTERN.test(id);
}

// 添付の表示名と種別は保存前にここでそろえる。受け取ったオブジェクトを
// そのまま保存すると、任意の項目や際限のない文字列がポストやDMに残り、
// 閲覧者全員へ配られてしまう。
const ATTACHMENT_TYPES = new Set(['image', 'video', 'audio', 'file']);

function cleanAttachmentName(value) {
  const name = typeof value === 'string'
    ? value.replace(/[\u0000-\u001F\u007F]/g, ' ').trim().slice(0, 255)
    : '';
  return name || '添付ファイル';
}

function normalizeAttachmentType(type, contentType) {
  if (ATTACHMENT_TYPES.has(type)) return type;
  const normalized = normalizeContentType(contentType);
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('video/')) return 'video';
  if (normalized.startsWith('audio/')) return 'audio';
  return 'file';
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

// userId は単一のユーザー ID でも、ストレージプールの所有者 ID 配列でもよい。
function isOwnedStorageKeyId(id, userId) {
  if (typeof id !== 'string') return false;
  try {
    return isAttachmentKeyOwnedBy(id, userId);
  } catch (_) {
    return false;
  }
}

// 旧クライアントは保存先キーを id として送り、key を送らない。
// その形は自分のキーである場合に限り、短い id と key に分け直す。
// それ以外は validateAttachmentReferences が従来どおり拒否する。
function normalizeLegacyAttachmentReferences(attachments, userId) {
  const renamed = new Map();
  if (!Array.isArray(attachments)) return renamed;
  const usedIds = new Set();
  for (const attachment of attachments) {
    if (attachment && typeof attachment === 'object'
      && typeof attachment.id === 'string' && isValidAttachmentId(attachment.id)) {
      usedIds.add(attachment.id);
    }
  }
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== 'object') continue;
    if (attachment.type === 'poll') continue;
    if (attachment.data !== undefined) continue;
    if (typeof attachment.key === 'string' && attachment.key) continue;
    if (typeof attachment.id !== 'string' || isValidAttachmentId(attachment.id)) continue;
    if (!isOwnedStorageKeyId(attachment.id, userId)) continue;
    const newId = generateAttachmentId(usedIds);
    renamed.set(attachment.id, newId);
    attachment.key = attachment.id;
    attachment.id = newId;
  }
  return renamed;
}

function rewriteLegacyAttachReferences(content, renamed) {
  if (typeof content !== 'string' || !renamed || renamed.size === 0) return content;
  let rewritten = content;
  for (const [oldId, newId] of renamed) {
    rewritten = rewritten.split(`[attach=${oldId} /]`).join(`[attach=${newId} /]`);
    rewritten = rewritten.split(`[attach=${oldId}/]`).join(`[attach=${newId}/]`);
    rewritten = rewritten.split(`[attach=${oldId}]`).join(`[attach=${newId}]`);
  }
  return rewritten;
}

function validateAttachmentReferences(attachments, userId) {
  if (!Array.isArray(attachments)) {
    throw new Error('attachments must be an array');
  }
  if (attachments.length > config.limits.postAttachmentsPerPost) {
    throw new Error(`添付は${config.limits.postAttachmentsPerPost}件までです`);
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
      // 保存側は空白だけの選択肢を取り除いてから数えるため、検証も同じ数え方にする。
      const validOptions = options.filter((option) => String(option?.text ?? option ?? '').trim().length > 0);
      if (validOptions.length < 2) {
        throw new Error('投票には最低2つの選択肢が必要です');
      }
      if (validOptions.length > config.limits.pollMaxOptions) {
        throw new Error(`投票の選択肢は${config.limits.pollMaxOptions}件までです`);
      }
      if (attachment.title !== undefined && typeof attachment.title !== 'string') {
        throw new Error('Invalid poll title');
      }
      const expiresAt = attachment.expires_at ?? attachment.expiresAt;
      if (expiresAt !== undefined && expiresAt !== null
        && (typeof expiresAt !== 'string' && typeof expiresAt !== 'number'
          || !Number.isFinite(new Date(expiresAt).getTime()))) {
        throw new Error('Invalid poll expiration');
      }
      continue;
    }
    normalizeAlt(attachment.alt);
    if (attachment.key !== undefined
      && (typeof attachment.key !== 'string' || !isAttachmentKeyOwnedBy(attachment.key, userId))) {
      throw new Error('Attachment does not belong to the current user');
    }
    if (attachment.data !== undefined) {
      // MIMEタイプはクライアント申告値を保存するだけで、形式による拒否は行わない。
      normalizeContentType(attachment.contentType);
      decodeBase64File(attachment.data);
      continue;
    }
    if (typeof attachment.key !== 'string' || !isAttachmentKeyOwnedBy(attachment.key, userId)) {
      throw new Error('Attachment does not belong to the current user');
    }
  }
}

module.exports = {
  ATTACHMENT_ID_PATTERN,
  isValidAttachmentId,
  generateAttachmentId,
  cleanAttachmentName,
  normalizeAttachmentType,
  decodeBase64File,
  normalizeLegacyAttachmentReferences,
  rewriteLegacyAttachReferences,
  validateAttachmentReferences,
};
