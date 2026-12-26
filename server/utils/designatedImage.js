'use strict';

const { isAttachmentKeyOwnedBy } = require('./attachmentOwnership');

// 画像を実際に配信しているScratch CDNのみを許可し、任意サイトへの
// リダイレクトは許可しない。
const ALLOWED_DESIGNATED_IMAGE_HOSTS = new Set([
  'uploads.scratch.mit.edu',
  'cdn2.scratch.mit.edu',
]);

function isAllowedDesignatedImageUrl(value) {
  let candidate = String(value || '');
  if (candidate.startsWith('//')) {
    candidate = `https:${candidate}`;
  }
  if (candidate.startsWith('/')) {
    return !candidate.startsWith('//') && !/[\u0000-\u001F\u007F]/.test(candidate);
  }
  try {
    const url = new URL(candidate);
    return url.protocol === 'https:' && ALLOWED_DESIGNATED_IMAGE_HOSTS.has(url.hostname.toLowerCase());
  } catch (_) {
    return false;
  }
}

// 指定画像の値は一覧や投稿の応答にそのまま載るため、長さに上限を置く。
const MAX_DESIGNATED_IMAGE_DATA_URL_LENGTH = 512 * 1024;
const MAX_DESIGNATED_IMAGE_REFERENCE_LENGTH = 2048;

// userId は単一の ID でも、ストレージプールの所有者 ID 配列でもよい。
function isOwnedImageKey(key, userId) {
  try {
    return isAttachmentKeyOwnedBy(key, userId);
  } catch (_) {
    return false;
  }
}

// 画像として新しく指定できるのは、自分のファイル、許可済みCDNのURL、
// データURLだけ。相対パスや他人のファイルは指定できない。
function isAcceptableDesignatedImageValue(value, userId) {
  if (value == null) return true;
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text === '') return true;
  if (text.startsWith('data:image/')) return text.length <= MAX_DESIGNATED_IMAGE_DATA_URL_LENGTH;
  if (text.length > MAX_DESIGNATED_IMAGE_REFERENCE_LENGTH) return false;
  if (/^(?:https?:)?\/\//i.test(text)) return isAllowedDesignatedImageUrl(text);
  if (text.startsWith('/')) return false;
  return isOwnedImageKey(text, userId);
}

function normalizeDesignatedImageValue(value) {
  if (typeof value !== 'string') return null;
  const text = value.trim();
  return text === '' ? null : text;
}

module.exports = {
  MAX_DESIGNATED_IMAGE_DATA_URL_LENGTH,
  MAX_DESIGNATED_IMAGE_REFERENCE_LENGTH,
  ALLOWED_DESIGNATED_IMAGE_HOSTS,
  isAllowedDesignatedImageUrl,
  isAcceptableDesignatedImageValue,
  normalizeDesignatedImageValue,
};
