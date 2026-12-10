'use strict';

// setPayload のバイト数会計の回帰テスト。呼び出し側が応答本文のバイト数を
// 渡した場合は見積もりと一致する会計になり、渡さない場合は従来どおり
// 実測見積もりで会計されること。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const timelineCacheManager = require('./TimelineCacheManager');

function samplePayload() {
  return {
    posts: [{ id: 1, content: '本文テスト', like_count: 3 }],
    has_more: false,
    next_cursor: null,
    context: { users: [] },
    meta: { mode: 'timeline' },
  };
}

test('setPayload は既知バイト数をそのまま会計し、ペイロードはそのまま返る', () => {
  timelineCacheManager.clear();
  const payload = samplePayload();
  const body = JSON.stringify(payload);
  timelineCacheManager.setPayload('known:1', payload, null, { mode: 'timeline', tab: 'all', viewerId: 0 }, Buffer.byteLength(body));
  assert.equal(timelineCacheManager.totalBytes, Buffer.byteLength(body));
  assert.equal(timelineCacheManager.getPayload('known:1'), payload);
  timelineCacheManager.clear();
  assert.equal(timelineCacheManager.totalBytes, 0);
});

test('setPayload はバイト数未指定なら従来どおり実測で会計する', () => {
  timelineCacheManager.clear();
  const payload = samplePayload();
  timelineCacheManager.setPayload('estimated:1', payload, null, { mode: 'timeline', tab: 'all', viewerId: 0 });
  const estimated = timelineCacheManager.totalBytes;
  assert.ok(estimated > 0);
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('known:1', payload, null, { mode: 'timeline', tab: 'all', viewerId: 0 }, Buffer.byteLength(JSON.stringify(payload)));
  assert.equal(timelineCacheManager.totalBytes, estimated);
  timelineCacheManager.clear();
});

test('setPayload は不正な既知バイト数を実測見積もりへ落とす', () => {
  timelineCacheManager.clear();
  const payload = samplePayload();
  timelineCacheManager.setPayload('estimated:1', payload, null, { mode: 'timeline', tab: 'all', viewerId: 0 });
  const estimated = timelineCacheManager.totalBytes;
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('bad:1', payload, null, { mode: 'timeline', tab: 'all', viewerId: 0 }, -1);
  assert.equal(timelineCacheManager.totalBytes, estimated);
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('bad:2', payload, null, { mode: 'timeline', tab: 'all', viewerId: 0 }, 1.5);
  assert.equal(timelineCacheManager.totalBytes, estimated);
  timelineCacheManager.clear();
});

function payloadWith(posts) {
  return { posts, has_more: false, next_cursor: null, context: { users: [] }, meta: {} };
}

function post(id, authorId, extra = {}) {
  return { id, userid: authorId, author: { id: authorId }, content: `p${id}`, ...extra };
}

test('updatePostMetrics は対象投稿を含むペイロードだけを落とす', () => {
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('m:hit', payloadWith([post(11, 1)]), null, null);
  timelineCacheManager.setPayload('m:miss', payloadWith([post(22, 2)]), null, null);
  timelineCacheManager.setPayload('m:nested', payloadWith([post(33, 3, { reposted_post: post(11, 1) })]), null, null);
  timelineCacheManager.updatePostMetrics(11, { like_count: 9 });
  assert.equal(timelineCacheManager.getPayload('m:hit'), null);
  assert.equal(timelineCacheManager.getPayload('m:nested'), null, '埋め込み先に含む場合も落とす');
  assert.ok(timelineCacheManager.getPayload('m:miss'), '無関係なペイロードは残る');
  timelineCacheManager.clear();
});

test('updatePost と onPostDeleted は対象投稿を含むペイロードだけを落とす', () => {
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('u:hit', payloadWith([post(11, 1)]), null, null);
  timelineCacheManager.setPayload('u:miss', payloadWith([post(22, 2)]), null, null);
  timelineCacheManager.updatePost({ id: 11, content: 'edited' });
  assert.equal(timelineCacheManager.getPayload('u:hit'), null);
  assert.ok(timelineCacheManager.getPayload('u:miss'));
  timelineCacheManager.onPostDeleted(22);
  assert.equal(timelineCacheManager.getPayload('u:miss'), null);
  timelineCacheManager.clear();
});

test('updatePostAuthor は著者の投稿を含むペイロードだけを落とす', () => {
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('a:hit', payloadWith([post(11, 7)]), null, null);
  timelineCacheManager.setPayload('a:nested', payloadWith([post(22, 8, { reply_to_post: post(33, 7) })]), null, null);
  timelineCacheManager.setPayload('a:miss', payloadWith([post(44, 9)]), null, null);
  timelineCacheManager.updatePostAuthor(7, { name: 'renamed' });
  assert.equal(timelineCacheManager.getPayload('a:hit'), null);
  assert.equal(timelineCacheManager.getPayload('a:nested'), null);
  assert.ok(timelineCacheManager.getPayload('a:miss'));
  timelineCacheManager.clear();
});

test('同じキーの上書きで古い投稿への索引が残らない', () => {
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('k', payloadWith([post(11, 1)]), null, null);
  timelineCacheManager.setPayload('k', payloadWith([post(22, 2)]), null, null);
  timelineCacheManager.updatePostMetrics(11, { like_count: 1 });
  assert.ok(timelineCacheManager.getPayload('k'), '上書き前の投稿では落とさない');
  timelineCacheManager.updatePostMetrics(22, { like_count: 1 });
  assert.equal(timelineCacheManager.getPayload('k'), null);
  timelineCacheManager.clear();
});

test('索引は clear と有効期限切れの削除でも残らない', () => {
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('x', payloadWith([post(11, 1)]), 1, null);
  return new Promise((resolve) => setTimeout(() => {
    assert.equal(timelineCacheManager.getPayload('x'), null);
    assert.equal(timelineCacheManager.payloadPostIndex.size, 0);
    assert.equal(timelineCacheManager.payloadAuthorIndex.size, 0);
    timelineCacheManager.clear();
    resolve();
  }, 10));
});
