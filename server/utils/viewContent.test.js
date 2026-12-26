'use strict';

// extractViewContent の抽出結果がタグ解決のメモ化と現在位置マッチでも変わらないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extractViewContent } = require('./viewContent');
const { protectTranslationMarkup } = require('./translationMarkup');

const GOLDEN_CASES = [
  ['[color=red]赤い文字[/color]と通常文', '赤い文字と通常文'],
  ['[col=blue]青[/col] [size=20]大[/size]', '青 大'],
  ['[math]x^2+1[/math]前後', '前後'],
  ['[draw]line(0,0)[/draw]前後', '前後'],
  ['[animate=2][color=red]a[/color][/animate]後', '後'],
  ['[ruby=かんじ]漢字[/ruby]です', '漢字です'],
  ['[tip=説明文]本文[/tip]です', '本文です'],
  ['[attach=123]添付', '添付'],
  ['[表示](https://example.com/a)リンク', '表示リンク'],
  ['_emoji_name_絵文字', '絵文字'],
  ['||秘密||公開', '公開'],
  ['`code`通常', '通常'],
  ['```\ncode block\n```\n後続', '後続'],
  ['**太字**と*斜体*と~~取消~~', '太字と斜体と取消'],
  ['脚注[^1]です。\n[^1]: 脚注の本文', '脚注です。\n\n脚注の本文'],
  ['[未知=値]中身[/未知]', '[未知=値]中身[/未知]'],
  ['[color=red]未閉鎖', '未閉鎖'],
  ['[[二重]]ブラケット', '二重ブラケット'],
  ['\\[color=red]エスケープ', '[color=red]エスケープ'],
  ['## 見出し\n> 引用\n| 表 | セル |', '見出し\n引用\n表 | セル'],
];

test('extractViewContent は代表ケースで従来どおり抽出する', () => {
  for (const [input, expected] of GOLDEN_CASES) {
    assert.equal(extractViewContent(input), expected, `input=${JSON.stringify(input)}`);
  }
});

test('extractViewContent は表とパイプの整えを従来どおり行う', () => {
  const cases = [
    ['| a | b |\n|---|---|\n| 1 | 2 |', 'a | b\n\n1 | 2'],
    ['| a | b |\n| --- | --- |\n| 1 | 2 |', 'a | b\n\n1 | 2'],
    ['|a|b|\n|:---|---:|\n|c|d|', 'a|b\n\nc|d'],
    ['---\n本文\n***\n___', '本文'],
    ['# 見出し\n## 見出し2\n本文', '見出し\n見出し2\n本文'],
    ['> 引用行\n> 続き', '引用行\n続き'],
    ['text | tail\nnext | line', 'text | tail\nnext | line'],
    ['|先頭パイプ\n行末パイプ|', '先頭パイプ\n行末パイプ'],
    // パイプだけの行は空行になる。行をまたいで改行を消す従来の挙動は直している。
    ['a\n|\nb', 'a\n\nb'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(extractViewContent(input), expected, `input=${JSON.stringify(input)}`);
  }
});

test('extractViewContent は入れ子の animate 対応を従来どおり行う', () => {
  const cases = [
    ['[animate=x]a[animate=y]b[/animate]c[/animate]後', '後'],
    ['[animate=x]a[/animate]b[animate=y]c[/animate]d', 'bd'],
    ['[animate=x]未閉じ', '未閉じ'],
    ['[animate=x]a[animate=y]b', 'ab'],
    ['[/animate]先行閉じ[animate=x]a[/animate]', '先行閉じ'],
    ['[animate=x]a[/an]b', 'b'],
    ['[animate=x][animate=y][animate=z]deep[/animate][/animate][/animate]', ''],
    ['a[animate=x]b[/animate]c[animate=y]d', 'acd'],
  ];
  for (const [input, expected] of cases) {
    assert.equal(extractViewContent(input), expected, `input=${JSON.stringify(input)}`);
  }
});

test('extractViewContent は改行の連打で極端に遅くならない', () => {
  const start = Date.now();
  assert.equal(extractViewContent('\n'.repeat(40000)), '');
  assert.equal(extractViewContent('[animate=x]'.repeat(8000)), '');
  assert.ok(Date.now() - start < 5000, `elapsed=${Date.now() - start}ms`);
});
test('extractViewContent は繰り返し呼んでも同じ結果を返す', () => {
  const input = '[color=red]赤[/color][tip=説明]本文[/tip][math]x[/math]'.repeat(20);
  const first = extractViewContent(input);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(extractViewContent(input), first);
  }
  assert.equal(extractViewContent(null), '');
  assert.equal(extractViewContent(''), '');
});

test('抽出と翻訳で構文の認識をそろえつつ、本文と保護範囲は用途別に保つ', () => {
  const cases = [
    [
      String.raw`\[size=2]文字 \\[size=2]表示[/size] \_cat_ [s=2]曖昧[/s]`,
      String.raw`[size=2]文字 \表示 _cat_ [s=2]曖昧[/s]`,
      String.raw`\[size=2]文字 \\{ND0}表示{ND1} \_cat_ [s=2]曖昧[/s]`,
    ],
    [
      '先 `inline [color=red]` [[二重]] [リンク](https://example.test/guide) _cat_',
      '先  二重 リンク',
      '先 {ND0} {ND1} [リンク{ND2} {ND3}',
    ],
    [
      '前\n```text\n[math]1+2[/math]\n```\n後 _cat_ word_cat_',
      '前\n\n後  word_cat_',
      '前\n{ND0}\n後 {ND1} word_cat_',
    ],
    [
      '前 [ruby=よみ]漢字[/ru] と [tip=説明]表示[/ti] 後',
      '前 漢字 と 表示 後',
      '前 {ND0} と {ND1} 後',
    ],
    [
      '脚注[^memo]です。\n[^memo]: 本文 [math]x[/math] [draw]line[/draw]',
      '脚注です。\n\n本文',
      '脚注{ND0}です。\n{ND1}: 本文 {ND2} {ND3}',
    ],
    [
      '[m]数式[/] [d=普通]表示[/d] [draw]line[/dr] [tip=1]外[tip=2]内[/tip]後[/tip]',
      '[d=普通]表示[/d]  外内後',
      '{ND0} [d=普通]表示[/d] {ND1} {ND2}外{ND3}後{ND4}',
    ],
  ];

  for (const [source, visible, protectedText] of cases) {
    assert.equal(extractViewContent(source), visible);
    const translation = protectTranslationMarkup(source);
    assert.equal(translation.text, protectedText);
    assert.equal(translation.restore(protectedText), source);
  }
});
