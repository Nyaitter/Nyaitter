'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { countEffectiveCharacters } = require('./nyarkdown');
const { isWithinRange } = require('./settingFormats');

const RANGE = { min: null, max: 10 };

test('装飾コードは文字数に数えない', () => {
	assert.equal(countEffectiveCharacters('[color=red]あいうえお[/color]'), 5);
	assert.equal(countEffectiveCharacters('**あ** *い* ~~う~~'), 5);
});

test('リンクはラベルだけを数える', () => {
	assert.equal(countEffectiveCharacters('[表示](https://example.com/path)'), 2);
});

test('アタッチメント参照と脚注ラベルは数えない', () => {
	assert.equal(countEffectiveCharacters('あ[attach=img1]い'), 2);
	assert.equal(countEffectiveCharacters('あ[^1]い\n\n[^1]: 脚注'), 4);
});

test('ルビの読みと tip の文は数えない', () => {
	assert.equal(countEffectiveCharacters('[ruby=かんじ]漢字[/ruby]'), 2);
	assert.equal(countEffectiveCharacters('[tip=説明の文]本文[/tip]'), 2);
});

test('コードの中身は数える', () => {
	assert.equal(countEffectiveCharacters('`ab`'), 2);
	assert.equal(countEffectiveCharacters('```\nabc\n```'), 3);
});

test('装飾で生の長さが上限を超えても有効文字数が範囲内なら通る', () => {
	const content = '[color=red]あいうえおかきくけこ[/color]';
	assert.ok(content.length > RANGE.max);
	assert.equal(isWithinRange(countEffectiveCharacters(content), RANGE), true);
});

test('有効文字数が上限を超えたら通らない', () => {
	const content = '[color=red]あいうえおかきくけこさ[/color]';
	assert.equal(isWithinRange(countEffectiveCharacters(content), RANGE), false);
});
