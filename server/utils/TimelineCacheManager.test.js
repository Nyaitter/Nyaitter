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
  timelineCacheManager.setPayload('known:1', payload, null, { mode: 'timeline', tab: 'foryou', viewerId: 0 }, Buffer.byteLength(body));
  assert.equal(timelineCacheManager.totalBytes, Buffer.byteLength(body));
  assert.equal(timelineCacheManager.getPayload('known:1'), payload);
  timelineCacheManager.clear();
  assert.equal(timelineCacheManager.totalBytes, 0);
});

test('setPayload はバイト数未指定なら従来どおり実測で会計する', () => {
  timelineCacheManager.clear();
  const payload = samplePayload();
  timelineCacheManager.setPayload('estimated:1', payload, null, { mode: 'timeline', tab: 'foryou', viewerId: 0 });
  const estimated = timelineCacheManager.totalBytes;
  assert.ok(estimated > 0);
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('known:1', payload, null, { mode: 'timeline', tab: 'foryou', viewerId: 0 }, Buffer.byteLength(JSON.stringify(payload)));
  assert.equal(timelineCacheManager.totalBytes, estimated);
  timelineCacheManager.clear();
});

test('setPayload は不正な既知バイト数を実測見積もりへ落とす', () => {
  timelineCacheManager.clear();
  const payload = samplePayload();
  timelineCacheManager.setPayload('estimated:1', payload, null, { mode: 'timeline', tab: 'foryou', viewerId: 0 });
  const estimated = timelineCacheManager.totalBytes;
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('bad:1', payload, null, { mode: 'timeline', tab: 'foryou', viewerId: 0 }, -1);
  assert.equal(timelineCacheManager.totalBytes, estimated);
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('bad:2', payload, null, { mode: 'timeline', tab: 'foryou', viewerId: 0 }, 1.5);
  assert.equal(timelineCacheManager.totalBytes, estimated);
  timelineCacheManager.clear();
});

function payloadWith(posts) {
  return { posts, has_more: false, next_cursor: null, context: { users: [] }, meta: {} };
}

function post(id, authorId, extra = {}) {
  return { id, userid: authorId, author: { id: authorId }, content: `p${id}`, ...extra };
}

test('updatePostMetrics は対象投稿を含むペイロードの件数を現地で書き換える', () => {
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('m:hit', payloadWith([post(11, 1, { like_count: 3 })]), null, null);
  timelineCacheManager.setPayload('m:miss', payloadWith([post(22, 2, { like_count: 3 })]), null, null);
  timelineCacheManager.setPayload('m:nested', payloadWith([post(33, 3, { like_count: 1, reposted_post: post(11, 1, { like_count: 2 }) })]), null, null);
  timelineCacheManager.updatePostMetrics(11, { like_count: 9 });
  assert.equal(timelineCacheManager.getPayload('m:hit').posts[0].like_count, 9);
  assert.equal(timelineCacheManager.getPayload('m:nested').posts[0].reposted_post.like_count, 9);
  assert.equal(timelineCacheManager.getPayload('m:nested').posts[0].like_count, 1, '対象外の投稿は変わらない');
  assert.equal(timelineCacheManager.getPayload('m:miss').posts[0].like_count, 3, '無関係なペイロードは変わらない');
  timelineCacheManager.clear();
});

test('updatePostMetrics はペイロードに無い件数項目を作らない', () => {
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('m:light', payloadWith([
    post(11, 1, { like_count: 3, reply_to_post: post(12, 2) }),
  ]), null, null);
  timelineCacheManager.updatePostMetrics(11, { like_count: 9, star_count: 4, repost_count: 5 });
  const payload = timelineCacheManager.getPayload('m:light');
  assert.equal(payload.posts[0].like_count, 9);
  assert.equal(payload.posts[0].star_count, undefined);
  assert.equal(payload.posts[0].repost_count, undefined);
  timelineCacheManager.updatePostMetrics(12, { like_count: 7, reply_count: 2 });
  assert.equal(timelineCacheManager.getPayload('m:light').posts[0].reply_to_post.like_count, undefined);
  assert.equal(timelineCacheManager.getPayload('m:light').posts[0].reply_to_post.reply_count, undefined);
  timelineCacheManager.clear();
});

test('updatePostMetrics は入れ子の返信先・引用の件数も書き換える', () => {
  timelineCacheManager.clear();
  timelineCacheManager.setPayload('m:both', payloadWith([
    post(11, 1, {
      like_count: 1,
      reply_to_post: post(12, 2, { like_count: 2, reply_count: 3 }),
      reposted_post: post(13, 3, { star_count: 4 }),
    }),
  ]), null, null);
  timelineCacheManager.updatePostMetrics(12, { like_count: 8, reply_count: 6 });
  timelineCacheManager.updatePostMetrics(13, { star_count: 9 });
  const payload = timelineCacheManager.getPayload('m:both');
  assert.equal(payload.posts[0].reply_to_post.like_count, 8);
  assert.equal(payload.posts[0].reply_to_post.reply_count, 6);
  assert.equal(payload.posts[0].reposted_post.star_count, 9);
  assert.equal(payload.posts[0].like_count, 1);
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
  timelineCacheManager.setPayload('k', payloadWith([post(11, 1, { like_count: 3 })]), null, null);
  timelineCacheManager.setPayload('k', payloadWith([post(22, 2, { like_count: 3 })]), null, null);
  timelineCacheManager.updatePostMetrics(11, { like_count: 1 });
  assert.equal(timelineCacheManager.getPayload('k').posts[0].like_count, 3, '上書き前の投稿は書き換えない');
  timelineCacheManager.updatePostMetrics(22, { like_count: 1 });
  assert.equal(timelineCacheManager.getPayload('k').posts[0].like_count, 1);
  timelineCacheManager.clear();
});

function idsEntry(key, posts, meta = null) {
  timelineCacheManager.setIds(key, {
    ids: posts.map((p) => p.id),
    posts,
    has_more: false,
    next_cursor: null,
  }, null, meta);
}

test('updatePostMetrics は対象投稿を含む ID エントリだけを書き換える', () => {
  timelineCacheManager.clear();
  idsEntry('ids:hit', [post(11, 1)]);
  idsEntry('ids:miss', [post(22, 2)]);
  timelineCacheManager.updatePostMetrics(11, { like_count: 9 });
  assert.equal(timelineCacheManager.getIds('ids:hit').posts[0].like_count, 9);
  assert.equal(timelineCacheManager.getIds('ids:miss').posts[0].like_count, undefined);
  timelineCacheManager.clear();
});

test('updatePost と onPostDeleted と invalidatePostEntries は ID エントリにも対象単位で効く', () => {
  timelineCacheManager.clear();
  idsEntry('ids:hit', [post(11, 1), post(12, 1)]);
  idsEntry('ids:miss', [post(22, 2)]);
  timelineCacheManager.updatePost({ id: 11, content: 'edited' });
  assert.equal(timelineCacheManager.getIds('ids:hit').posts.find((p) => p.id === 11).content, 'edited');
  timelineCacheManager.onPostDeleted(12);
  assert.deepEqual(timelineCacheManager.getIds('ids:hit').ids, [11]);
  assert.deepEqual(timelineCacheManager.getIds('ids:miss').ids, [22]);
  timelineCacheManager.invalidatePostEntries(22);
  assert.equal(timelineCacheManager.getIds('ids:miss'), null);
  assert.ok(timelineCacheManager.getIds('ids:hit'));
  timelineCacheManager.clear();
});

test('updatePostAuthor は著者の投稿を含む ID エントリだけを書き換える', () => {
  timelineCacheManager.clear();
  idsEntry('ids:hit', [post(11, 7)]);
  idsEntry('ids:miss', [post(22, 8)]);
  timelineCacheManager.updatePostAuthor(7, { name: 'renamed' });
  assert.equal(timelineCacheManager.getIds('ids:hit').posts[0].author.name, 'renamed');
  assert.notEqual(timelineCacheManager.getIds('ids:miss').posts[0].author.name, 'renamed');
  timelineCacheManager.clear();
});

test('invalidateAuthorEntries は著者の投稿を含む ID エントリとペイロードだけを落とす', () => {
  timelineCacheManager.clear();
  idsEntry('ids:hit', [post(11, 7)]);
  idsEntry('ids:miss', [post(22, 8)]);
  timelineCacheManager.setPayload('ids:payload-hit', payloadWith([post(33, 7)]), null, null);
  timelineCacheManager.setPayload('ids:payload-nested', payloadWith([post(44, 9, { reposted_post: post(55, 7) })]), null, null);
  timelineCacheManager.invalidateAuthorEntries(7);
  assert.equal(timelineCacheManager.getIds('ids:hit'), null);
  assert.ok(timelineCacheManager.getIds('ids:miss'));
  assert.equal(timelineCacheManager.getPayload('ids:payload-hit'), null);
  assert.equal(timelineCacheManager.getPayload('ids:payload-nested'), null);
  timelineCacheManager.clear();
});

test('ID エントリの索引は上書きと削除と追加で残らない', () => {
  timelineCacheManager.clear();
  idsEntry('k', [post(11, 1)]);
  idsEntry('k', [post(22, 2)]);
  timelineCacheManager.updatePostMetrics(11, { like_count: 5 });
  assert.equal(timelineCacheManager.getIds('k').posts[0].like_count, undefined, '上書き前の投稿は書き換えない');
  timelineCacheManager.onPostDeleted(22);
  assert.equal(timelineCacheManager.idsPostIndex.size, 0);
  assert.equal(timelineCacheManager.idsAuthorIndex.size, 0);
  timelineCacheManager.clear();
});

test('onPostCreated で追加された投稿にも索引が付く', () => {
  timelineCacheManager.clear();
  idsEntry('profile:7', [post(11, 7)], { mode: 'profile', profileUserId: 7, subType: 'posts_only', viewerId: 0 });
  timelineCacheManager.onPostCreated({ ...post(12, 7), user_id: 7 });
  timelineCacheManager.updatePostMetrics(12, { like_count: 4 });
  assert.equal(timelineCacheManager.getIds('profile:7').posts.find((p) => p.id === 12).like_count, 4);
  timelineCacheManager.clear();
  assert.equal(timelineCacheManager.idsPostIndex.size, 0);
  assert.equal(timelineCacheManager.idsAuthorIndex.size, 0);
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
