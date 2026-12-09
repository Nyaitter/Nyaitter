'use strict';

const crypto = require('crypto');

// WebAuthn の検証に必要な最小限の処理（CBOR 解釈、authenticatorData の
// 分解、COSE 公開鍵から署名検証まで）を外部ライブラリなしで行う。

function decodeCbor(buffer, offset = 0) {
  if (offset >= buffer.length) throw new Error('CBOR: unexpected end');
  const initial = buffer[offset];
  const major = initial >> 5;
  const info = initial & 0x1f;
  let pos = offset + 1;
  let length;
  if (info < 24) {
    length = info;
  } else if (info === 24) {
    length = buffer[pos]; pos += 1;
  } else if (info === 25) {
    length = buffer.readUInt16BE(pos); pos += 2;
  } else if (info === 26) {
    length = buffer.readUInt32BE(pos); pos += 4;
  } else if (info === 27) {
    const big = buffer.readBigUInt64BE(pos); pos += 8;
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR: integer too large');
    length = Number(big);
  } else {
    throw new Error('CBOR: unsupported additional information');
  }

  switch (major) {
    case 0:
      return { value: length, offset: pos };
    case 1:
      return { value: -1 - length, offset: pos };
    case 2: {
      const value = buffer.subarray(pos, pos + length);
      return { value, offset: pos + length };
    }
    case 3: {
      const value = buffer.toString('utf8', pos, pos + length);
      return { value, offset: pos + length };
    }
    case 4: {
      const value = [];
      let cur = pos;
      for (let i = 0; i < length; i++) {
        const item = decodeCbor(buffer, cur);
        value.push(item.value);
        cur = item.offset;
      }
      return { value, offset: cur };
    }
    case 5: {
      const value = new Map();
      let cur = pos;
      for (let i = 0; i < length; i++) {
        const key = decodeCbor(buffer, cur);
        const item = decodeCbor(buffer, key.offset);
        value.set(key.value, item.value);
        cur = item.offset;
      }
      return { value, offset: cur };
    }
    case 6: {
      // タグは中身をそのまま返す。
      return decodeCbor(buffer, pos);
    }
    case 7: {
      if (info === 20) return { value: false, offset: pos };
      if (info === 21) return { value: true, offset: pos };
      if (info === 22 || info === 23) return { value: null, offset: pos };
      throw new Error('CBOR: unsupported simple value');
    }
    default:
      throw new Error('CBOR: invalid major type');
  }
}

function parseAuthenticatorData(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 37) {
    throw new Error('authenticatorData のサイズが無効です。');
  }
  const rpIdHash = buffer.subarray(0, 32);
  const flags = buffer[32];
  const signCount = buffer.readUInt32BE(33);
  const result = {
    rpIdHash,
    flags,
    userPresent: (flags & 0x01) !== 0,
    userVerified: (flags & 0x04) !== 0,
    hasAttestedCredentialData: (flags & 0x40) !== 0,
    signCount,
    attestedCredentialData: null,
  };
  if (result.hasAttestedCredentialData) {
    if (buffer.length < 55) throw new Error('authenticatorData のサイズが無効です。');
    const aaguid = buffer.subarray(37, 53);
    const credentialIdLength = buffer.readUInt16BE(53);
    const credentialIdStart = 55;
    const credentialIdEnd = credentialIdStart + credentialIdLength;
    if (buffer.length < credentialIdEnd) throw new Error('authenticatorData のサイズが無効です。');
    const credentialId = buffer.subarray(credentialIdStart, credentialIdEnd);
    const cose = decodeCbor(buffer, credentialIdEnd);
    if (!(cose.value instanceof Map)) throw new Error('COSE 公開鍵の形式が不正です。');
    result.attestedCredentialData = {
      aaguid,
      credentialId,
      cosePublicKey: cose.value,
      cosePublicKeyRaw: buffer.subarray(credentialIdEnd, cose.offset),
    };
  }
  return result;
}

function parseAttestationObject(buffer) {
  const decoded = decodeCbor(buffer, 0);
  const map = decoded.value;
  if (!(map instanceof Map)) throw new Error('attestationObject の形式が不正です。');
  const fmt = map.get('fmt');
  const attStmt = map.get('attStmt');
  const authData = map.get('authData');
  if (typeof fmt !== 'string' || !Buffer.isBuffer(authData)) {
    throw new Error('attestationObject の形式が不正です。');
  }
  return { fmt, attStmt: attStmt instanceof Map ? attStmt : new Map(), authData };
}

const COSE_CRV_NAMES = { 1: 'P-256', 2: 'P-384', 3: 'P-521' };

function coseKeyToKeyObject(coseKey) {
  if (!(coseKey instanceof Map)) throw new Error('COSE 公開鍵の形式が不正です。');
  const kty = coseKey.get(1);
  const alg = coseKey.get(3);
  if (kty === 2) {
    const crv = COSE_CRV_NAMES[coseKey.get(-1)];
    const x = coseKey.get(-2);
    const y = coseKey.get(-3);
    if (!crv || !Buffer.isBuffer(x) || !Buffer.isBuffer(y)) throw new Error('COSE 公開鍵の形式が不正です。');
    return {
      keyObject: crypto.createPublicKey({
        format: 'jwk',
        key: { kty: 'EC', crv, x: x.toString('base64url'), y: y.toString('base64url') },
      }),
      alg: typeof alg === 'number' ? alg : -7,
    };
  }
  if (kty === 3) {
    const n = coseKey.get(-1);
    const e = coseKey.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e)) throw new Error('COSE 公開鍵の形式が不正です。');
    return {
      keyObject: crypto.createPublicKey({
        format: 'jwk',
        key: { kty: 'RSA', n: n.toString('base64url'), e: e.toString('base64url') },
      }),
      alg: typeof alg === 'number' ? alg : -257,
    };
  }
  if (kty === 1) {
    const x = coseKey.get(-2);
    if (coseKey.get(-1) !== 6 || !Buffer.isBuffer(x)) throw new Error('COSE 公開鍵の形式が不正です。');
    return {
      keyObject: crypto.createPublicKey({
        format: 'jwk',
        key: { kty: 'OKP', crv: 'Ed25519', x: x.toString('base64url') },
      }),
      alg: -8,
    };
  }
  throw new Error('対応していない COSE 公開鍵の種類です。');
}

const ALG_HASH = { '-7': 'sha256', '-35': 'sha384', '-36': 'sha512', '-257': 'sha256', '-258': 'sha384', '-259': 'sha512' };

// 署名対象は authenticatorData || SHA-256(clientDataJSON)。
// 戻り値は検証の成否（例外は投げず false を返す）。
function verifySignature({ coseKey, authenticatorData, clientDataJSON, signature }) {
  try {
    const { keyObject, alg } = coseKeyToKeyObject(coseKey);
    const clientDataHash = crypto.createHash('sha256').update(clientDataJSON).digest();
    const signedData = Buffer.concat([authenticatorData, clientDataHash]);
    if (alg === -8) {
      return crypto.verify(null, signedData, keyObject, signature);
    }
    const hash = ALG_HASH[String(alg)];
    if (!hash) return false;
    if (keyObject.asymmetricKeyType === 'rsa') {
      return crypto.verify(hash, signedData, { key: keyObject, padding: crypto.constants.RSA_PKCS1_PADDING }, signature);
    }
    return crypto.verify(hash, signedData, { key: keyObject, dsaEncoding: 'der' }, signature);
  } catch (_) {
    return false;
  }
}

function rpIdHashMatches(authenticatorData, rpId) {
  const parsed = parseAuthenticatorData(authenticatorData);
  const expected = crypto.createHash('sha256').update(String(rpId)).digest();
  return crypto.timingSafeEqual(parsed.rpIdHash, expected);
}

// clientData.origin が rpId と一致するオリジンかどうか。
// 通常は https、localhost のときだけ http も許可する。
function originMatchesRpId(origin, rpId) {
  if (typeof origin !== 'string' || !origin) return false;
  let url;
  try {
    url = new URL(origin);
  } catch (_) {
    return false;
  }
  if (url.hostname !== rpId) return false;
  if (url.protocol === 'https:') return true;
  return rpId === 'localhost' && url.protocol === 'http:';
}

module.exports = {
  decodeCbor,
  parseAuthenticatorData,
  parseAttestationObject,
  coseKeyToKeyObject,
  verifySignature,
  rpIdHashMatches,
  originMatchesRpId,
};
