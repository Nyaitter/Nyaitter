'use strict';

// extractViewContent の抽出結果がタグ解決のメモ化と現在位置マッチでも変わらないことの回帰テスト。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const { extractViewContent } = require('./viewContent');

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

test('extractViewContent は繰り返し呼んでも同じ結果を返す', () => {
  const input = '[color=red]赤[/color][tip=説明]本文[/tip][math]x[/math]'.repeat(20);
  const first = extractViewContent(input);
  for (let i = 0; i < 5; i += 1) {
    assert.equal(extractViewContent(input), first);
  }
  assert.equal(extractViewContent(null), '');
  assert.equal(extractViewContent(''), '');
});
