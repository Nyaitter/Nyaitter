'use strict';

const assert = require('node:assert/strict');
const { once } = require('node:events');
const { request } = require('node:http');
const { test } = require('node:test');
const express = require('express');
const config = require('../config');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { getPublicUrl } = require('../utils/nyaitterAddress');
const oembed = require('./oembed');
const posts = require('./posts');

const stageId = '11111111-1111-4111-8111-111111111111';
const listId = '22222222-2222-4222-8222-222222222222';
const png = '/images/portrait.png';
const mark = '<img src=x onerror=alert(1)> & "雪"';
const escaped = '&lt;img src=x onerror=alert(1)&gt; &amp; &quot;雪&quot;';
const created = '2026-12-02T03:04:05.678Z';

async function fixture(t) {
  const saved = { server: config.server, client: config.client, shareUrl: config.shareUrl, sharePort: config.sharePort };
  config.server = { ...config.server, guestBrowsingDisabled: false, apiEndpoint: '/' };
  config.client = { ...config.client, publicUrl: 'https://client.example.test' };
  config.shareUrl = 'https://share.example.test';
  t.after(() => Object.assign(config, saved));

  const db = new InMemoryAdapter();
  db._allocateUserId = () => 42;
  const author = await db.createUser({ name: '雪 ' + mark });
  await db.updateUserProfile(author.id, { handle_id: 'snow', bio: mark, icon_data: png });
  const post = await db.createPost({
    userId: author.id,
    content: mark,
    createdAt: new Date(created),
    attachments: ['/images/post.png'],
  });
  await db.createSpace({
    id: stageId, ownerId: author.id, name: 'Stage ' + mark, description: mark,
    visibility: 'public', stage_settings: { version: 1, status: 'live' },
  });
  await db.queryCollection('createList', listId, author.id, 'List ' + mark, 0);

  const app = express();
  app.locals.dbAdapter = db;
  let trapHits = 0;
  app.get('/trap/*', (_, res) => {
    trapHits++;
    res.sendStatus(200);
  });
  app.use(['/api/oembed', '/oembed'], oembed);
  app.use('/posts', posts);
  const listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  t.after(() => new Promise(resolve => listener.close(resolve)));
  const base = 'http://127.0.0.1:' + listener.address().port;
  const embedPath = (url, endpoint = '/oembed') => endpoint + '?url=' + encodeURIComponent(url);
  const embed = path => fetch(base + embedPath('https://share.example.test' + path));
  return { db, author, post, base, embedPath, embed, trapHits: () => trapHits, port: listener.address().port };
}

test('oEmbed returns rich, escaped public previews for all share types', async t => {
  const { embed, post, author } = await fixture(t);
  const client = 'https://client.example.test';
  const urls = [
    ['/share/posts/' + post.id, mark, client + '/images/post.png', client + '/posts/' + post.id],
    ['/share/users/snow', '雪 ' + mark, client + png, client + '/#profile/' + author.id],
    ['/share/stages/' + stageId, 'Stage ' + mark, client + png, client + '/#stage/' + stageId],
    ['/share/lists/' + listId, 'List ' + mark, client + png, 'https://share.example.test/share/lists/' + listId],
  ];
  for (const [path, title, thumbnail, canonical] of urls) {
    const response = await embed(path);
    assert.equal(response.status, 200, path);
    assert.match(response.headers.get('content-type'), /^application\/json/);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
    const payload = await response.text();
    assert.doesNotMatch(payload, /[<>&]/);
    const data = JSON.parse(payload);
    assert.equal(data.version, '1.0');
    assert.equal(data.type, 'rich');
    assert.equal(data.title, title);
    assert.equal(data.thumbnail_url, thumbnail);
    assert.ok(data.html.includes(escaped), data.html);
    assert.ok(data.html.includes('href="' + canonical + '"'));
    assert.doesNotMatch(data.html, /<img src=x/);
    if (path.includes('/posts/')) {
      assert.equal(data.published_time, created);
      assert.ok(data.html.includes('<time datetime="' + created + '">'));
      assert.match(data.author_name, /@snow/);
    } else if (path.includes('/stages/')) {
      assert.match(data.html, /配信中/);
    } else if (path.includes('/users/')) {
      assert.match(data.html, /@snow/);
    } else {
      assert.match(data.html, /公開リスト/);
    }
  }
  for (const path of [
    '/post/' + post.id, '/?post=' + post.id, '/?post_id=' + post.id, '/#post/' + post.id,
    '/@snow', '/users/' + author.id, '/#profile/' + author.id,
    '/spaces/' + stageId, '/#stage/' + stageId, '/#list/' + listId,
  ]) {
    assert.equal((await embed(path)).status, 200, path);
  }
});

test('oEmbed rechecks privacy and deletion after successful reads', async t => {
  const { embed, db, author, post } = await fixture(t);
  const postPath = '/posts/' + post.id;
  const userPath = '/users/snow';
  const stagePath = '/stages/' + stageId;
  const listPath = '/share/lists/' + listId;
  const status = async (path, expected) => {
    const res = await embed(path);
    assert.equal(res.status, expected, path);
    if (expected === 404) {
      const data = await res.json();
      assert.equal(data.html, undefined);
      assert.equal(data.thumbnail_url, undefined);
      assert.equal(data.title, undefined);
    }
  };
  for (const path of [postPath, userPath, stagePath, listPath]) await status(path, 200);

  await db.updateUserProfile(author.id, { settings: { lock: true } });
  for (const path of [postPath, userPath, listPath]) await status(path, 404);
  await db.updateUserProfile(author.id, { settings: { lock: false }, shadow: true });
  for (const path of [postPath, userPath, stagePath, listPath]) await status(path, 404);
  await db.updateUserProfile(author.id, { shadow: false, freeze: true });
  for (const path of [postPath, userPath, stagePath, listPath]) await status(path, 404);
  await db.updateUserProfile(author.id, { freeze: false });

  for (const fields of [
    { lock: true }, { visibility: 'followers' }, { visibility: 'mutual' },
    { visibility: 'private' }, { scheduledAt: new Date(Date.now() + 60000) },
    { groupId: stageId }, { visibilityTargets: [999] },
  ]) {
    Object.assign(post, { lock: false, visibility: 'public', scheduledAt: null, groupId: null, visibilityTargets: [] }, fields);
    await status(postPath, 404);
  }
  Object.assign(post, { visibilityTargets: [], mask: true, content: 'Hidden masked content' });
  const masked = await (await embed(postPath)).json();
  assert.match(masked.title, /マスク/);
  assert.doesNotMatch(masked.html, /images\/post\.png/);
  assert.doesNotMatch(masked.html, /Hidden masked content/);

  await db.updateSpace(stageId, { visibility: 'group', group_id: listId });
  await status(stagePath, 404);
  await db.updateSpace(stageId, { visibility: 'private' });
  await status(stagePath, 404);
  await db.queryCollection('updateList', listId, author.id, null, 1);
  await status(listPath, 404);
  await db.deletePost(post.id, author.id);
  await db.deleteSpace(stageId);
  await db.queryCollection('deleteList', listId, author.id);
  assert.ok(await db.beginAccountOperation(author.id, 'deleting'));
  await status(userPath, 404);
  assert.ok(await db.deleteAccount(author.id));
  await status(userPath, 404);
  for (const path of [postPath, stagePath, listPath, '/@missing', '/posts/9007199254740992', '/lists/not-a-uuid']) {
    await status(path, 404);
  }
});

function readWithHost(port, path) {
  return new Promise((resolve, reject) => {
    const req = request({
      host: '127.0.0.1', port, path,
      headers: { host: 'untrusted.example.test', 'x-forwarded-host': 'forwarded.example.test',
        'x-forwarded-proto': 'https', 'user-agent': 'Twitterbot/1.0' },
    }, res => {
      res.setEncoding('utf8');
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => resolve({ status: res.statusCode, body }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end();
  });
}

test('embed URLs ignore request hosts and oEmbed never fetches the input URL', async t => {
  const { post, embedPath, trapHits, base, port } = await fixture(t);
  config.client.publicUrl = undefined;
  config.shareUrl = undefined;
  config.sharePort = port;
  const canonical = getPublicUrl();
  const data = await readWithHost(port, embedPath(base + '/trap/posts/' + post.id, '/api/oembed'));
  assert.equal(data.status, 200);
  assert.equal(JSON.parse(data.body).provider_url, canonical);
  assert.doesNotMatch(data.body, /untrusted\.example|forwarded\.example|\/trap\//);
  assert.equal(trapHits(), 0);
  const preview = await readWithHost(port, '/posts/' + post.id);
  assert.equal(preview.status, 200);
  assert.ok(preview.body.includes('content="' + canonical + '/posts/' + post.id + '"'));
  assert.doesNotMatch(preview.body, /untrusted\.example|forwarded\.example/);
});
