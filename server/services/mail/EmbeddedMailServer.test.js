'use strict';

// 組み込みSMTP受信で、終わらないDATAや長すぎる行、宛先の大量追加で
// メモリを際限なく増やせないことの回帰テスト。

const assert = require('node:assert/strict');
const net = require('node:net');
const { test } = require('node:test');
const { EmbeddedMailServer } = require('./EmbeddedMailServer');

async function withServer(options, run) {
  const server = new EmbeddedMailServer({ port: 0, host: '127.0.0.1', ...options });
  await server.start();
  try {
    await run(server.server.address().port, server);
  } finally {
    await server.close();
  }
}

function connect(port) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    let received = '';
    socket.on('data', (chunk) => { received += chunk; });
    socket.on('error', reject);
    socket.on('connect', () => resolve({
      socket,
      received: () => received,
      waitFor: async (pattern) => {
        for (let i = 0; i < 100; i += 1) {
          if (pattern.test(received) || socket.destroyed) return received;
          await new Promise((r) => setTimeout(r, 20));
        }
        return received;
      },
    }));
  });
}

test('上限を超えるDATAは拒否して接続を閉じる', async () => {
  await withServer({ maxMessageBytes: 1024 }, async (port) => {
    const client = await connect(port);
    client.socket.write('EHLO x\r\nMAIL FROM:<a@example.com>\r\nRCPT TO:<b@example.com>\r\nDATA\r\n');
    await client.waitFor(/354/);
    client.socket.write(`${'x'.repeat(4096)}\r\n`);
    const received = await client.waitFor(/552/);
    assert.match(received, /552/);
    client.socket.destroy();
  });
});

test('改行のない長すぎる行は拒否して接続を閉じる', async () => {
  await withServer({ maxLineBytes: 1024 }, async (port) => {
    const client = await connect(port);
    client.socket.write('x'.repeat(8192));
    const received = await client.waitFor(/500/);
    assert.match(received, /500/);
    client.socket.destroy();
  });
});

test('宛先の追加には上限がある', async () => {
  await withServer({ maxRecipients: 2 }, async (port) => {
    const client = await connect(port);
    client.socket.write('EHLO x\r\nMAIL FROM:<a@example.com>\r\nRCPT TO:<b@example.com>\r\nRCPT TO:<c@example.com>\r\nRCPT TO:<d@example.com>\r\n');
    const received = await client.waitFor(/452/);
    assert.match(received, /452/);
    client.socket.destroy();
  });
});

test('上限内のメールは今までどおり受け取る', async () => {
  await withServer({ maxMessageBytes: 1024 }, async (port, server) => {
    const client = await connect(port);
    client.socket.write('EHLO x\r\nMAIL FROM:<a@example.com>\r\nRCPT TO:<b@example.com>\r\nDATA\r\nSubject: hi\r\n\r\nbody\r\n.\r\n');
    const received = await client.waitFor(/250 2\.0\.0 Ok: queued/);
    assert.match(received, /250 2\.0\.0 Ok: queued/);
    assert.equal(server.getMessages().length, 1);
    client.socket.destroy();
  });
});

test('直接配信は内部アドレスのSMTPへ接続しない', async () => {
  const server = new EmbeddedMailServer({ hostname: 'example.com' });
  await assert.rejects(
    server.deliverDirect({ to: 'victim@localhost', from: 'a@example.com', subject: 's', text: 't' }),
    /non-public|No mail server|failed/i,
  );
});

test('履歴は総バイト数でも上限に収まる', () => {
  const server = new EmbeddedMailServer({ maxHistoryBytes: 4096 });
  const body = 'x'.repeat(1024);
  for (let i = 0; i < 20; i += 1) server.recordMessage({ direction: 'inbound', text: body, raw: body });
  const held = server.getMessages().reduce((sum, m) => sum + (m.text?.length || 0) + (m.raw?.length || 0), 0);
  assert.ok(held <= 4096, `held=${held}`);
  assert.ok(server.getMessages().length >= 1);
});

test('改行のないSMTP応答の洪水で接続を打ち切る', async () => {
  const flood = net.createServer((socket) => {
    socket.write('220 hi\r\n');
    const timer = setInterval(() => socket.write('x'.repeat(65536)), 1);
    socket.on('close', () => clearInterval(timer));
    socket.on('error', () => clearInterval(timer));
  });
  await new Promise((resolve) => flood.listen(0, '127.0.0.1', resolve));
  try {
    const server = new EmbeddedMailServer({});
    await assert.rejects(
      server._sendSmtpTransaction('127.0.0.1', flood.address().port, {
        to: 'a@example.com', from: 'b@example.com', subject: 's', text: 't',
      }),
      /too large/,
    );
  } finally {
    flood.close();
  }
});
