'use strict';

const { isOwnedAttachmentKey } = require('../adapters/storage/safeStoragePath');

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

function isOwnedImageKey(key, userId) {
  try {
    return isOwnedAttachmentKey(key, userId);
  } catch (_) {
    return false;
  }
}

// 画像として新しく指定できるのは、自分のファイル、許可済みCDNのURL、
// データURLだけ。相対パスや他人のファイルは指定できない。
function isAcceptableDesignatedImageValue(value, userId) {
  if (value == null) return true;
  const text = String(value).trim();
  if (text === '') return true;
  if (text.startsWith('data:image/')) return true;
  if (/^(?:https?:)?\/\//i.test(text)) return isAllowedDesignatedImageUrl(text);
  if (text.startsWith('/')) return false;
  return isOwnedImageKey(text, userId);
}

function normalizeDesignatedImageValue(value) {
  if (value == null) return null;
  const text = String(value).trim();
  return text === '' ? null : text;
}

module.exports = {
  ALLOWED_DESIGNATED_IMAGE_HOSTS,
  isAllowedDesignatedImageUrl,
  isAcceptableDesignatedImageValue,
  normalizeDesignatedImageValue,
};
