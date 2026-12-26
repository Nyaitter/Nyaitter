'use strict';

const { timingSafeEqual } = require('node:crypto');

function equalBase64UrlSignature(actual, expected) {
  if (typeof actual !== 'string' || actual.length !== expected.length
    || /[^A-Za-z0-9_-]/.test(actual)) return false;
  return timingSafeEqual(Buffer.from(actual, 'ascii'), Buffer.from(expected, 'ascii'));
}

module.exports = { equalBase64UrlSignature };
