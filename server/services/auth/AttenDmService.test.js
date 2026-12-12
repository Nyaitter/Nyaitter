'use strict';

// Atten認証トークンの永続化の回帰テスト。保存されたトークンが設定値より
// 優先され、リフレッシュで得た新トークンがファイルへ残ること。

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const AttenDmService = require('./AttenDmService');

function configWith(accessToken, refreshToken) {
  return { auth: { methods: { atten: { accessToken, refreshToken, apiBaseUrl: 'https://api.example.invalid' } } } };
}

function tmpStateFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atten-tokens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, 'atten-tokens.json');
}

class FakeClient {
  constructor(options) {
    this.accessToken = options.accessToken;
    this.refreshToken = options.refreshToken || null;
    this.sent = [];
    this.refreshed = false;
  }

  async getUser() {
    return { display_name: 'Test User' };
  }

  async getOrCreateDirectChat() {
    return { id: 'channel-1' };
  }

  async sendMessage(channelId, text) {
    this.sent.push({ channelId, text });
    if (this.rotateOnSend) {
      this.accessToken = this.rotateOnSend.accessToken;
      this.refreshToken = this.rotateOnSend.refreshToken;
    }
  }

  async refreshSession() {
    this.refreshed = true;
    this.accessToken = 'refreshed-access';
    this.refreshToken = 'refreshed-refresh';
    return true;
  }
}

test('保存されたトークンが設定値より優先される', async (t) => {
  const stateFile = tmpStateFile(t);
  fs.writeFileSync(stateFile, JSON.stringify({ accessToken: 'saved-access', refreshToken: 'saved-refresh' }), { mode: 0o600 });
  let created;
  const service = new AttenDmService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => { created = new FakeClient(options); return created; },
  });
  assert.equal(service.isConfigured(), true);
  assert.equal(await service.sendDirectMessages('someone', ['code']), true);
  assert.equal(created.accessToken, 'saved-access');
  assert.equal(created.refreshToken, 'saved-refresh');
});

test('保存された accessToken だけでも設定済みとみなす', (t) => {
  const stateFile = tmpStateFile(t);
  fs.writeFileSync(stateFile, JSON.stringify({ accessToken: 'saved-access', refreshToken: null }), { mode: 0o600 });
  const service = new AttenDmService({ config: configWith('', ''), stateFile, clientFactory: (o) => new FakeClient(o) });
  assert.equal(service.isConfigured(), true);
});

test('保存が無ければ設定値を使い、設定由来のトークンは保存しない', async (t) => {
  const stateFile = tmpStateFile(t);
  let created;
  const service = new AttenDmService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => { created = new FakeClient(options); return created; },
  });
  assert.equal(await service.sendDirectMessages('someone', ['code']), true);
  assert.equal(created.accessToken, 'config-access');
  assert.equal(created.refreshToken, 'config-refresh');
  assert.equal(fs.existsSync(stateFile), false);
});

test('refreshSession の成功後に新トークンが保存され、次のインスタンスが読む', async (t) => {
  const stateFile = tmpStateFile(t);
  let created;
  const service = new AttenDmService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => { created = new FakeClient(options); return created; },
  });
  const client = service._getClient();
  assert.equal(await client.refreshSession(), true);
  assert.equal(created.refreshed, true);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.accessToken, 'refreshed-access');
  assert.equal(saved.refreshToken, 'refreshed-refresh');
  assert.equal(fs.statSync(stateFile).mode & 0o777, 0o600);

  let next;
  const nextService = new AttenDmService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => { next = new FakeClient(options); return next; },
  });
  assert.equal(await nextService.sendDirectMessages('someone', ['code']), true);
  assert.equal(next.accessToken, 'refreshed-access');
  assert.equal(next.refreshToken, 'refreshed-refresh');
});

test('送信中のトークン差し替えも保存される', async (t) => {
  const stateFile = tmpStateFile(t);
  let created;
  const service = new AttenDmService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => {
      created = new FakeClient(options);
      created.rotateOnSend = { accessToken: 'rotated-access', refreshToken: 'rotated-refresh' };
      return created;
    },
  });
  assert.equal(await service.sendDirectMessages('someone', ['code']), true);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.accessToken, 'rotated-access');
  assert.equal(saved.refreshToken, 'rotated-refresh');
});

test('壊れた保存ファイルでは設定値へフォールバックする', async (t) => {
  const stateFile = tmpStateFile(t);
  fs.writeFileSync(stateFile, '{壊れた json', { mode: 0o600 });
  let created;
  const service = new AttenDmService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => { created = new FakeClient(options); return created; },
  });
  assert.equal(service.isConfigured(), true);
  assert.equal(await service.sendDirectMessages('someone', ['code']), true);
  assert.equal(created.accessToken, 'config-access');
});

test('保存の書き込み失敗が送信を壊さない', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'atten-tokens-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const blocker = path.join(dir, 'blocker');
  fs.writeFileSync(blocker, 'not a directory');
  const stateFile = path.join(blocker, 'atten-tokens.json');
  const service = new AttenDmService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (o) => new FakeClient(o),
  });
  assert.equal(await service.sendDirectMessages('someone', ['code']), true);
});
