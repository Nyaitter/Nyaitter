'use strict';

// NyaitterAuth（外部サーバー連携）の利用者解決の回帰テスト。
// 認証先サーバーの申告するScratch名や、サーバーをまたいだ利用者IDの一致で
// 既存アカウントへ寄せてはならない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../../adapters/database/InMemoryAdapter');
const NyaitterAuthProvider = require('./providers/NyaitterAuthProvider');

function remoteIdentity(domain, remoteId, extra = {}) {
  return {
    success: true,
    identity: {
      authProvider: 'nyaitter',
      externalId: `${domain}:${remoteId}`,
      name: 'Remote User',
      scid: null,
      providerDomain: domain,
      ...extra,
    },
    profile: { name: 'Remote User' },
  };
}

test('認証先サーバーが申告したScratch名では既存アカウントにログインできない', async () => {
  const db = new InMemoryAdapter();
  const victim = await db.createUser({ scid: 'victim_scratch', name: 'Victim', auth_provider: 'scratch' });
  const provider = new NyaitterAuthProvider();

  const resolved = await provider.resolveUser(
    db,
    remoteIdentity('remote.example', '999', { scid: 'victim_scratch' }),
    { config: {}, req: null },
  );

  assert.notEqual(resolved.id, victim.id);
  assert.equal(resolved.scid, null);
});

test('同じ利用者IDでも認証先サーバーが異なれば別の利用者として扱う', async () => {
  const db = new InMemoryAdapter();
  const provider = new NyaitterAuthProvider();

  const first = await provider.resolveUser(db, remoteIdentity('a.example', '5'), { config: {}, req: null });
  const again = await provider.resolveUser(db, remoteIdentity('a.example', '5'), { config: {}, req: null });
  const other = await provider.resolveUser(db, remoteIdentity('b.example', '5'), { config: {}, req: null });

  assert.equal(again.id, first.id);
  assert.notEqual(other.id, first.id);
});

test('修飾前のIDで作られた記録は認証先サーバーが一致する場合だけ引き継ぐ', async () => {
  const db = new InMemoryAdapter();
  const legacy = await db.createUser({
    scid: 'legacy_user',
    name: 'Legacy',
    auth_provider: 'nyaitter',
    external_id: '7',
    provider_domain: 'a.example',
  });
  const provider = new NyaitterAuthProvider();

  const matched = await provider.resolveUser(db, remoteIdentity('a.example', '7'), { config: {}, req: null });
  assert.equal(matched.id, legacy.id);

  const claimed = await provider.resolveUser(db, remoteIdentity('evil.example', '7'), { config: {}, req: null });
  assert.notEqual(claimed.id, legacy.id);
});
