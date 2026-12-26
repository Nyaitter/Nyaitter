'use strict';

const { resolveBracketTagName, resolveStandaloneTagName } = require('./nyarkdown');

const {
  FOOTNOTE_AT, ALERT_AT, LINK_AT, ATTACH_AT, OBJECT_PLACEMENT_AT,
  RUBY_AT, TAG_OPEN_AT, TAG_CLOSE_AT, EMOJI_AT, ESCAPABLE_CHARS,
  matchAt, isEscapedStart, closesTag, findTip, findCloseTagEnd, findFenceEnd, findInlineCodeEnd, findDoubleBracket,
} = require('./nyarkdownSyntax');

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
      const end = findInlineCodeEnd(source, index);
      if (end !== -1) {
        addSpan(index, end);
        index = end;
        continue;
      }
      index += 1;
      continue;
    }

    if (char === '[' && source[index + 1] === '[') {
      const bracket = findDoubleBracket(source, index);
      if (bracket) {
        addSpan(index, bracket.end);
        index = bracket.end;
        continue;
      }
      index += 1;
      continue;
    }

    if (char === '[' && !isEscapedStart(source, index)) {
      let match = matchAt(FOOTNOTE_AT, source, index);
      if (match) {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = matchAt(ALERT_AT, source, index);
      if (match) {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = matchAt(LINK_AT, source, index);
      if (match) {
        // リンクはラベルだけを翻訳対象にし、URL 部分を保護する。
        addSpan(index + 1 + match[1].length, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = matchAt(ATTACH_AT, source, index);
      if (match && resolveStandaloneTagName(match[1]) === 'attach') {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = matchAt(OBJECT_PLACEMENT_AT, source, index);
      if (match && resolveBracketTagName(match[1]) === 'object') {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      // ルビは読みと本文が対なので、本文ごと丸ごと保護する。
      match = matchAt(RUBY_AT, source, index);
      if (match && resolveBracketTagName(match[1]) === 'ruby' && closesTag(match[4], 'ruby', resolveBracketTagName)) {
        addSpan(index, index + match[0].length);
        index += match[0].length;
        continue;
      }
      match = matchAt(TAG_OPEN_AT, source, index);
      if (match) {
        const resolved = resolveBracketTagName(match[1]);
        // 中身が表示テキストでないコードは、閉じタグまで丸ごと保護する。
        if (resolved === 'math' && match[2] === undefined) {
          const end = findCloseTagEnd(source, index + match[0].length, 'math', 1000, resolveBracketTagName);
          if (end !== -1) {
            addSpan(index, end);
            index = end;
            continue;
          }
        }
        if (resolved === 'draw' && match[2] === undefined) {
          const end = findCloseTagEnd(source, index + match[0].length, 'draw', 8000, resolveBracketTagName);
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
          const tip = findTip(source, index + match[0].length, resolveBracketTagName);
          if (tip) {
            addSpan(index, tip.end);
            index = tip.end;
            continue;
          }
        }
        if (resolved) {
          addSpan(index, index + match[0].length);
          index += match[0].length;
          continue;
        }
      }
      match = matchAt(TAG_CLOSE_AT, source, index);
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
        const match = matchAt(EMOJI_AT, source, index);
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
