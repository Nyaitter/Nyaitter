'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const { createRestartGate } = require('../restart-gate');
const { getShareListenPort, isShareRequest } = require('../utils/nyaitterAddress');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { securityHeaders } = require('../middleware/auth');
const posts = require('./posts');
const users = require('./users');
const oembed = require('./oembed');

async function listen(app, t) {
  const server = await new Promise((resolve, reject) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
    s.once('error', reject);
  });
  t.after(() => new Promise(resolve => server.close(resolve)));
  return server.address().port;
}

test('共有リンクはゲート転送後でも公開投稿を埋め込み、API は JSON のまま', async t => {
  const { server, client, frontendUrl, sharePort, shareUrl, restartGate } = config;
  const saved = { server, client, frontendUrl, sharePort, shareUrl, restartGate };
  config.server = { ...config.server, apiEndpoint: '/' };
  config.client = { ...config.client, publicUrl: 'https://client.example' };
  config.frontendUrl = 'https://client.example';
  t.after(() => Object.assign(config, saved));

  const db = new InMemoryAdapter();
  let nextUserId = 1;
  db._allocateUserId = () => nextUserId++;
  const author = await db.createUser({ name: 'Alice' });
  const post = await db.createPost({ userId: author.id, content: 'public fixture' });
  const locked = await db.createUser({ name: 'Lock', settings: { lock: true } });
  const privatePost = await db.createPost({ userId: locked.id, content: 'hidden fixture' });
  const app = express();
  app.locals.dbAdapter = db;
  app.use(securityHeaders);
  app.use(['/posts', '/api/posts'], posts);
  app.use(['/users', '/api/users'], users);
  app.use('/api/oembed', oembed);
  const share = await listen(app, t);
  const api = await listen(app, t);
  // OS 割り当ての異なる内部ポートを使い、固定値や「公開 + 100」への依存も検出。
  const gate = createRestartGate({ routes: [{
    name: 'share', publicHost: '127.0.0.1', host: '127.0.0.1',
    publicPort: 0, internalPort: share, healthPath: null,
  }] });
  await gate.start();
  t.after(() => gate.close());
  const ingress = gate.states[0].server.address().port;
  config.sharePort = ingress;
  config.server.publicUrl = 'http://127.0.0.1:' + api;
  config.shareUrl = 'http://127.0.0.1:' + ingress;
  config.restartGate = { enabled: true, shareInternalPort: share };
  assert.equal(getShareListenPort(), share);
  assert.equal(isShareRequest({socket: {localPort: ingress}}), false);

  const postPath = '/posts/' + post.id;
  function read(port, path, ua, accept) {
    return fetch('http://127.0.0.1:' + port + path, { redirect: 'manual',
      headers: { host: 'link.example', 'user-agent': ua, accept, connection: 'close' } });
  }
  const bot = 'Discordbot/2.0';
  const preview = await read(ingress, postPath, bot, '*/*');
  assert.equal(preview.status, 200);
  assert.equal(preview.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.match(preview.headers.get('content-type'), /^text\/html/);
  const html = await preview.text();
  assert.match(html, /property="og:description" content="public fixture"/);
  const discovery = /type="application\/json\+oembed" href="([^"]+)"/;
  const discoveryUrl = new URL(discovery.exec(html)?.[1]);
  assert.equal(discoveryUrl.origin, config.server.publicUrl);
  assert.equal(discoveryUrl.pathname, '/api/oembed');
  assert.equal(discoveryUrl.searchParams.get('url'), config.client.publicUrl + postPath);
  const metadata = await fetch(discoveryUrl, { headers: { connection: 'close' } });
  assert.equal(metadata.status, 200);
  const embed = await metadata.json();
  assert.equal(embed.version, '1.0');
  assert.equal(embed.provider_url, config.client.publicUrl);

  // 設定に有効な API 公開 URL がない場合は、同じ共有経路から取得できる。
  config.server.publicUrl = 'unconfigured';
  const viaShare = await read(ingress, postPath, bot, '*/*');
  const viaShareUrl = new URL(discovery.exec(await viaShare.text())?.[1]);
  assert.equal(viaShareUrl.origin, config.shareUrl);
  const viaShareMetadata = await fetch(viaShareUrl, { headers: { connection: 'close' } });
  assert.deepEqual(await viaShareMetadata.json(), embed);

  const browser = await read(ingress, postPath, 'Mozilla/5.0', 'text/html');
  assert.equal(browser.status, 302);
  assert.equal(browser.headers.get('location'), 'https://client.example/#post/' + post.id);
  assert.equal(browser.headers.get('cross-origin-opener-policy'), null);
  assert.equal(browser.headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.ok(browser.headers.get('content-security-policy'));
  assert.equal(browser.headers.get('cache-control'), 'private, no-store');

  const profile = await read(ingress, '/users/' + author.id, 'Mozilla/5.0', 'text/html');
  assert.equal(profile.status, 302);
  assert.equal(profile.headers.get('location'), 'https://client.example/#profile/' + author.id);
  assert.equal(profile.headers.get('cross-origin-opener-policy'), null);
  assert.equal(profile.headers.get('cache-control'), 'private, no-store');
  const profileApi = await read(api, '/users/' + author.id, bot, 'application/json');
  assert.equal(profileApi.status, 200);
  assert.equal(profileApi.headers.get('cross-origin-opener-policy'), 'same-origin');

  for (const [port, path, accept] of [[api, postPath, '*/*'], [ingress, postPath, 'application/json'], [ingress, '/api' + postPath, '*/*']]) {
    const res = await read(port, path, bot, accept);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
    assert.match(res.headers.get('content-type'), /^application\/json/);
    assert.equal((await res.json()).post.id, post.id);
  }
  for (const ua of [bot, 'Mozilla/5.0']) {
    const denied = await read(ingress, '/posts/' + privatePost.id, ua, 'text/html');
    assert.equal(denied.status, 404);
    assert.doesNotMatch(await denied.text(), /hidden fixture/);
  }

  config.restartGate.enabled = false;
  config.sharePort = share;
  assert.equal(getShareListenPort(), share);
  const direct = await read(share, postPath, bot, '*/*');
  assert.match(direct.headers.get('content-type'), /^text\/html/);
  assert.match(await direct.text(), /public fixture/);
});
