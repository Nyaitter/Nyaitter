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

function freshAttenDmService() {
  delete require.cache[require.resolve('./AttenDmService')];
  return require('./AttenDmService');
}

async function waitFor(condition, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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
    this.refreshCalls = (this.refreshCalls || 0) + 1;
    if (this.failRefresh) return false;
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

test('既定の自動リフレッシュ間隔は5日', (t) => {
  const FreshService = freshAttenDmService();
  const service = new FreshService({
    config: configWith('config-access', 'config-refresh'),
    stateFile: tmpStateFile(t),
    clientFactory: (o) => new FakeClient(o),
  });
  assert.equal(service._refreshIntervalMs, 5 * 24 * 60 * 60 * 1000);
});

test('起動時に1回リフレッシュし、回転後のトークンが保存される', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let created;
  const service = new FreshService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => { created = new FakeClient(options); return created; },
    refreshIntervalMs: 60 * 60 * 1000,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  await waitFor(() => created && created.refreshCalls >= 1);
  await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).accessToken === 'refreshed-access';
    } catch {
      return false;
    }
  });
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.accessToken, 'refreshed-access');
  assert.equal(saved.refreshToken, 'refreshed-refresh');
  assert.equal(typeof saved.updatedAt, 'number');

  let next;
  const nextService = new FreshService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => { next = new FakeClient(options); return next; },
  });
  assert.equal(await nextService.sendDirectMessages('someone', ['code']), true);
  assert.equal(next.accessToken, 'refreshed-access');
  assert.equal(next.refreshToken, 'refreshed-refresh');
});

test('間隔が来ると再度リフレッシュする', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 50,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  await waitFor(() => refreshTotal >= 2);
  assert.ok(refreshTotal >= 2);
});

test('未設定では自動リフレッシュしない', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('', ''),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 30,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(refreshTotal, 0);
  assert.equal(fs.existsSync(stateFile), false);
});

test('リフレッシュトークンなしでは自動リフレッシュしない', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('config-access', ''),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 30,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(refreshTotal, 0);
  assert.equal(fs.existsSync(stateFile), false);
});

test('リフレッシュ失敗でも例外を投げず次の間隔で再試行する', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let refreshTotal = 0;
  let failRefresh = true;
  const service = new FreshService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      client.failRefresh = failRefresh;
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 60,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  await waitFor(() => refreshTotal >= 1);
  assert.equal(fs.existsSync(stateFile), false);
  failRefresh = false;
  await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).accessToken === 'refreshed-access';
    } catch {
      return false;
    }
  });
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.accessToken, 'refreshed-access');
  assert.equal(saved.refreshToken, 'refreshed-refresh');
});

test('2回開始してもタイマーが二重にならない', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 60 * 60 * 1000,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  const timer = service._autoRefreshTimer;
  assert.ok(timer);
  assert.equal(service.startAutoRefresh(), false);
  assert.equal(service._autoRefreshTimer, timer);
  await waitFor(() => refreshTotal >= 1);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(refreshTotal, 1);
});

test('保存が新しいときは起動時のリフレッシュを省く', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  fs.writeFileSync(stateFile, JSON.stringify({ accessToken: 'saved-access', refreshToken: 'saved-refresh', updatedAt: Date.now() }), { mode: 0o600 });
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 60 * 60 * 1000,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(refreshTotal, 0);
});

test('保存が古いときは起動時にリフレッシュする', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  fs.writeFileSync(stateFile, JSON.stringify({ accessToken: 'saved-access', refreshToken: 'saved-refresh', updatedAt: Date.now() - 6 * 24 * 60 * 60 * 1000 }), { mode: 0o600 });
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('config-access', 'config-refresh'),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 60 * 60 * 1000,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  await waitFor(() => refreshTotal >= 1);
  await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).accessToken === 'refreshed-access';
    } catch {
      return false;
    }
  });
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.accessToken, 'refreshed-access');
  assert.equal(saved.refreshToken, 'refreshed-refresh');
});

test('設定なしで開始した後に設定を注入すると即時リフレッシュが走る', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('', ''),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 60 * 60 * 1000,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.equal(refreshTotal, 0);
  service.setConfig(configWith('config-access', 'config-refresh'));
  await waitFor(() => refreshTotal >= 1);
  await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).accessToken === 'refreshed-access';
    } catch {
      return false;
    }
  });
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.accessToken, 'refreshed-access');
  assert.equal(saved.refreshToken, 'refreshed-refresh');
  assert.equal(typeof saved.updatedAt, 'number');
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(refreshTotal, 1);
});

test('設定の再注入ではタイマーが二重にならない', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('', ''),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 60 * 60 * 1000,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  service.setConfig(configWith('config-access', 'config-refresh'));
  await waitFor(() => refreshTotal >= 1);
  const timer = service._autoRefreshTimer;
  assert.ok(timer);
  service.setConfig(configWith('config-access', 'config-refresh'));
  assert.equal(service._autoRefreshTimer, timer);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(refreshTotal, 1);
});

test('保存が新しいときは設定注入で即時リフレッシュしない', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  fs.writeFileSync(stateFile, JSON.stringify({ accessToken: 'saved-access', refreshToken: 'saved-refresh', updatedAt: Date.now() }), { mode: 0o600 });
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('', ''),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 60 * 60 * 1000,
  });
  t.after(() => service.stopAutoRefresh());
  assert.equal(service.startAutoRefresh(), true);
  service.setConfig(configWith('config-access', 'config-refresh'));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(refreshTotal, 0);
  const saved = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(saved.accessToken, 'saved-access');
});

test('設定を注入してから開始すると起動時に即時リフレッシュする', async (t) => {
  const FreshService = freshAttenDmService();
  const stateFile = tmpStateFile(t);
  let refreshTotal = 0;
  const service = new FreshService({
    config: configWith('', ''),
    stateFile,
    clientFactory: (options) => {
      const client = new FakeClient(options);
      const refresh = client.refreshSession.bind(client);
      client.refreshSession = async (...args) => { refreshTotal += 1; return refresh(...args); };
      return client;
    },
    refreshIntervalMs: 60 * 60 * 1000,
  });
  t.after(() => service.stopAutoRefresh());
  service.setConfig(configWith('config-access', 'config-refresh'));
  await waitFor(() => refreshTotal >= 1);
  await waitFor(() => {
    try {
      return JSON.parse(fs.readFileSync(stateFile, 'utf8')).accessToken === 'refreshed-access';
    } catch {
      return false;
    }
  });
});
