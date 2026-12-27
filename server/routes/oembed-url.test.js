'use strict';

// oEmbed の埋め込みHTMLに、要求で渡されたURLをそのままリンクとして
// 埋め込まないことの回帰テスト。javascript: などのスキームや別ホストの
// URLを渡されても、埋め込み先で危険なリンクや誘導先にならないようにする。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const oembedRouter = require('./oembed');

let server;
let base;
let postId;

before(async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ scid: 'oembed_user', name: 'Oembed', auth_provider: 'scratch' });
  const post = await db.createPost({ userId: author.id, content: 'plain post' });
  postId = post.id;

  const app = express();
  app.locals.dbAdapter = db;
  app.use('/oembed', oembedRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

async function fetchOembed(url) {
  const res = await fetch(`${base}/oembed?url=${encodeURIComponent(url)}`);
  return { status: res.status, data: await res.json().catch(() => ({})) };
}

test('javascript: スキームのURLは受け付けない', async () => {
  const { status, data } = await fetchOembed(`javascript:alert(1)//x/posts/${postId}`);
  assert.equal(status, 400);
  assert.equal(data.html, undefined);
});

test('認証情報を含むURLは受け付けない', async () => {
  const { status } = await fetchOembed(`https://user:pass@example.com/posts/${postId}`);
  assert.equal(status, 400);
});

test('URLとして解釈できない入力は400を返す', async () => {
  const { status, data } = await fetchOembed('not a URL');
  assert.equal(status, 400);
  assert.deepEqual(data, { error: 'Invalid url' });
});

test('別ホストのURLでも埋め込みのリンクはこのインスタンスの投稿URLになる', async () => {
  const { status, data } = await fetchOembed(`https://evil.example/posts/${postId}`);
  assert.equal(status, 200);
  assert.ok(!data.html.includes('evil.example'));
  assert.ok(data.html.includes(`/posts/${postId}`));
});
