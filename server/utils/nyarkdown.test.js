'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { countEffectiveCharacters, expandAbbreviatedTags } = require('./nyarkdown');
const { isWithinRange } = require('./settingFormats');

test('装飾コードは 1/3 だけ数える', () => {
	assert.equal(countEffectiveCharacters('[color=red]あいうえお[/color]'), 12);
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
	const range = { min: null, max: 12 };
	const content = '[color=red]あいうえお[/color]';
	assert.ok(content.length > range.max);
	assert.equal(isWithinRange(countEffectiveCharacters(content), range), true);
});

test('省略形は正式名の長さで数え、書き直しても文字数は変わらない', () => {
	assert.equal(countEffectiveCharacters('[col=red]あ[/col]'), countEffectiveCharacters('[color=red]あ[/color]'));
	assert.equal(expandAbbreviatedTags('[col=red]あ[/col]'), '[color=red]あ[/color]');
	assert.equal(expandAbbreviatedTags('[r=2]あ[/r]'), '[r=2]あ[/r]');
	const source = '[col=red][mat]x+1[/mat][/col]';
	assert.equal(countEffectiveCharacters(expandAbbreviatedTags(source)), countEffectiveCharacters(source));
});

test('有効文字数が上限を超えたら通らない', () => {
	const range = { min: null, max: 12 };
	const content = '[color=red]あいうえおか[/color]';
	assert.equal(isWithinRange(countEffectiveCharacters(content), range), false);
});
