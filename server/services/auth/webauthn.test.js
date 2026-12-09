'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');

const PasskeyAuthProvider = require('./providers/PasskeyAuthProvider');
const { parseAuthenticatorData, verifySignature, decodeCbor } = require('./webauthn');

// --- 最小限の CBOR エンコーダ（テストフィクスチャ用） ---
function encHead(major, value) {
  const m = major << 5;
  if (value < 24) return Buffer.from([m | value]);
  if (value < 256) return Buffer.from([m | 24, value]);
  if (value < 65536) { const b = Buffer.alloc(3); b[0] = m | 25; b.writeUInt16BE(value, 1); return b; }
  const b = Buffer.alloc(5); b[0] = m | 26; b.writeUInt32BE(value, 1); return b;
}
function enc(value) {
  if (typeof value === 'number') {
    return value >= 0 ? encHead(0, value) : encHead(1, -1 - value);
  }
  if (typeof value === 'string') {
    const body = Buffer.from(value, 'utf8');
    return Buffer.concat([encHead(3, body.length), body]);
  }
  if (Buffer.isBuffer(value)) return Buffer.concat([encHead(2, value.length), value]);
  if (Array.isArray(value)) return Buffer.concat([encHead(4, value.length), ...value.map(enc)]);
  if (value instanceof Map) {
    const parts = [encHead(5, value.size)];
    for (const [k, v] of value) parts.push(enc(k), enc(v));
    return Buffer.concat(parts);
  }
  throw new Error('unsupported fixture value');
}

const RP_ID = 'localhost';
const ORIGIN = 'http://localhost:3000';

function buildFixture() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const coseKey = new Map([
    [1, 2],
    [3, -7],
    [-1, 1],
    [-2, Buffer.from(jwk.x, 'base64url')],
    [-3, Buffer.from(jwk.y, 'base64url')],
  ]);
  const coseRaw = enc(coseKey);
  const credentialId = crypto.randomBytes(32);
  return { privateKey, coseKey, coseRaw, credentialId };
}

function buildAuthData({ signCount = 0, withAttestation = null, rpId = RP_ID }) {
  const rpIdHash = crypto.createHash('sha256').update(rpId).digest();
  const flags = withAttestation ? 0x01 | 0x40 : 0x01;
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(signCount, 0);
  const parts = [rpIdHash, Buffer.from([flags]), counter];
  if (withAttestation) {
    const credIdLen = Buffer.alloc(2);
    credIdLen.writeUInt16BE(withAttestation.credentialId.length, 0);
    parts.push(Buffer.alloc(16), credIdLen, withAttestation.credentialId, withAttestation.coseRaw);
  }
  return Buffer.concat(parts);
}

function clientDataJSON(type, challenge, origin = ORIGIN) {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }), 'utf8');
}

function makeDb(profileStore) {
  return {
    async getAuthProviderRecord(provider, providerUserId) {
      const profile = profileStore.get(providerUserId);
      return profile ? { userId: 42, providerProfile: profile } : null;
    },
    async updateAuthProviderProfile(provider, providerUserId, profile) {
      profileStore.set(providerUserId, profile);
    },
  };
}

test('登録で公開鍵が取り出され、正しい署名のログインが通る', async () => {
  const provider = new PasskeyAuthProvider();
  const fixture = buildFixture();
  const credentialIdB64 = fixture.credentialId.toString('base64url');

  // 登録 (webauthn.create, attestation none)
  const regChallenge = provider.generateChallenge(RP_ID);
  const regClientData = clientDataJSON('webauthn.create', regChallenge);
  const regAuthData = buildAuthData({ signCount: 0, withAttestation: fixture });
  const attestationObject = enc(new Map([
    ['fmt', 'none'],
    ['attStmt', new Map()],
    ['authData', regAuthData],
  ]));
  const regResult = await provider.verify({}, {
    credentialId: credentialIdB64,
    response: {
      clientDataJSON: regClientData.toString('base64url'),
      attestationObject: attestationObject.toString('base64url'),
    },
  }, {});
  assert.equal(regResult.success, true);
  assert.ok(regResult.profile.publicKeyCose, '公開鍵が保存用プロファイルに含まれる');
  const parsed = parseAuthenticatorData(regAuthData);
  assert.equal(parsed.attestedCredentialData.credentialId.toString('base64url'), credentialIdB64);

  const profileStore = new Map([[credentialIdB64, regResult.profile]]);
  const db = makeDb(profileStore);

  // ログイン (webauthn.get) — 正しい署名
  const loginChallenge = provider.generateChallenge(RP_ID);
  const loginClientData = clientDataJSON('webauthn.get', loginChallenge);
  const loginAuthData = buildAuthData({ signCount: 7 });
  const signed = Buffer.concat([loginAuthData, crypto.createHash('sha256').update(loginClientData).digest()]);
  const signature = crypto.sign('sha256', signed, { key: fixture.privateKey, dsaEncoding: 'der' });
  const loginResult = await provider.verify({}, {
    credentialId: credentialIdB64,
    response: {
      clientDataJSON: loginClientData.toString('base64url'),
      authenticatorData: loginAuthData.toString('base64url'),
      signature: signature.toString('base64url'),
    },
  }, { db });
  assert.equal(loginResult.success, true);
  assert.equal(profileStore.get(credentialIdB64).signCount, 7, '署名カウンタが保存される');
});

test('偽の署名ではログインできない（署名検証が実際に効く）', async () => {
  const provider = new PasskeyAuthProvider();
  const fixture = buildFixture();
  const credentialIdB64 = fixture.credentialId.toString('base64url');
  const profileStore = new Map([[credentialIdB64, {
    credentialId: credentialIdB64,
    publicKeyCose: fixture.coseRaw.toString('base64url'),
    signCount: 0,
  }]]);
  const db = makeDb(profileStore);

  const challenge = provider.generateChallenge(RP_ID);
  const cd = clientDataJSON('webauthn.get', challenge);
  const authData = buildAuthData({ signCount: 1 });
  // 署名対象を偽装: 別のデータに署名する
  const forged = crypto.sign('sha256', Buffer.from('forged'), { key: fixture.privateKey, dsaEncoding: 'der' });
  await assert.rejects(() => provider.verify({}, {
    credentialId: credentialIdB64,
    response: {
      clientDataJSON: cd.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: forged.toString('base64url'),
    },
  }, { db }), /署名検証に失敗/);

  // 任意文字列の署名でも当然通らない
  const challenge2 = provider.generateChallenge(RP_ID);
  const cd2 = clientDataJSON('webauthn.get', challenge2);
  await assert.rejects(() => provider.verify({}, {
    credentialId: credentialIdB64,
    response: {
      clientDataJSON: cd2.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: Buffer.from('not-a-signature').toString('base64url'),
    },
  }, { db }), /署名検証に失敗/);
});

test('オリジン不一致・カウンタ巻き戻し・公開鍵なし旧連携は弾く', async () => {
  const provider = new PasskeyAuthProvider();
  const fixture = buildFixture();
  const credentialIdB64 = fixture.credentialId.toString('base64url');
  const profileStore = new Map([[credentialIdB64, {
    credentialId: credentialIdB64,
    publicKeyCose: fixture.coseRaw.toString('base64url'),
    signCount: 10,
  }]]);
  const db = makeDb(profileStore);
  const attempt = async ({ origin = ORIGIN, signCount = 11 } = {}) => {
    const challenge = provider.generateChallenge(RP_ID);
    const cd = clientDataJSON('webauthn.get', challenge, origin);
    const authData = buildAuthData({ signCount });
    const signed = Buffer.concat([authData, crypto.createHash('sha256').update(cd).digest()]);
    const signature = crypto.sign('sha256', signed, { key: fixture.privateKey, dsaEncoding: 'der' });
    return provider.verify({}, {
      credentialId: credentialIdB64,
      response: {
        clientDataJSON: cd.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: signature.toString('base64url'),
      },
    }, { db });
  };

  await assert.rejects(() => attempt({ origin: 'https://evil.example.com' }), /オリジンが一致しません/);
  await assert.rejects(() => attempt({ signCount: 10 }), /署名カウンタが巻き戻って/);
  await attempt({ signCount: 11 });

  // 公開鍵が保存されていない旧連携は、署名が正しくても通らない
  const legacyStore = new Map([[credentialIdB64, { credentialId: credentialIdB64 }]]);
  const legacyChallenge = provider.generateChallenge(RP_ID);
  const cd = clientDataJSON('webauthn.get', legacyChallenge);
  const authData = buildAuthData({ signCount: 1 });
  const signed = Buffer.concat([authData, crypto.createHash('sha256').update(cd).digest()]);
  const signature = crypto.sign('sha256', signed, { key: fixture.privateKey, dsaEncoding: 'der' });
  await assert.rejects(() => provider.verify({}, {
    credentialId: credentialIdB64,
    response: {
      clientDataJSON: cd.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: signature.toString('base64url'),
    },
  }, { db: makeDb(legacyStore) }), /連携し直してください/);
});

test('CBOR デコーダが COSE 鍵を往復できる', () => {
  const fixture = buildFixture();
  const decoded = decodeCbor(fixture.coseRaw, 0).value;
  assert.equal(decoded.get(1), 2);
  assert.equal(decoded.get(3), -7);
  const ok = verifySignature({
    coseKey: decoded,
    authenticatorData: Buffer.from('auth'),
    clientDataJSON: Buffer.from('client'),
    signature: crypto.sign('sha256', Buffer.concat([Buffer.from('auth'), crypto.createHash('sha256').update('client').digest()]), { key: fixture.privateKey, dsaEncoding: 'der' }),
  });
  assert.equal(ok, true);
});
