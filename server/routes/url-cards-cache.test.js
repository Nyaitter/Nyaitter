'use strict';

// URLカードは閲覧者ごとに内容が変わる。ログイン済み閲覧者向けの応答を
// 共有キャッシュに載せると、非公開範囲の投稿が他者へ配られ得るため、
// 投稿カードと認証済み応答は private に固定する回帰テスト。

const assert = require('node:assert/strict');
const { test, before, after } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const SessionManager = require('../services/auth/SessionManager');
const urlCardsRouter = require('./urlCards');

let server;
let base;
let postId;
let sessionToken;

before(async () => {
  const db = new InMemoryAdapter();
  const author = await db.createUser({ scid: 'card_author', name: 'Author', auth_provider: 'scratch' });
  const post = await db.createPost({ userId: author.id, content: 'card target' });
  postId = post.id;
  const session = await new SessionManager({ dbAdapter: db }).createSession(author.id, {});
  sessionToken = session.token;

  const app = express();
  app.locals.dbAdapter = db;
  app.use('/url-cards', urlCardsRouter);
  server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => server.close());

test('認証済み閲覧者の投稿カードは共有キャッシュに載せない', async () => {
  const url = `https://example.invalid/#post/${postId}`;
  const res = await fetch(`${base}/url-cards?url=${encodeURIComponent(url)}`, {
    headers: { Authorization: `Bearer ${sessionToken}` },
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.card.type, 'nyaitter_post');
  assert.match(res.headers.get('cache-control') || '', /private/);
  assert.doesNotMatch(res.headers.get('cache-control') || '', /public/);
});

test('匿名の投稿カードも共有キャッシュに載せない', async () => {
  const url = `https://example.invalid/#post/${postId}`;
  const res = await fetch(`${base}/url-cards?url=${encodeURIComponent(url)}`);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('cache-control') || '', /private/);
  assert.doesNotMatch(res.headers.get('cache-control') || '', /public/);
});
