'use strict';

// 表示本文の抽出と翻訳で使う、依存のない NyarkDown 構文の部品。
const FOOTNOTE_AT = /\[\^([A-Za-z0-9_-]{1,32})\]/y;
const ALERT_AT = /\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/iy;
const LINK_AT = /\[([^\]\r\n]{1,200})\]\((https?:\/\/[^\s<>"']{1,2048})\)/y;
const ATTACH_AT = /\[([a-z]{1,6})=([^\]\s]{1,32}?)(?:\s*\/)?\]/iy;
const OBJECT_PLACEMENT_AT = /\[([a-z]{1,8})=([^\]\s]{1,40}?)\s*\/\]/iy;
const RUBY_AT = /\[([a-z]{1,6})=([^\]\r\n]{1,100})\]([^\[\r\n]{1,200})\[\/([a-z]{0,6})\]/iy;
const TAG_OPEN_AT = /\[([a-z]{1,8})(?:=([^\]\r\n]{1,200}))?\]/iy;
const TAG_CLOSE_AT = /\[\/([a-z]{0,8})\]/iy;
const EMOJI_AT = /_([A-Za-z0-9_-]{1,80}(?::[A-Za-z0-9_-]{1,80})?)_/y;
const TIP_CLOSE_SEARCH_PATTERN = /\[\/([a-z]{0,6})\]/gi;
const CLOSE_TAG_SEARCH_PATTERN = /\[\/([a-z]{0,8})\]/gi;
const ESCAPABLE_CHARS = new Set(['\\', '`', '*', '_', '[', ']', '{', '}', '(', ')', '#', '+', '-', '.', '!', '~', '^', '=', '|', '>', '/']);

function matchAt(pattern, source, index) {
  pattern.lastIndex = index;
  return pattern.exec(source);
}

function isEscapedStart(source, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) count += 1;
  return count % 2 === 1;
}

function closesTag(closeName, tagName, resolveBracketTagName) {
  return !closeName || resolveBracketTagName(closeName) === tagName;
}

// tip の入れ子と改行は本文に含められない。
function findTip(source, innerStart, resolveBracketTagName) {
  const pattern = TIP_CLOSE_SEARCH_PATTERN;
  pattern.lastIndex = innerStart;
  let candidate;
  while ((candidate = pattern.exec(source)) !== null) {
    if (candidate.index - innerStart > 1000) return null;
    if (!closesTag(candidate[1], 'tip', resolveBracketTagName)) continue;
    const inner = source.slice(innerStart, candidate.index);
    if (inner.length < 1 || inner.includes('\n')) return null;
    for (const open of inner.matchAll(/\[([a-z]{1,6})=[^\]\r\n]{1,100}\]/gi)) {
      if (resolveBracketTagName(open[1]) === 'tip') return null;
    }
    return { content: inner, end: candidate.index + candidate[0].length };
  }
  return null;
}

function findCloseTagEnd(source, from, tagName, limit, resolveBracketTagName) {
  const pattern = CLOSE_TAG_SEARCH_PATTERN;
  pattern.lastIndex = from;
  let candidate;
  while ((candidate = pattern.exec(source)) !== null) {
    if (candidate.index - from > limit) return -1;
    if (closesTag(candidate[1], tagName, resolveBracketTagName)) {
      return candidate.index + candidate[0].length;
    }
  }
  return -1;
}

function findFenceEnd(source, start) {
  const openLineEnd = source.indexOf('\n', start);
  const openLine = source.slice(start, openLineEnd === -1 ? source.length : openLineEnd);
  if (!/^```[^`\r\n]*$/.test(openLine)) return -1;
  let pos = openLineEnd === -1 ? source.length : openLineEnd + 1;
  while (pos < source.length) {
    const lineEnd = source.indexOf('\n', pos);
    const line = source.slice(pos, lineEnd === -1 ? source.length : lineEnd);
    if (/^```\s*$/.test(line)) return lineEnd === -1 ? source.length : lineEnd;
    if (lineEnd === -1) return -1;
    pos = lineEnd + 1;
  }
  return -1;
}

function findInlineCodeEnd(source, start) {
  const close = source.indexOf('`', start + 1);
  if (close === -1) return -1;
  const content = source.slice(start + 1, close);
  return content.length >= 1 && content.length <= 500 && !content.includes('\n') ? close + 1 : -1;
}

function findDoubleBracket(source, start) {
  const close = source.indexOf(']]', start + 2);
  if (close === -1) return null;
  const content = source.slice(start + 2, close);
  if (content.length < 1 || content.length > 100 || content.includes(']') || content.includes('\n')) return null;
  return { content, end: close + 2 };
}

module.exports = {
  FOOTNOTE_AT, ALERT_AT, LINK_AT, ATTACH_AT, OBJECT_PLACEMENT_AT,
  RUBY_AT, TAG_OPEN_AT, TAG_CLOSE_AT, EMOJI_AT, ESCAPABLE_CHARS,
  matchAt, isEscapedStart, closesTag, findTip, findCloseTagEnd, findFenceEnd, findInlineCodeEnd, findDoubleBracket,
};
