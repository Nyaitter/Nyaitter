'use strict';

const crypto = require('crypto');

// offset を内包する再開カーソルは、発行したものだけを受け付けるよう署名する。
// 鍵は環境変数で固定でき、未指定時はプロセスごとの乱数を使う。
const cursorSecret = process.env.NYAITTER_CURSOR_SECRET
  || crypto.randomBytes(32).toString('base64url');
const MAX_CURSOR_LENGTH = 4096;

function sign(prefix, payload) {
  return crypto.createHmac('sha256', cursorSecret)
    .update(`${prefix}${payload}`)
    .digest('base64url');
}

function encodeSignedCursor(prefix, state) {
  const payload = Buffer.from(JSON.stringify(state), 'utf8').toString('base64url');
  return `${prefix}${payload}.${sign(prefix, payload)}`;
}

function decodeSignedCursor(prefixes, rawCursor) {
  if (typeof rawCursor !== 'string' || rawCursor.length > MAX_CURSOR_LENGTH) return null;
  const prefix = (Array.isArray(prefixes) ? prefixes : [prefixes])
    .find((candidate) => candidate && rawCursor.startsWith(candidate));
  if (!prefix) return null;
  const body = rawCursor.slice(prefix.length);
  const separator = body.lastIndexOf('.');
  if (separator <= 0) return null;
  const payload = body.slice(0, separator);
  const signature = body.slice(separator + 1);
  const expected = sign(prefix, payload);
  if (signature.length !== expected.length
    || !crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected))) {
    return null;
  }
  try {
    const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_) {
    return null;
  }
}

module.exports = { encodeSignedCursor, decodeSignedCursor };
