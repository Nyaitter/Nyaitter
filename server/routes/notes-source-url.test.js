'use strict';

// コミュニティノートの出典URLに認証情報を含められないことの回帰テスト。
// 出典は全閲覧者に表示されるため、資格情報を埋め込んだURLを通すと
// 秘密の漏えいや、表示先ホストの偽装に使われる。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { normalizeSources } = require('./notes');

test('認証情報を含む出典URLは落とされる', () => {
  const sources = normalizeSources([
    { url: 'https://user:pass@example.com/a' },
    { url: 'https://user@example.com/b' },
    { url: 'https://example.com/c' },
  ]);
  assert.deepEqual(sources.map((source) => source.url), ['https://example.com/c']);
});

test('https でない出典URLは従来どおり落とされる', () => {
  const sources = normalizeSources([
    { url: 'http://example.com/a' },
    { url: 'javascript:alert(1)' },
    { url: 'https://example.com/b' },
  ]);
  assert.deepEqual(sources.map((source) => source.url), ['https://example.com/b']);
});
