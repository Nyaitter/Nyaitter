'use strict';

const {
  countEffectiveCharacters,
  expandAbbreviatedTags,
  validateNyarkDown,
  resolveBracketTagName,
  resolveStandaloneTagName,
  BRACKET_TAG_NAMES,
  STANDALONE_TAG_NAMES,
} = require('../../nap_modules/nyaitter/nyarkdown/dist/index.cjs');

// 閉じていない [animate=...] が有効文字数を押し上げる下限で早期に弾く。
// 省略形展開と有効文字数カウント自体が未閉じの連打で二次計算量になるため、
// その前に線形走査で下限だけを確かめる。下限は閉じた animate が
// 有効文字数 0 である仕様と矛盾しない。開き 1 件あたり最短の [an=x] で
// 6 文字とし、閉じは前方の開きと最大で同数までしか対応しないことを使う。
// カウント側の下限は段落（空行区切り）ごとに開きと閉じを対応させ、
// 脚注の定義行は参照されない限り数えないため走査から外す。
// 展開側は全文を1回でたどるため、そちらの下限は全体で対応させる。
// 有効な [draw] の中に開きが大量にある場合は、カウントは 0 でも
// 展開側の走査が重くなるため、展開側の下限で弾く。
// さらに、開きの数が下限に届かなくても、開きから対応する閉じまでの
// 走査量が大きいと処理自体が重くなるため、走査量の上限も見る。
// 走査量は開きごとに対応する閉じ（なければ末尾）までの文字数に
// 250 を掛けたトークン数を足したもので、25M を超えたら弾く。
const ANIMATE_OPEN_MIN_LENGTH = 6;
const ANIMATE_SCAN_WORK_LIMIT = 25_000_000;
const ANIMATE_SCAN_TOKEN_WEIGHT = 250;
const BRACKET_TOKEN_PATTERN = /\[\/?[A-Za-z]{0,8}(?:=[^\]\r\n]{0,200})?\]/g;
const FOOTNOTE_DEF_LINE_PATTERN = /^\[\^[A-Za-z0-9_-]{1,32}\]:/;

function exceedsUnclosedAnimateLowerBound(input, limit) {
  const source = String(input ?? '');
  const max = Number(limit);
  if (!source || !Number.isFinite(max) || max < 0) return false;
  const defRanges = [];
  const blockStarts = [0];
  let lineStart = 0;
  while (lineStart <= source.length) {
    const lineEnd = source.indexOf('\n', lineStart);
    const end = lineEnd === -1 ? source.length : lineEnd;
    const line = source.slice(lineStart, end);
    if (FOOTNOTE_DEF_LINE_PATTERN.test(line)) defRanges.push([lineStart, end]);
    if (line.trim() === '' && lineEnd !== -1) blockStarts.push(lineEnd + 1);
    if (lineEnd === -1) break;
    lineStart = lineEnd + 1;
  }
  let totalDepth = 0;
  const blockDepths = new Map();
  const animateTokens = [];
  let tokenOrdinal = 0;
  let defIndex = 0;
  let blockIndex = 0;
  const pattern = new RegExp(BRACKET_TOKEN_PATTERN.source, 'g');
  let match;
  while ((match = pattern.exec(source)) !== null) {
    while (blockIndex + 1 < blockStarts.length && match.index >= blockStarts[blockIndex + 1]) {
      blockIndex += 1;
    }
    while (defIndex < defRanges.length && match.index >= defRanges[defIndex][1]) defIndex += 1;
    const inDef = defIndex < defRanges.length && match.index >= defRanges[defIndex][0];
    const token = match[0];
    let kind = null;
    if (token.startsWith('[/')) {
      const name = token.slice(2, -1);
      // animate の省略形はすべて a で始まる。該当しないものは解決しない。
      if (name && 'animate'.startsWith(name.toLowerCase())
        && resolveBracketTagName(name) === 'animate') kind = 'close';
    } else {
      const eq = token.indexOf('=');
      if (eq !== -1 && token.slice(eq + 1, -1).length >= 1) {
        const name = token.slice(1, eq);
        if ('animate'.startsWith(name.toLowerCase())
          && resolveBracketTagName(name) === 'animate') kind = 'open';
      }
    }
    if (kind) {
      animateTokens.push({ pos: match.index, ordinal: tokenOrdinal, kind });
      // 対応付けは前向きのみ。先行する閉じは開きと対応しない。
      if (kind === 'open') totalDepth += 1;
      else if (totalDepth > 0) totalDepth -= 1;
      if (!inDef) {
        const depth = blockDepths.get(blockIndex) || 0;
        if (kind === 'open') blockDepths.set(blockIndex, depth + 1);
        else if (depth > 0) blockDepths.set(blockIndex, depth - 1);
      }
    }
    tokenOrdinal += 1;
  }
  if (totalDepth * ANIMATE_OPEN_MIN_LENGTH > max) return true;
  let countBound = 0;
  for (const depth of blockDepths.values()) countBound += depth;
  if (countBound * ANIMATE_OPEN_MIN_LENGTH > max) return true;
  // 開きごとに対応する閉じまでの走査量を足す。閉じがない開きは末尾まで。
  let work = 0;
  const openStack = [];
  for (const token of animateTokens) {
    if (token.kind === 'open') {
      openStack.push(token);
      continue;
    }
    const open = openStack.pop();
    if (!open) continue;
    work += (token.pos - open.pos)
      + ANIMATE_SCAN_TOKEN_WEIGHT * (token.ordinal - open.ordinal);
    if (work > ANIMATE_SCAN_WORK_LIMIT) return true;
  }
  for (const open of openStack) {
    work += (source.length - open.pos)
      + ANIMATE_SCAN_TOKEN_WEIGHT * (tokenOrdinal - open.ordinal);
    if (work > ANIMATE_SCAN_WORK_LIMIT) return true;
  }
  return false;
}

module.exports = {
  countEffectiveCharacters,
  expandAbbreviatedTags,
  exceedsUnclosedAnimateLowerBound,
  validateNyarkDown,
  resolveBracketTagName,
  resolveStandaloneTagName,
  BRACKET_TAG_NAMES,
  STANDALONE_TAG_NAMES,
};
