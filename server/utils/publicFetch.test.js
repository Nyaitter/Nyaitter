'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { fetchPublicJson } = require('./publicFetch');
const NyaitterAuthProvider = require('../services/auth/providers/NyaitterAuthProvider');

test('内部アドレス・http・非標準ポートへの接続を拒否する', async () => {
  const rejected = [
    'http://example.com/path',
    'https://127.0.0.1/path',
    'https://127.0.0.1:443/path',
    'https://10.0.0.5/path',
    'https://172.16.0.9/path',
    'https://192.168.1.1/path',
    'https://169.254.169.254/latest/meta-data',
    'https://[::1]/path',
    'https://[fd00::1]/path',
    'https://localhost/path',
    'https://example.com:8443/path',
    'https://user:pass@example.com/path',
  ];
  for (const url of rejected) {
    await assert.rejects(() => fetchPublicJson(url, { method: 'POST', body: {} }), (err) => {
      assert.equal(err.code, 'invalid_remote_server', url);
      return true;
    }, url);
  }
});

test('解決できない公開ホストは宛先エラーになる', async () => {
  await assert.rejects(
    () => fetchPublicJson('https://nonexistent.invalid/path', { method: 'POST', body: {} }),
    (err) => err.code === 'invalid_remote_server',
  );
});

test('NyaitterAuth の initiate は内部サーバーへ一切リクエストを送らない', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: true, auth_url: 'https://example.com/auth' }));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  try {
    const provider = new NyaitterAuthProvider();
    const req = { headers: { host: 'mysite.example.com' }, protocol: 'https', get: () => undefined };
    await assert.rejects(
      () => provider.initiate(req, { serverUrl: `http://127.0.0.1:${port}` }, { config: {} }),
      /https/,
    );
    await assert.rejects(
      () => provider.initiate(req, { serverUrl: `https://127.0.0.1:${port}` }, { config: {} }),
      (err) => err.code === 'invalid_remote_server',
    );
    assert.equal(hits, 0, '内部サーバーへの到達がないこと');
  } finally {
    server.close();
  }
});
