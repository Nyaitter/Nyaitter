'use strict';

// getTrendingHashtags のクラスタリング結果が変わらないことの回帰テスト。
// 長さで判定を省く最適化を入れても、統合されるタグと件数は同一でなければならない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const InMemoryAdapter = require('./InMemoryAdapter');

const EXPECTED = {"detailed":{"trends":[{"tag_name":"body","occurrence_count":50},{"tag_name":"post","occurrence_count":50},{"tag_name":"some","occurrence_count":50},{"tag_name":"text","occurrence_count":50},{"tag_name":"テスト投稿","occurrence_count":50},{"tag_name":"#tag1","occurrence_count":29},{"tag_name":"#tag2","occurrence_count":26},{"tag_name":"#tag3","occurrence_count":23},{"tag_name":"#tag100","occurrence_count":22},{"tag_name":"#tag4","occurrence_count":20}],"hashtags":[{"tag_name":"#tag1","occurrence_count":29},{"tag_name":"#tag2","occurrence_count":26},{"tag_name":"#tag3","occurrence_count":23},{"tag_name":"#tag100","occurrence_count":22},{"tag_name":"#tag4","occurrence_count":20},{"tag_name":"#tag111","occurrence_count":18},{"tag_name":"#tag5","occurrence_count":17},{"tag_name":"#tag6","occurrence_count":11},{"tag_name":"#tag7","occurrence_count":9},{"tag_name":"#tag8","occurrence_count":7}],"tags":[{"tag_name":"body","occurrence_count":50},{"tag_name":"post","occurrence_count":50},{"tag_name":"some","occurrence_count":50},{"tag_name":"text","occurrence_count":50},{"tag_name":"テスト投稿","occurrence_count":50},{"tag_name":"word","occurrence_count":4},{"tag_name":"again","occurrence_count":2},{"tag_name":"hello","occurrence_count":2},{"tag_name":"long","occurrence_count":2},{"tag_name":"beta","occurrence_count":1}],"words":[{"tag_name":"beta-long-word","occurrence_count":3},{"tag_name":"alpha","occurrence_count":2}]},"hashtags":[{"tag_name":"#tag1","occurrence_count":29},{"tag_name":"#tag2","occurrence_count":26},{"tag_name":"#tag3","occurrence_count":23},{"tag_name":"#tag100","occurrence_count":22},{"tag_name":"#tag4","occurrence_count":20},{"tag_name":"#tag111","occurrence_count":18},{"tag_name":"#tag5","occurrence_count":17},{"tag_name":"#tag6","occurrence_count":11},{"tag_name":"#tag7","occurrence_count":9},{"tag_name":"#tag8","occurrence_count":7},{"tag_name":"#tag0","occurrence_count":5},{"tag_name":"#tag9","occurrence_count":4},{"tag_name":"#nyaitter","occurrence_count":3},{"tag_name":"#abcdefghij","occurrence_count":2},{"tag_name":"#日本語テス","occurrence_count":2},{"tag_name":"#abc","occurrence_count":1}],"words":[{"tag_name":"beta-long-word","occurrence_count":3},{"tag_name":"alpha","occurrence_count":2}],"tags":[{"tag_name":"body","occurrence_count":50},{"tag_name":"post","occurrence_count":50},{"tag_name":"some","occurrence_count":50},{"tag_name":"text","occurrence_count":50},{"tag_name":"テスト投稿","occurrence_count":50},{"tag_name":"word","occurrence_count":4},{"tag_name":"again","occurrence_count":2},{"tag_name":"hello","occurrence_count":2},{"tag_name":"long","occurrence_count":2},{"tag_name":"beta","occurrence_count":1},{"tag_name":"here","occurrence_count":1},{"tag_name":"short","occurrence_count":1},{"tag_name":"typo","occurrence_count":1}]};

function buildAdapter() {
  const adapter = new InMemoryAdapter({});
  const now = Date.now();
  let id = 0;
  const add = (userId, content, tags) => {
    id += 1;
    adapter.posts.set(id, { id, userId, content, viewContent: content, tags: tags || [], createdAt: new Date(now - id * 1000).toISOString() });
    adapter.postIdsNewest.push(id);
  };
  for (let i = 0; i < 300; i++) add(100 + (i % 50), `post body ${i} #tag${i % 120} some text テスト投稿です`, [`tag${i % 120}`]);
  add(1, 'hello #nyaitter world', ['nyaitter']);
  add(2, 'hello #nyaitter again', ['nyaitter']);
  add(3, 'typo #nyaiter here', ['nyaiter']);
  add(5, 'long #abcdefghij tag', ['abcdefghij']);
  add(6, 'long #abcdefghij again', ['abcdefghij']);
  add(7, 'short #abc tag', ['abc']);
  add(8, 'jp #日本語テスト です', ['日本語テスト']);
  add(9, 'jp #日本語テス です', ['日本語テス']);
  add(10, 'word alpha', ['alpha', 'beta-long-word']);
  add(11, 'word alphx', ['alphx', 'beta-long-word']);
  add(12, 'word beta', ['beta-long-word']);
  return adapter;
}

test('トレンド集計のクラスタリング結果が従来と一致する', async () => {
  const adapter = buildAdapter();
  const detailed = await adapter.getTrendingHashtags(10, { detailed: true });
  const hashtags = await adapter.getTrendingHashtags(50, { type: 'hashtags' });
  const words = await adapter.getTrendingHashtags(25, { type: 'words' });
  const tags = await adapter.getTrendingHashtags(25, { type: 'tags' });
  assert.deepEqual({ detailed, hashtags, words, tags }, EXPECTED);
});

test('長さが大きく違うタグは統合されず、近いタグは統合される', async () => {
  const adapter = buildAdapter();
  const hashtags = await adapter.getTrendingHashtags(50, { type: 'hashtags' });
  const byName = new Map(hashtags.map((h) => [h.tag_name, h.occurrence_count]));
  assert.equal(byName.get('#nyaitter'), 3);
  assert.equal(byName.get('#abcdefghij'), 2);
  assert.equal(byName.get('#abc'), 1);
  assert.equal(byName.get('#日本語テス'), 2);
});

test('対象年齢が付いた投稿はトレンド集計に入らない', async () => {
  const adapter = buildAdapter();
  const now = Date.now();
  adapter.posts.set(10001, {
    id: 10001, userId: 1, content: 'adult #adultonly', viewContent: 'adult #adultonly',
    tags: ['adultonly'], age_rating: 18, createdAt: new Date(now).toISOString(),
  });
  adapter.postIdsNewest.push(10001);
  const hashtags = await adapter.getTrendingHashtags(50, { type: 'hashtags' });
  const words = await adapter.getTrendingHashtags(25, { type: 'words' });
  assert.equal(hashtags.some((h) => h.tag_name === '#adultonly'), false, '対象年齢つき投稿のタグは集計に出ない');
  assert.equal(words.some((w) => w.tag_name === 'adultonly'), false, '対象年齢つき投稿の単語は集計に出ない');
});
