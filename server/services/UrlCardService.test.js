'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const { getUrlCard, clearUrlCardCache } = require('./UrlCardService');

async function fixture(content) {
  clearUrlCardCache();
  const db = new InMemoryAdapter();
  const author = await db.createUser({ name: 'author' });
  const post = await db.createPost({ userId: author.id, content });
  let getPostCalls = 0;
  const original = db.getPostById.bind(db);
  db.getPostById = async (...args) => { getPostCalls += 1; return original(...args); };
  return { db, post, count: () => getPostCalls };
}

test('投稿カードは再取得のたびに投稿を読み直す', async () => {
  const { db, post, count } = await fixture('card cache target');
  const url = `https://example.invalid/#post/${post.id}`;
  const first = await getUrlCard(url, { db, currentUserId: null, publicUrl: 'http://localhost' });
  const second = await getUrlCard(url, { db, currentUserId: null, publicUrl: 'http://localhost' });
  assert.equal(first.type, 'nyaitter_post');
  assert.equal(second.post.content, 'card cache target');
  assert.equal(count(), 2);
});

test('見られなくなった投稿のカードは再取得で返らない', async () => {
  const { db, post } = await fixture('card hidden later');
  const url = `https://example.invalid/#post/${post.id}`;
  const first = await getUrlCard(url, { db, currentUserId: null, publicUrl: 'http://localhost' });
  assert.equal(first.post.content, 'card hidden later');
  db.posts.get(Number(post.id)).lock = true;
  const second = await getUrlCard(url, { db, currentUserId: null, publicUrl: 'http://localhost' });
  assert.notEqual(second?.type, 'nyaitter_post');
});

test('投稿カードの同時リクエストは取得を1回にまとめる', async () => {
  const { db, post, count } = await fixture('card concurrent');
  const url = `https://example.invalid/#post/${post.id}`;
  const cards = await Promise.all(Array.from({ length: 5 }, () => getUrlCard(url, { db, currentUserId: null, publicUrl: 'http://localhost' })));
  assert.ok(cards.every((card) => card && card.type === 'nyaitter_post'));
  assert.equal(count(), 1);
});
