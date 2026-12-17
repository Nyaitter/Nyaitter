'use strict';

/**
 * ViewContent:
 * 元のテキストから「表示される本文だけ」を抽出する。
 * 検索、トレンド抽出、おすすめ、タグ抽出の照合対象はすべてこれに統一する。
 *
 * 対象にしないもの: 装飾タグとその値、[math]／[draw]／[animate] の中身、
 * コードフェンスとインラインコードの中身、ルビの読み、tip の説明文、
 * スポイラーの中身、リンクの URL、脚注のラベル、絵文字コード。
 * ルビと tip は本文側だけを残す。脚注は参照された定義の本文だけを残す。
 */

const {
  FOOTNOTE_AT, ALERT_AT, LINK_AT, ATTACH_AT, OBJECT_PLACEMENT_AT,
  RUBY_AT, TAG_OPEN_AT, TAG_CLOSE_AT, EMOJI_AT, ESCAPABLE_CHARS,
  matchAt, isEscapedStart, closesTag, findTip, findCloseTagEnd, findFenceEnd, findInlineCodeEnd, findDoubleBracket,
} = require('./nyarkdownSyntax');

// タグ名の表と解決規則は NyarkDown ライブラリ（src/tags.js）と同じ。
// このファイルは D1 ワーカーからも読み込まれるため、外部ライブラリに依存させない。
const BRACKET_TAG_NAMES = [
  'color', 'size', 'rotate', 'x', 'y', 'ruby', 'tip',
  'object', 'animate', 'math', 'draw',
  'opacity', 'scale', 'blur', 'spacing', 'bg', 'origin', 'z', 'flip', 'shape',
  'shadow', 'blink', 'reveal', 'hide',
  'weight', 'width', 'outline',
  'leading', 'font', 'dot', 'grad', 'wave', 'double', 'glow', 'skew', 'align',
  'vertical', 'frame', 'indent', 'highlight', 'underline',
];
const STANDALONE_TAG_NAMES = ['attach'];

const bracketTagNameCache = new Map();
const standaloneTagNameCache = new Map();

function resolveBracketTagName(abbreviation) {
  const prefix = String(abbreviation || '').toLowerCase();
  if (!prefix) return null;
  const cached = bracketTagNameCache.get(prefix);
  if (cached !== undefined) return cached;
  const matches = BRACKET_TAG_NAMES.filter((name) => name.startsWith(prefix));
  const resolved = matches.length === 1 ? matches[0] : null;
  if (bracketTagNameCache.size < 2048) bracketTagNameCache.set(prefix, resolved);
  return resolved;
}

function resolveStandaloneTagName(abbreviation) {
  const prefix = String(abbreviation || '').toLowerCase();
  if (!prefix) return null;
  const cached = standaloneTagNameCache.get(prefix);
  if (cached !== undefined) return cached;
  const matches = STANDALONE_TAG_NAMES.filter((name) => name.startsWith(prefix));
  const resolved = matches.length === 1 ? matches[0] : null;
  if (standaloneTagNameCache.size < 2048) standaloneTagNameCache.set(prefix, resolved);
  return resolved;
}

const FOOTNOTE_DEF_PATTERN = /^\[\^([A-Za-z0-9_-]{1,32})\]:[ \t]*(.*)$/;
const ANIMATE_TAG_SEARCH_PATTERN = /\[(?:\/([a-z]{0,8})|([a-z]{1,8})(?:=[^\]\r\n]{1,200})?)\]/gi;
const SPOILER_MAX_LENGTH = 1000;

// [animate] の対応付けを1回の走査で求める。開きタグごとに末尾まで
// 探すと未閉じの連打で二次計算量になるため、対応表を作って引く。
// 対応は括弧の対応と同じく後入れ先出しで決まる。
function buildAnimateCloseIndex(source) {
  const pattern = ANIMATE_TAG_SEARCH_PATTERN;
  pattern.lastIndex = 0;
  const ends = new Map();
  const stack = [];
  let candidate;
  while ((candidate = pattern.exec(source)) !== null) {
    if (candidate[0].startsWith('[/')) {
      if (resolveBracketTagName(candidate[1]) === 'animate') {
        const openEnd = stack.pop();
        if (openEnd !== undefined) ends.set(openEnd, candidate.index + candidate[0].length);
      }
      continue;
    }
    if (candidate[2] && resolveBracketTagName(candidate[2]) === 'animate') {
      stack.push(candidate.index + candidate[0].length);
    }
  }
  return ends;
}

// 脚注の定義行を取り除き、定義の本文をラベルごとに返す。
function takeFootnoteDefinitions(source) {
  const definitions = new Map();
  const lines = source.split('\n');
  let inFence = false;
  const kept = lines.map((line) => {
    if (/^```/.test(line)) {
      inFence = !inFence;
      return line;
    }
    if (inFence) return line;
    const match = FOOTNOTE_DEF_PATTERN.exec(line);
    if (match) {
      if (!definitions.has(match[1])) definitions.set(match[1], match[2]);
      return '';
    }
    return line;
  });
  return { text: kept.join('\n'), definitions };
}

// 表示される本文だけを残す走査。本体は extractDisplayText。
function scanDisplayText(source, footnoteRefs) {
  const length = source.length;
  let output = '';
  let index = 0;
  let animateIndex = null;

  while (index < length) {
    const char = source[index];

    if (char === '`' && (index === 0 || source[index - 1] === '\n') && source.startsWith('```', index)) {
      const end = findFenceEnd(source, index);
      if (end !== -1) {
        index = end;
        continue;
      }
    }

    if (char === '\\') {
      if (ESCAPABLE_CHARS.has(source[index + 1])) {
        output += source[index + 1];
        index += 2;
      } else {
        output += char;
        index += 1;
      }
      continue;
    }

    if (char === '`') {
      const end = findInlineCodeEnd(source, index);
      if (end !== -1) {
        index = end;
        continue;
      }
      output += char;
      index += 1;
      continue;
    }

    if (char === '|' && source[index + 1] === '|') {
      const lineEnd = source.indexOf('\n', index);
      const close = source.indexOf('||', index + 2);
      if (close !== -1 && close - index - 2 >= 1 && close - index - 2 <= SPOILER_MAX_LENGTH
        && (lineEnd === -1 || close < lineEnd)) {
        index = close + 2;
        continue;
      }
      output += char;
      index += 1;
      continue;
    }

    if (char === '[' && source[index + 1] === '[') {
      const bracket = findDoubleBracket(source, index);
      if (bracket) {
        output += bracket.content;
        index = bracket.end;
        continue;
      }
      output += char;
      index += 1;
      continue;
    }

    if (char === '[' && !isEscapedStart(source, index)) {
      let match = matchAt(FOOTNOTE_AT, source, index);
      if (match) {
        footnoteRefs.push(match[1]);
        index += match[0].length;
        continue;
      }
      match = matchAt(ALERT_AT, source, index);
      if (match) {
        index += match[0].length;
        continue;
      }
      match = matchAt(LINK_AT, source, index);
      if (match) {
        output += match[1];
        index += match[0].length;
        continue;
      }
      match = matchAt(ATTACH_AT, source, index);
      if (match && resolveStandaloneTagName(match[1]) === 'attach') {
        index += match[0].length;
        continue;
      }
      match = matchAt(OBJECT_PLACEMENT_AT, source, index);
      if (match && resolveBracketTagName(match[1]) === 'object') {
        index += match[0].length;
        continue;
      }
      match = matchAt(RUBY_AT, source, index);
      if (match && resolveBracketTagName(match[1]) === 'ruby' && closesTag(match[4], 'ruby', resolveBracketTagName)) {
        output += scanDisplayText(match[3], footnoteRefs);
        index += match[0].length;
        continue;
      }
      match = matchAt(TAG_OPEN_AT, source, index);
      if (match) {
        const resolved = resolveBracketTagName(match[1]);
        if (resolved === 'math' && match[2] === undefined) {
          const end = findCloseTagEnd(source, index + match[0].length, 'math', 1000, resolveBracketTagName);
          if (end !== -1) {
            index = end;
            continue;
          }
        }
        if (resolved === 'draw' && match[2] === undefined) {
          const end = findCloseTagEnd(source, index + match[0].length, 'draw', 8000, resolveBracketTagName);
          if (end !== -1) {
            index = end;
            continue;
          }
        }
        if (resolved === 'animate' && match[2] !== undefined) {
          if (!animateIndex) animateIndex = buildAnimateCloseIndex(source);
          const end = animateIndex.get(index + match[0].length);
          if (end !== undefined) {
            index = end;
            continue;
          }
        }
        if (resolved === 'tip' && match[2] !== undefined) {
          const tip = findTip(source, index + match[0].length, resolveBracketTagName);
          if (tip) {
            output += scanDisplayText(tip.content, footnoteRefs);
            index = tip.end;
            continue;
          }
        }
        if (resolved) {
          index += match[0].length;
          continue;
        }
      }
      match = matchAt(TAG_CLOSE_AT, source, index);
      if (match && (!match[1] || resolveBracketTagName(match[1]))) {
        index += match[0].length;
        continue;
      }
      output += char;
      index += 1;
      continue;
    }

    if (char === '_') {
      const prev = index === 0 ? '' : source[index - 1];
      if (!/[A-Za-z0-9_]/.test(prev)) {
        const match = matchAt(EMOJI_AT, source, index);
        if (match) {
          index += match[0].length;
          continue;
        }
      }
      output += char;
      index += 1;
      continue;
    }

    output += char;
    index += 1;
  }
  return output;
}

function extractDisplayText(content) {
  if (content == null) return '';
  const { text, definitions } = takeFootnoteDefinitions(String(content));
  const footnoteRefs = [];
  let output = scanDisplayText(text, footnoteRefs);

  // 参照された脚注の本文だけが文末に表示される。
  const seen = new Set();
  for (const label of footnoteRefs) {
    if (seen.has(label) || !definitions.has(label)) continue;
    seen.add(label);
    const body = scanDisplayText(definitions.get(label), []);
    if (body) output += `\n${body}`;
  }

  return cleanupPlainText(output);
}

// 走査で残ったプレーンテキストの体裁を整える（見出し・引用・表の記号と、対の装飾記号）。
// 空白は行内に閉じる。\s は改行を含むため、行をまたいで後戻りして二次計算量になる。
function cleanupPlainText(text) {
  let output = text;
  output = output.replace(/^(?:-{3,}|\*{3,}|_{3,})[^\S\r\n]*$/gm, '');
  output = output.replace(/^(?:#{1,6})[^\S\r\n]+/gm, '');
  output = output.replace(/^>[^\S\r\n]*/gm, '');
  output = output.replace(/^\|?(?:[^\S\r\n]*:?-{2,}:?[^\S\r\n]*\|?)+[^\S\r\n]*$/gm, '');
  output = output.replace(/\*\*\*([^*\r\n]+)\*\*\*/g, '$1');
  output = output.replace(/\*\*([^*\r\n]+)\*\*/g, '$1');
  output = output.replace(/\*([^*\r\n]+)\*/g, '$1');
  output = output.replace(/~~([^~\r\n]+)~~/g, '$1');
  output = output.replace(/==([^=\r\n]+)==/g, '$1');
  output = output.replace(/\+\+([^+\r\n]+)\+\+/g, '$1');
  output = output.replace(/\^([^\^\r\n]+)\^/g, '$1');
  output = output.replace(/~([^~\r\n]+)~/g, '$1');
  output = output.replace(/(?<=\n|^)\|[^\S\r\n]*/gm, '').replace(/[^\S\r\n]*\|(?=\n|$)/gm, '');
  return output.trim();
}

function extractViewContent(content) {
  return extractDisplayText(content);
}

// 検索・抽出の定義の版。表示テキスト・主要語・ジャンルの付け方を変えたら上げる。
// ポストには生成時の版が記録され、版が古いポストだけが付け直しの対象になる。
const EXTRACTION_VERSION = 1;

module.exports = {
  extractViewContent,
  extractDisplayText,
  EXTRACTION_VERSION,
};
