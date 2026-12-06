'use strict';

const { resolveBracketTagName, resolveStandaloneTagName } = require('./nyarkdown');

const FOOTNOTE_PATTERN = /^\[\^([A-Za-z0-9_-]{1,32})\]/;
const ALERT_PATTERN = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]/i;
const LINK_PATTERN = /^\[([^\]\r\n]{1,200})\]\((https?:\/\/[^\s<>"']{1,2048})\)/;
const ATTACH_PATTERN = /^\[([a-z]{1,6})=([^\]\s]{1,32}?)(?:\s*\/)?\]/i;
const OBJECT_PLACEMENT_PATTERN = /^\[([a-z]{1,8})=([^\]\s]{1,40}?)\s*\/\]/i;
const RUBY_PATTERN = /^\[([a-z]{1,6})=([^\]\r\n]{1,100})\]([^\[\r\n]{1,200})\[\/([a-z]{0,6})\]/i;
const TAG_OPEN_PATTERN = /^\[([a-z]{1,8})(?:=([^\]\r\n]{1,200}))?\]/i;
const TAG_CLOSE_PATTERN = /^\[\/([a-z]{0,8})\]/i;
const EMOJI_PATTERN = /^_([A-Za-z0-9_-]{1,80}(?::[A-Za-z0-9_-]{1,80})?)_/;
const ESCAPABLE_CHARS = new Set(['\\', '`', '*', '_', '[', ']', '{', '}', '(', ')', '#', '+', '-', '.', '!', '~', '^', '=', '|', '>', '/']);

// 直前のバックスラッシュが奇数個なら、その位置はエスケープされている。
function isEscapedStart(source, index) {
  let count = 0;
  for (let i = index - 1; i >= 0 && source[i] === '\\'; i -= 1) count += 1;
  return count % 2 === 1;
}

// 閉じタグ名が対象タグを閉じるか。空の名前は全てを閉じる専用コードとして扱う。
function isCloseTagFor(closeName, tagName) {
  if (!closeName) return true;
  return resolveBracketTagName(closeName) === tagName;
}

// [tip] の閉じタグまでの終端。入れ子と改行を含む場合は対象にしない。
function findTipEnd(source, innerStart) {
  const pattern = /\[\/([a-z]{0,6})\]/gi;
  pattern.lastIndex = innerStart;
  let candidate;
  while ((candidate = pattern.exec(source)) !== null) {
    if (candidate.index - innerStart > 1000) return -1;
    if (!isCloseTagFor(candidate[1], 'tip')) continue;
    const inner = source.slice(innerStart, candidate.index);
    if (inner.length < 1 || inner.includes('\n')) return -1;
    for (const open of inner.matchAll(/\[([a-z]{1,6})=[^\]\r\n]{1,100}\]/gi)) {
      if (resolveBracketTagName(open[1]) === 'tip') return -1;
    }
    return candidate.index + candidate[0].length;
  }
  return -1;
}

// [math] や [draw] の閉じタグまでの終端。閉じタグとして扱える範囲はライブラリと同じ。
function findCloseTagEnd(source, from, tagName, limit) {
  const pattern = /\[\/([a-z]{0,8})\]/gi;
  pattern.lastIndex = from;
  let candidate;
  while ((candidate = pattern.exec(source)) !== null) {
    if (candidate.index - from > limit) return -1;
    if (!candidate[1] || resolveBracketTagName(candidate[1]) === tagName) {
      return candidate.index + candidate[0].length;
    }
  }
  return -1;
}

// [animate] の閉じタグまでの終端。入れ子は深さで数える。
function findAnimateEnd(source, from) {
  const pattern = /\[(?:\/([a-z]{0,8})|([a-z]{1,8})(?:=[^\]\r\n]{1,200})?)\]/gi;
  pattern.lastIndex = from;
  let depth = 1;
  let candidate;
  while ((candidate = pattern.exec(source)) !== null) {
    if (candidate[0].startsWith('[/')) {
      if (resolveBracketTagName(candidate[1]) === 'animate') {
        depth -= 1;
        if (depth === 0) return candidate.index + candidate[0].length;
      }
      continue;
    }
    if (candidate[2] && resolveBracketTagName(candidate[2]) === 'animate') depth += 1;
  }
  return -1;
}

// コードフェンスの終端（閉じフェンス行の末尾）。閉じなければ -1。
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

// 翻訳してはいけない範囲を出現順に返す。本文として表示されるテキストは含めない。
function findProtectedSpans(source) {
  const spans = [];
  const length = source.length;
  let index = 0;
  const addSpan = (start, end) => { if (end > start) spans.push({ start, end }); };

  while (index < length) {
    const char = source[index];

    if (char === '`' && (index === 0 || source[index - 1] === '\n') && source.startsWith('```', index)) {
      const end = findFenceEnd(source, index);
      if (end !== -1) {
        addSpan(index, end);
        index = end;
        continue;
      }
    }

    if (char === '\\') {
      index += ESCAPABLE_CHARS.has(source[index + 1]) ? 2 : 1;
      continue;
    }

    if (char === '`') {
      const close = source.indexOf('`', index + 1);
      if (close !== -1) {
        const content = source.slice(index + 1, close);
        if (content.length >= 1 && content.length <= 500 && !content.includes('\n')) {
          addSpan(index, close + 1);
          index = close + 1;
          continue;
        }
      }
      index += 1;
      continue;
    }

    if (char === '[' && source[index + 1] === '[') {
      const close = source.indexOf(']]', index + 2);
      if (close !== -1) {
        const content = source.slice(index + 2, close);
        if (content.length >= 1 && content.length <= 100 && !content.includes(']') && !content.includes('\n')) {
          addSpan(index, close + 2);
          index = close + 2;
          continue;
        }
      }
      index += 1;
      continue;
    }

    if (char === '[' && !isEscapedStart(source, index)) {
      const rest = source.slice(index);
      let match = FOOTNOTE_PATTERN.exec(rest);
      if (match) {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = ALERT_PATTERN.exec(rest);
      if (match) {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = LINK_PATTERN.exec(rest);
      if (match) {
        // リンクはラベルだけを翻訳対象にし、URL 部分を保護する。
        addSpan(index + 1 + match[1].length, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = ATTACH_PATTERN.exec(rest);
      if (match && resolveStandaloneTagName(match[1]) === 'attach') {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = OBJECT_PLACEMENT_PATTERN.exec(rest);
      if (match && resolveBracketTagName(match[1]) === 'object') {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      // ルビは読みと本文が対なので、本文ごと丸ごと保護する。
      match = RUBY_PATTERN.exec(rest);
      if (match && resolveBracketTagName(match[1]) === 'ruby' && isCloseTagFor(match[4], 'ruby')) {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = TAG_OPEN_PATTERN.exec(rest);
      if (match) {
        const resolved = resolveBracketTagName(match[1]);
        // 中身が表示テキストでないコードは、閉じタグまで丸ごと保護する。
        if (resolved === 'math' && match[2] === undefined) {
          const end = findCloseTagEnd(source, index + match[0].length, 'math', 1000);
          if (end !== -1) {
            addSpan(index, end);
            index = end;
            continue;
          }
        }
        if (resolved === 'draw' && match[2] === undefined) {
          const end = findCloseTagEnd(source, index + match[0].length, 'draw', 8000);
          if (end !== -1) {
            addSpan(index, end);
            index = end;
            continue;
          }
        }
        if (resolved === 'animate' && match[2] !== undefined) {
          const end = findAnimateEnd(source, index + match[0].length);
          if (end !== -1) {
            addSpan(index, end);
            index = end;
            continue;
          }
        }
        // tip は説明と本文が対なので、本文ごと丸ごと保護する。
        if (resolved === 'tip' && match[2] !== undefined) {
          const end = findTipEnd(source, index + match[0].length);
          if (end !== -1) {
            addSpan(index, end);
            index = end;
            continue;
          }
        }
        if (resolved) {
          addSpan(index, index + match[0].length);
          index += match[0].length;
          continue;
        }
      }
      match = TAG_CLOSE_PATTERN.exec(rest);
      if (match && (!match[1] || resolveBracketTagName(match[1]))) {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      index += 1;
      continue;
    }

    if (char === '_') {
      const prev = index === 0 ? '' : source[index - 1];
      if (!/[A-Za-z0-9_]/.test(prev)) {
        const match = EMOJI_PATTERN.exec(source.slice(index));
        if (match) {
          addSpan(index, index + match[0].length);
          index += match[0].length;
          continue;
        }
      }
      index += 1;
      continue;
    }

    index += 1;
  }
  return spans;
}

// NyarkDown のコードと絵文字コードをプレースホルダへ置き換えた翻訳用テキストと、
// 翻訳結果へ元どおり戻す関数を返す。保護する範囲が無ければ null。
// 戻す関数は、プレースホルダが欠けたり重複したりした結果には null を返す。
function protectTranslationMarkup(source) {
  const text = String(source || '');
  const spans = findProtectedSpans(text);
  if (!spans.length) return null;
  let prefix = 'ND';
  while (text.includes(`{${prefix}`)) prefix += 'X';
  const tokens = spans.map((_, i) => `{${prefix}${i}}`);
  let protectedText = '';
  let cursor = 0;
  spans.forEach((span, i) => {
    protectedText += text.slice(cursor, span.start) + tokens[i];
    cursor = span.end;
  });
  protectedText += text.slice(cursor);
  const restore = (translatedText) => {
    if (typeof translatedText !== 'string') return null;
    let result = translatedText;
    for (let i = spans.length - 1; i >= 0; i -= 1) {
      const at = result.indexOf(tokens[i]);
      if (at === -1) return null;
      if (result.indexOf(tokens[i], at + tokens[i].length) !== -1) return null;
      result = result.slice(0, at) + text.slice(spans[i].start, spans[i].end) + result.slice(at + tokens[i].length);
    }
    return result;
  };
  return { text: protectedText, restore };
}

module.exports = { protectTranslationMarkup };
