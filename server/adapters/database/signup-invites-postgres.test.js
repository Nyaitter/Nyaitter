'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { Pool } = require('pg');
const PostgresAdapter = require('./postgres/PostgresAdapter');
const NyaitterAuthProvider = require('../../services/auth/providers/NyaitterAuthProvider');
const { generateSignupInvite, hashSignupInvite } = require('../../services/auth/RegistrationInvites');
const { formatNyaitterId, getUserNyaitterId } = require('../../utils/nyaitterAddress');

const port = Number(process.env.NYAITTER_TEST_PG_PORT);
const digest = (label) => crypto.createHash('sha256').update(label).digest('hex');
const migration = (file) => readFileSync(join(__dirname, '../../migrations', file), 'utf8');

async function openDb(t) {
  const db = new PostgresAdapter();
  const schema = 'signup_invites_' + crypto.randomUUID().replaceAll('-', '');
  db.pool = new Pool({ host: '127.0.0.1', port, user: 'test', database: 'postgres', options: '-c search_path=' + schema });
  t.after(async () => {
    try { await db.pool.query('DROP SCHEMA IF EXISTS ' + schema + ' CASCADE'); }
    finally { await db.pool.end(); }
  });
  await db.pool.query('CREATE SCHEMA ' + schema);
  for (const name of ['001_initial_schema.sql', '010_add_user_auth_providers.sql', '046_retired_user_ids.sql', '112_signup_invites.sql']) {
    await db.pool.query(migration(name));
  }
  return db;
}

function issue(db, label, issuerUserId, options = {}) {
  return db.issueSignupInvite({ codeHash: digest(label), issuerUserId, expiresInSeconds: 600, ...options });
}

test('PostgreSQL signup fails closed before DB access for an invalid digest or a missing issuer', async () => {
  const db = new PostgresAdapter();
  assert.equal(await db.createUserWithSignupInvite({ name: 'invalid' }, 'plaintext'), null);
  await assert.rejects(issue(db, 'missing actor', undefined), { code: 'invite_issue_forbidden' });
  await assert.rejects(db.issueSignupInvite({ codeHash: 'plaintext', issuerUserId: null, expiresInSeconds: 600 }), TypeError);
});

test('PostgreSQL checks live issuer eligibility and permits explicit local operator and active staff', { skip: !port }, async (t) => {
  const db = await openDb(t);
  await db.pool.query(migration('112_signup_invites.sql'));
  const staff = await db.createUser({ name: 'staff' });
  const member = await db.createUser({ name: 'member' });
  const delegated = await db.createUser({ name: 'delegate', auth_provider: 'imposter' });
  const legacyDelegate = await db.createUser({ name: 'legacy delegate', settings: { imposter: { parent_id: staff.id } } });
  await db.pool.query('UPDATE users SET admin = TRUE WHERE id = $1', [staff.id]);
  await db.pool.query('UPDATE users SET verify = TRUE WHERE id = ANY($1::int[])', [[delegated.id, legacyDelegate.id]]);

  assert.match((await issue(db, 'operator', null)).expiresAt, /^\d{4}-/);
  assert.match((await issue(db, 'staff', staff.id, { verifiedLimit: 0 })).expiresAt, /^\d{4}-/);
  await assert.rejects(issue(db, 'operator', null), { code: 'invite_code_conflict' });
  for (const issuer of [member, delegated, legacyDelegate]) {
    await assert.rejects(issue(db, issuer.name, issuer.id, { admin: true, verify: true }), { code: 'invite_issue_forbidden' });
  }
  await db.pool.query(`UPDATE users SET "freeze" = 'restricted' WHERE id = $1`, [staff.id]);
  await assert.rejects(issue(db, 'frozen', staff.id), { code: 'invite_issue_forbidden' });
  await db.pool.query(`UPDATE users SET "freeze" = NULL, account_operation = 'deleting' WHERE id = $1`, [staff.id]);
  await assert.rejects(issue(db, 'deleting', staff.id), { code: 'invite_issue_forbidden' });
  const { rows } = await db.pool.query('SELECT code_hash FROM signup_invites ORDER BY code_hash');
  assert.deepEqual(rows.map((row) => row.code_hash), [digest('operator'), digest('staff')].sort());
});

test('PostgreSQL verified quota is serialized and counts redeemed and expired issues for 24 hours', { skip: !port }, async (t) => {
  const db = await openDb(t);
  const issuer = await db.createUser({ name: 'verified' });
  await db.pool.query('UPDATE users SET verify = TRUE WHERE id = $1', [issuer.id]);
  const attempts = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => issue(db, 'parallel' + i, issuer.id)));
  assert.equal(attempts.filter(({ status }) => status === 'fulfilled').length, 3);
  for (const { reason } of attempts.filter(({ status }) => status === 'rejected')) {
    assert.equal(reason.code, 'invite_issue_limit');
    assert.ok(reason.retryAfterSeconds > 86_390 && reason.retryAfterSeconds <= 86_400);
  }

  const { rows: [used, expired] } = await db.pool.query('SELECT code_hash FROM signup_invites ORDER BY code_hash');
  assert.ok(await db.createUserWithSignupInvite({ name: 'invited' }, used.code_hash));
  await db.pool.query(`UPDATE signup_invites
    SET issued_at = statement_timestamp() - INTERVAL '23 hours', expires_at = statement_timestamp() - INTERVAL '22 hours'
    WHERE code_hash = $1`, [expired.code_hash]);
  assert.equal(await db.createUserWithSignupInvite({ name: 'expired' }, expired.code_hash), null);
  await assert.rejects(issue(db, 'next', issuer.id), (error) =>
    error.code === 'invite_issue_limit' && error.retryAfterSeconds > 3590 && error.retryAfterSeconds <= 3600);

  await db.pool.query('UPDATE users SET id = 10001 WHERE id = $1', [issuer.id]);
  await assert.rejects(issue(db, 'next', 10001), { code: 'invite_issue_limit' });
  await db.pool.query(`UPDATE signup_invites SET issued_at = statement_timestamp() - INTERVAL '24 hours' WHERE code_hash = $1`, [expired.code_hash]);
  assert.ok((await issue(db, 'next', 10001)).expiresAt);
});

test('PostgreSQL invitation is single use even when signups run concurrently; legacy creation needs no invite', { skip: !port }, async (t) => {
  const db = await openDb(t);
  await issue(db, 'one invite', null);
  const results = await Promise.all(Array.from({ length: 6 }, (_, i) =>
    db.createUserWithSignupInvite({ name: 'signup' + i }, digest('one invite'))));
  const users = results.filter(Boolean);
  assert.equal(users.length, 1);
  assert.equal(await db.createUserWithSignupInvite({ name: 'reused' }, digest('one invite')), null);
  assert.equal(await db.createUserWithSignupInvite({ name: 'unknown' }, digest('unknown')), null);
  const legacy = await db.createUser({ name: 'legacy', scid: 'legacy' });
  assert.deepEqual((await db.pool.query('SELECT id FROM users ORDER BY id')).rows.map((row) => row.id),
    [users[0].id, legacy.id].sort((a, b) => a - b));
});

test('PostgreSQL retries random ID collisions without burning the invite and rolls back deferred insert failure', { skip: !port }, async (t) => {
  const db = await openDb(t);
  await db.pool.query(`
    INSERT INTO users (id, name) VALUES (1001, 'taken');
    INSERT INTO retired_user_ids (id) VALUES (1002);
    CREATE FUNCTION reject_signup() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.name = 'rejected' THEN RAISE EXCEPTION 'test rejects this row at commit'; END IF;
      RETURN NEW;
    END $$;
    CREATE CONSTRAINT TRIGGER reject_signup AFTER INSERT ON users
      DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_signup();
    CREATE FUNCTION skip_signup() RETURNS TRIGGER LANGUAGE plpgsql AS $$
    BEGIN
      IF NEW.name = 'skipped' THEN RETURN NULL; END IF;
      RETURN NEW;
    END $$;
    CREATE TRIGGER skip_signup BEFORE INSERT ON users FOR EACH ROW EXECUTE FUNCTION skip_signup();
  `);
  const cache = t.mock.method(db, '_setCachedUser');
  await issue(db, 'rollback', null);
  await assert.rejects(db.createUserWithSignupInvite({ name: 'rejected' }, digest('rollback')), { code: 'P0001' });
  await assert.rejects(db.createUserWithSignupInvite({ name: 'skipped' }, digest('rollback')), /Signup user was not created/);
  assert.equal(cache.mock.callCount(), 0);
  const { rows: [invite] } = await db.pool.query('SELECT redeemed_at FROM signup_invites WHERE code_hash = $1', [digest('rollback')]);
  assert.equal(invite.redeemed_at, null);
  const ids = [1002, 1001, 1003];
  t.mock.method(crypto, 'randomInt', () => ids.shift());
  assert.equal((await db.createUserWithSignupInvite({ name: 'retry' }, digest('rollback'))).id, 1003);
  assert.equal(cache.mock.callCount(), 1);
});

test('PostgreSQL saves provider identity with the invited user and rolls back a competing signup', { skip: !port }, async (t) => {
  const db = await openDb(t);
  const labels = ['provider first', 'provider second'];
  await Promise.all(labels.map((label) => issue(db, label, null)));
  const outcomes = await Promise.allSettled(labels.map((label, i) => db.createUserWithSignupInvite(
    { name: label, auth_provider: 'scratch' }, digest(label),
    { provider: 'SCRATCH', providerUserId: i ? ' USERNAME ' : ' UserName ', profile: { display: 'test profile' } },
  )));
  const user = outcomes.find(({ status }) => status === 'fulfilled').value;
  const rejected = outcomes.findIndex(({ status }) => status === 'rejected');
  assert.equal(outcomes[rejected].reason.code, 'auth_provider_already_linked');
  assert.equal(user.scid.toLowerCase(), 'username');
  assert.equal((await db.findUserByAuthProvider('scratch', 'username')).id, user.id);
  const { rows: [link] } = await db.pool.query('SELECT user_id, provider_user_id, provider_profile FROM user_auth_providers');
  assert.deepEqual(link, { user_id: user.id, provider_user_id: user.scid, provider_profile: { display: 'test profile' } });
  assert.ok(await db.createUserWithSignupInvite({ name: 'different identity' }, digest(labels[rejected])));
  assert.equal((await db.pool.query('SELECT COUNT(*)::int AS count FROM users')).rows[0].count, 2);
});


test('PostgreSQL uses local display handles for verified federated signups with and without an invite', { skip: !port }, async t => {
  const db = await openDb(t);
  await db.pool.query(migration('051_user_handle_id.sql'));
  const provider = new NyaitterAuthProvider();
  function resolve(domain, context) {
    return provider.resolveUser(db, {
      identity: { authProvider: 'nyaitter', externalId: `${domain}:42`,
        providerDomain: domain, name: domain },
      profile: { name: domain },
    }, context);
  }

  const open = await resolve('first.example.test', { config: {} });
  const invite = generateSignupInvite();
  const codeHash = hashSignupInvite(invite);
  await db.issueSignupInvite({ codeHash, issuerUserId: null, expiresInSeconds: 600 });
  const invited = await resolve('second.example.test', {
    config: { auth: { signupInvites: { required: true } } }, payload: { invite_code: invite },
  });
  assert.notEqual(open.id, invited.id);
  for (const user of [open, invited]) {
    const expected = `#${String(user.id).padStart(4, '0')}`;
    assert.equal(user.handle, expected);
    assert.equal(getUserNyaitterId(user), expected);
    assert.equal(user.external_id, `${user.provider_domain}:42`);
    assert.equal((await resolve(user.provider_domain, { config: {} })).id, user.id);
    assert.ok((await db.searchUsers(expected)).some(match => match.id === user.id && match.handle === expected));
  }

  const legacy = await db.createUser({ name: 'Legacy member', auth_provider: 'nyaitter',
    external_id: '42', provider_domain: 'legacy.example.test' });
  assert.equal(legacy.handle, '#0042');
  assert.equal(getUserNyaitterId(legacy), '#0042');
  assert.equal((await resolve('legacy.example.test', { config: {} })).id, legacy.id);
  assert.throws(() => formatNyaitterId('first.example.test:42'), /non-negative integer/);
});
