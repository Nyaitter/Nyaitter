'use strict';

// 第72ラウンドC: あいまい検索と翻訳類似度の二次計算、
// 検索クエリの型混同による例外の回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const express = require('express');
const InMemoryAdapter = require('../adapters/database/InMemoryAdapter');
const {
  calculateStringSimilarity,
  boundedStringSimilarity,
  isFuzzyMatch,
  createFuzzyMatcher,
} = require('../utils/fuzzySearch');

// 従来の全行列計算。等価性の物差しとしてテスト内に置く。
function referenceSimilarity(str1, str2) {
  const s1 = String(str1 || '').trim().toLowerCase().replace(/^[#＃]/, '');
  const s2 = String(str2 || '').trim().toLowerCase().replace(/^[#＃]/, '');
  if (s1 === s2) return 1;
  if (!s1 || !s2) return 0;
  const maxLen = Math.max(s1.length, s2.length);
  const minLen = Math.min(s1.length, s2.length);
  const substringSim = (s1.includes(s2) || s2.includes(s1)) ? minLen / maxLen : 0;
  const d = Array.from({ length: s1.length + 1 }, () => new Array(s2.length + 1).fill(0));
  for (let i = 0; i <= s1.length; i += 1) d[i][0] = i;
  for (let j = 0; j <= s2.length; j += 1) d[0][j] = j;
  for (let i = 1; i <= s1.length; i += 1) {
    for (let j = 1; j <= s2.length; j += 1) {
      const cost = s1[i - 1] === s2[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
    }
  }
  const levSim = 1 - d[s1.length][s2.length] / maxLen;
  let diceSim = 0;
  if (s1.length >= 2 && s2.length >= 2) {
    const counts = new Map();
    for (let i = 0; i + 1 < s1.length; i += 1) {
      const gram = s1.slice(i, i + 2);
      counts.set(gram, (counts.get(gram) || 0) + 1);
    }
    let intersection = 0;
    for (let i = 0; i + 1 < s2.length; i += 1) {
      const gram = s2.slice(i, i + 2);
      if ((counts.get(gram) || 0) > 0) {
        intersection += 1;
        counts.set(gram, counts.get(gram) - 1);
      }
    }
    diceSim = (2 * intersection) / ((s1.length - 1) + (s2.length - 1));
  }
  return Math.max(substringSim, levSim, diceSim);
}

function referenceFuzzy(text, query, threshold = 0.8) {
  const target = String(text || '').trim().toLowerCase();
  const q = String(query || '').trim().toLowerCase().replace(/^[#＃]/, '');
  if (!target || !q) return false;
  if (target.includes(q)) return true;
  if (q.length <= 1) return false;
  for (const windowLen of [q.length, q.length - 1, q.length + 1]) {
    if (windowLen <= 0 || windowLen > target.length) continue;
    for (let i = 0; i <= target.length - windowLen; i += 1) {
      if (referenceSimilarity(target.slice(i, i + windowLen), q) >= threshold) return true;
    }
  }
  return false;
}

test('類似度とあいまい判定は従来の計算と一致する', () => {
  let seed = 12345;
  const rnd = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const alphabet = ['あ', 'い', 'う', 'a', 'b', ' ', '#', '＃', '\t', '　', 'か', 'A'];
  const randomText = (max) => Array.from(
    { length: Math.floor(rnd() * max) },
    () => alphabet[Math.floor(rnd() * alphabet.length)],
  ).join('');
  for (let i = 0; i < 1500; i += 1) {
    const a = randomText(16);
    const b = randomText(16);
    const expected = referenceSimilarity(a, b);
    assert.equal(calculateStringSimilarity(a, b), expected);
    for (const threshold of [0.5, 0.8, 0.9, 1]) {
      const bounded = boundedStringSimilarity(a, b, threshold);
      if (expected >= threshold) assert.equal(bounded, expected);
      else assert.ok(bounded < threshold);
    }
  }
  for (let i = 0; i < 1500; i += 1) {
    const text = randomText(30);
    const query = randomText(10);
    for (const threshold of [0.5, 0.8, 0.9, 0.95, 1, 1.1]) {
      assert.equal(isFuzzyMatch(text, query, threshold), referenceFuzzy(text, query, threshold));
    }
  }
  // ビット並列の経路に入る長さでも一致する。
  for (let i = 0; i < 60; i += 1) {
    const a = randomText(200);
    const b = randomText(200);
    assert.equal(calculateStringSimilarity(a, b), referenceSimilarity(a, b));
  }
});

test('長い検索語と長い本文でも二次計算にならない', () => {
  const started = Date.now();
  assert.equal(isFuzzyMatch('あ'.repeat(1000), 'い'.repeat(200), 0.8), false);
  assert.equal(isFuzzyMatch('あいうえおかきくけこ'.repeat(100), 'さしすせそたちつてと', 0.8), false);
  assert.ok(Date.now() - started < 200, `あいまい検索が遅い: ${Date.now() - started}ms`);
});

test('翻訳候補の類似度は候補数分でも二次計算にならない', () => {
  const source = Array.from({ length: 3000 }, (_, i) => 'あいうえおかきくけこ'[i % 10]).join('');
  const candidate = Array.from({ length: 3000 }, (_, i) => 'あいうえおさしすせそ'[i % 10]).join('');
  const started = Date.now();
  for (let i = 0; i < 50; i += 1) {
    assert.ok(boundedStringSimilarity(source, candidate, 0.9) < 0.9);
  }
  assert.ok(Date.now() - started < 500, `類似度計算が遅い: ${Date.now() - started}ms`);
  const similarStarted = Date.now();
  assert.equal(calculateStringSimilarity('あ'.repeat(3000), 'い'.repeat(3000)), 0);
  assert.ok(Date.now() - similarStarted < 100, `類似度計算が遅い: ${Date.now() - similarStarted}ms`);
});

test('検索クエリが文字列でなくても例外にならない', async (t) => {
  const db = new InMemoryAdapter();
  const app = express();
  app.use(express.json());
  app.locals.dbAdapter = db;
  app.use('/posts', require('./posts'));
  app.use('/users', require('./users'));
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const posts = await fetch(`${base}/posts/search?q[]=a&q[]=b`);
  assert.equal(posts.status, 200);
  assert.deepEqual((await posts.json()).posts, []);

  const users = await fetch(`${base}/users/search?q[x]=1`);
  assert.equal(users.status, 200);
  assert.deepEqual((await users.json()).users, []);
});

test('prepared query bigram bound preserves every legacy accepted/rejected window, including normalization and repeated grams', () => {
  let seed = 0x91a4c67b;
  const rand = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  const alphabet = [...'aAbBcDxyz猫狗はのあい 　#＃!?', '😀', '😺', '\t', '\n', '\u00a0', '\ufeff'];
  const random = n => Array.from({length:n},()=>alphabet[rand(alphabet.length)]).join('');
  const queries = ['Nyarkdown','aaaaa','abababa','にゃいたー','##abcde','＃猫のいる日','😀猫😺犬あ','ab cd xy','あいうえおか','ＡＢＣＤＥＦ'];
  for(let i=0;i<80;i++)queries.push(random(5+rand(9)));
  for(const query of queries){
    const match=createFuzzyMatcher(query,0.8);
    const norm=String(query).trim().toLowerCase().replace(/^[#＃]/,'');
    const texts=['',norm,query,'#'+norm,'##'+norm,'　'+norm+'　',norm+'#', 'z'.repeat(60)];
    for(let j=0;j<20;j++){
      texts.push(random(5+rand(35)));
      if(norm.length>1){
        const k=rand(norm.length), replacement=alphabet[rand(alphabet.length)];
        texts.push(random(rand(5))+norm.slice(0,k)+norm.slice(k+1)+random(rand(5)));
        texts.push(' '+norm.slice(0,k)+replacement+norm.slice(k+1)+'#');
        texts.push(norm.slice(0,k)+replacement+norm.slice(k));
        texts.push(norm.slice(0,k)+norm.slice(k+1,k+2)+norm.slice(k,k+1)+norm.slice(k+2));
      }
    }
    for(const text of texts){
      const expected=referenceFuzzy(text,query,0.8);
      assert.equal(match(text),expected,JSON.stringify({query,text}));
      assert.equal(isFuzzyMatch(text,query,0.8),expected);
    }
  }
  // All binary words of length five and all binary target strings up to
  // seven code units: repetitive bigrams and 80%-boundary edit distances.
  const binary=(x,n)=>x.toString(2).padStart(n,'0').replaceAll('0','a').replaceAll('1','b');
  for(let q=0;q<32;q++){
    const query=binary(q,5),match=createFuzzyMatcher(query);
    for(let n=4;n<=7;n++)for(let i=0;i<2**n;i++){
      const text=binary(i,n);
      assert.equal(match(text),referenceFuzzy(text,query),JSON.stringify({query,text}));
    }
  }
});
