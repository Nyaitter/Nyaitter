'use strict';

const assert = require('node:assert/strict');
const { execFile } = require('node:child_process');
const { createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const { createCommandHandler, requestOperatorCommand, startOperatorControlServer } = require('./operatorControl');

const exec = promisify(execFile);
const CLI = path.join(__dirname, '../cli.js');
const EXPIRES_AT = '2030-01-02T03:04:05.000Z';
const signupInvites = { required: true, expiresInSeconds: 604800, verifiedLimit: 3 };

test('invite create issues through the private operator socket and prints the code only to CLI stdout', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ny-invite-'));
  const socketPath = process.platform === 'win32'
    ? `\\\\.\\pipe\\ny-invite-${randomUUID()}`
    : path.join(directory, 'control.sock');
  const originalSocket = process.env.NYAITTER_OPERATOR_SOCKET;
  process.env.NYAITTER_OPERATOR_SOCKET = socketPath;
  const calls = [];
  let server;
  t.after(async () => {
    if (server) await server.close();
    if (originalSocket === undefined) delete process.env.NYAITTER_OPERATOR_SOCKET;
    else process.env.NYAITTER_OPERATOR_SOCKET = originalSocket;
    await fs.rm(directory, { recursive: true, force: true });
  });

  try {
    server = await startOperatorControlServer({
      signupInvites,
      dbAdapter: { async issueSignupInvite(options) { calls.push(options); return { expiresAt: EXPIRES_AT }; } },
    });
  } catch (error) {
    if (error.code !== 'EPERM' || error.syscall !== 'listen') throw error;
    t.skip('This environment does not permit local operator socket binds');
    return;
  }

  if (process.platform !== 'win32') assert.equal((await fs.stat(socketPath)).mode & 0o777, 0o600);

  await assert.rejects(exec(process.execPath, [CLI, 'invite', 'create', 'x']), error => {
    assert.match(error.stderr, /nscli invite create/);
    assert.doesNotMatch(error.stdout, /nyai_/);
    return true;
  });
  assert.deepEqual(calls, []);

  const cli = await exec(process.execPath, [CLI, 'invite', 'create']);
  const code = cli.stdout.match(/nyai_[A-Za-z0-9_-]{32}/)?.[0];
  assert.ok(code);
  assert.match(cli.stdout, /2030-01-02T03:04:05\.000Z/);
  assert.doesNotMatch(cli.stderr, /nyai_/);
  assert.deepEqual(calls, [{
    issuerUserId: null,
    codeHash: createHash('sha256').update(code).digest('hex'),
    expiresInSeconds: 604800,
    verifiedLimit: 3,
  }]);

  const local = await requestOperatorCommand({ action: 'create-signup-invite', issuerUserId: 44 });
  assert.equal(local.ok, true);
  assert.match(local.code, /^nyai_[A-Za-z0-9_-]{32}$/);
  assert.equal(calls[1].issuerUserId, null);
});

test('nscli invite create uses the operator command and never prints an error response as a code', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ny-cli-invite-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const fakeOperator = path.join(dir, 'operator-stub.cjs');
  await fs.writeFile(fakeOperator, `
    const assert = require('node:assert/strict');
    const operator = require(${JSON.stringify(require.resolve('./operatorControl'))});
    operator.requestOperatorCommand = async command => {
      assert.deepEqual(command, { action: 'create-signup-invite' });
      if (process.env.TEST_INVITES_DISABLED === 'true') {
        return { ok: false, error: 'invite_issuance_disabled', code: 'must-not-print' };
      }
      return { ok: true, code: 'nyai_abcdefghijklmnopqrstuvwxyzABCDEF', expiresAt: '${EXPIRES_AT}' };
    };
  `);
  const args = ['--require', fakeOperator, CLI, 'invite', 'create'];
  const result = await exec(process.execPath, args, { env: { ...process.env, TEST_INVITES_DISABLED: 'false' } });
  assert.match(result.stdout, /nyai_abcdefghijklmnopqrstuvwxyzABCDEF/);
  assert.match(result.stdout, /2030-01-02T03:04:05\.000Z/);
  assert.doesNotMatch(result.stderr, /nyai_/);
  await assert.rejects(exec(process.execPath, args, { env: { ...process.env, TEST_INVITES_DISABLED: 'true' } }), error => {
    assert.equal(error.code, 1);
    assert.match(error.stderr, /招待制が無効/);
    assert.doesNotMatch(error.stdout, /must-not-print/);
    return true;
  });
});

test('operator dispatch honors disabled mode and masks internal failures', async () => {
  const dbAdapter = {
    async issueSignupInvite() { throw new Error('secret operator issue detail'); },
  };
  const action = { action: 'create-signup-invite' };
  const handleDisabled = createCommandHandler({ dbAdapter });
  assert.deepEqual(await handleDisabled(action), { ok: false, error: 'invite_issuance_disabled' });
  const handleFailure = createCommandHandler({ dbAdapter, signupInvites });
  assert.deepEqual(await handleFailure(action), { ok: false, error: 'invite_issuance_unavailable' });
});
