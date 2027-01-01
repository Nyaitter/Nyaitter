'use strict';
const { isUserId } = require('./userIds');

const { forEachWithConcurrency } = require('./boundedAsync');

const NUMERIC_HASHTAG_REGEX = /#(-?\d+)(?=$|[<>\/@#\s])/g;
const MENTION_HANDLE_PATTERN = /@([A-Za-z0-9._~!$()*,-]{1,32})/y;
const NUMERIC_HASHTAG_PATTERN = new RegExp(NUMERIC_HASHTAG_REGEX.source, 'y');
const URL_PATTERN = /https?:\/\/[^\s<>"']+/y;
const INLINE_CODE_PATTERN = /`[^`\r\n]{1,500}`/y;

function extractNumericHashtagUserIds(content) {
  if (content == null) return [];
  const ids = new Set();
  NUMERIC_HASHTAG_REGEX.lastIndex = 0;
  let match;
  while ((match = NUMERIC_HASHTAG_REGEX.exec(String(content))) !== null) {
    const id = Number(match[1]);
    if (isUserId(id)) ids.add(id);
  }
  return [...ids];
}

function isMentionedInText(content, userId) {
  if (content == null || userId == null) return false;
  const id = Number(userId);
  if (!isUserId(id)) return false;
  const text = String(content);
  if (new RegExp(`@${id}\\b`).test(text)) return true;
  return extractNumericHashtagUserIds(text).includes(id);
}

function extractMentionedUserIds(content) {
  const text = String(content ?? '');
  const ids = new Set(extractNumericHashtagUserIds(text));
  for (const [, digits] of text.matchAll(/@(-?\d+)\b/g)) {
    const id = Number(digits);
    // Unlike hashtags, @ mentions must use the canonical spelling of the ID.
    if (isUserId(id) && String(id) === digits) ids.add(id);
  }
  return ids;
}

// メンションの直前が区切りになるかどうか。メールアドレスや URL の一部は対象にしない。
function isMentionBoundaryBefore(source, index) {
  if (index <= 0) return true;
  return !/[A-Za-z0-9_/=@#&\\]/.test(source[index - 1]);
}

// コードブロック、インラインコード、URL の中身はそのままにし、
// それ以外の場所にあるメンションの位置を集める。
function scanMentionOccurrences(source) {
  const occurrences = [];
  if (!source.includes('@') && !source.includes('#')) return occurrences;
  const candidate = /[@#]+|[\\`]|https?:\/\//g;
  const lines = source.split('\n');
  let offset = 0;
  let inFence = false;
  for (const line of lines) {
    const lineStart = offset;
    offset += line.length + 1;
    if (/^```[^`\r\n]*$/.test(line)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    let index = 0;
    while (index < line.length) {
      candidate.lastIndex = index;
      const tokenStart = candidate.exec(line);
      if (!tokenStart) break;
      index = tokenStart.index;
      const char = line[index];
      if ((char === '@' || char === '#') && tokenStart[0].length > 1) {
        index = candidate.lastIndex;
        continue;
      }
      const globalIndex = lineStart + index;
      if (char === '\\' && ['@', '#', '`'].includes(line[index + 1])) {
        index += 2;
        continue;
      }
      if (char === '`') {
        INLINE_CODE_PATTERN.lastIndex = index;
        const code = INLINE_CODE_PATTERN.exec(line);
        if (code) {
          index += code[0].length;
          continue;
        }
        index += 1;
        continue;
      }
      if (line.startsWith('http://', index) || line.startsWith('https://', index)) {
        URL_PATTERN.lastIndex = index;
        const url = URL_PATTERN.exec(line);
        if (url) {
          index += url[0].length;
          continue;
        }
      }
      if (char === '@') {
        if (!isMentionBoundaryBefore(source, globalIndex)) {
          index += 1;
          continue;
        }
        MENTION_HANDLE_PATTERN.lastIndex = index;
        const match = MENTION_HANDLE_PATTERN.exec(line);
        if (!match) {
          index += 1;
          continue;
        }
        const token = match[1];
        if (/^-?\d+$/.test(token)) {
          index += match[0].length;
          continue;
        }
        let end = index + match[0].length;
        let number = null;
        if (line[end] === '#') {
          const digits = /^#(-?\d+)/.exec(line.slice(end));
          if (digits) {
            number = Number(digits[1]);
            end += digits[0].length;
          }
        }
        occurrences.push(number === null
          ? { kind: 'handle', handle: token, start: globalIndex, end: lineStart + end }
          : { kind: 'combined', handle: token, number, start: globalIndex, end: lineStart + end });
        index = end;
        continue;
      }
      if (char === '#') {
        if (!isMentionBoundaryBefore(source, globalIndex)) {
          index += 1;
          continue;
        }
        NUMERIC_HASHTAG_PATTERN.lastIndex = index;
        const match = NUMERIC_HASHTAG_PATTERN.exec(line);
        if (!match) {
          index += 1;
          continue;
        }
        occurrences.push({ kind: 'numeric', number: Number(match[1]), start: globalIndex, end: lineStart + index + match[0].length });
        index += match[0].length;
        continue;
      }
      index += 1;
    }
  }
  return occurrences;
}

async function resolveHandleIds(db, handles) {
  const map = new Map();
  const unique = [...new Set((handles || []).map((handle) => String(handle || '').trim().toLowerCase()).filter(Boolean))];
  if (unique.length === 0 || !db) return map;
  const fill = (users) => {
    for (const user of users || []) {
      if (!user || user.handle_id == null) continue;
      const id = Number(user.id);
      if (isUserId(id)) map.set(String(user.handle_id).toLowerCase(), id);
    }
  };
  if (typeof db.getUsersByHandleIds === 'function') {
    try {
      fill(await db.getUsersByHandleIds(unique));
      return map;
    } catch (_) {
      // 単件取得へ後退する。
    }
  }
  if (typeof db.getUserByHandleId === 'function') {
    await forEachWithConcurrency(unique, 8, async (handle) => {
      const user = await db.getUserByHandleId(handle).catch(() => null);
      if (user) fill([user]);
    });
  }
  return map;
}

async function resolveExistingIds(db, ids) {
  const found = new Set();
  const unique = [...new Set((ids || []).map(Number).filter((id) => isUserId(id)))];
  if (unique.length === 0 || !db) return found;
  if (typeof db.getUsersByIds === 'function') {
    try {
      const users = (await db.getUsersByIds(unique)) || [];
      for (const user of users) {
        const id = Number(user?.id);
        if (isUserId(id)) found.add(id);
      }
      return found;
    } catch (_) {
      // 単件取得へ後退する。
    }
  }
  if (typeof db.getUserById === 'function') {
    const missing = unique.filter((id) => !found.has(id));
    await forEachWithConcurrency(missing, 8, async (id) => {
      const user = await db.getUserById(id).catch(() => null);
      if (user && Number.isSafeInteger(Number(user.id))) found.add(Number(user.id));
    });
  }
  return found;
}

// ハンドルのみのメンションと番号のみのメンションを、番号付きのメンションへ書き直す。
// 解決できない宛先はそのまま残す。コードと URL の中身は触らない。
async function normalizeMentions(content, db) {
  const source = String(content ?? '');
  if (!source || !db) return source;
  const occurrences = scanMentionOccurrences(source);
  if (occurrences.length === 0) return source;
  const handles = occurrences
    .filter((occurrence) => occurrence.kind === 'handle' || occurrence.kind === 'combined')
    .map((occurrence) => occurrence.handle);
  const numbers = occurrences
    .filter((occurrence) => occurrence.kind === 'numeric' || occurrence.kind === 'combined')
    .map((occurrence) => occurrence.number);
  const [handleIds, existingIds] = await Promise.all([
    resolveHandleIds(db, handles),
    resolveExistingIds(db, numbers),
  ]);
  const parts = [];
  let end = source.length;
  for (let index = occurrences.length - 1; index >= 0; index -= 1) {
    const occurrence = occurrences[index];
    let replacement = null;
    if (occurrence.kind === 'handle') {
      const id = handleIds.get(occurrence.handle.toLowerCase());
      if (id !== undefined) replacement = `@${id}`;
    } else if (occurrence.kind === 'numeric') {
      if (existingIds.has(occurrence.number)) replacement = `@${occurrence.number}`;
    } else if (occurrence.kind === 'combined') {
      const id = handleIds.get(occurrence.handle.toLowerCase());
      if (id !== undefined) {
        // 番号が別の実在ユーザーを指す場合は曖昧なためそのまま残す。
        if (occurrence.number === id || !existingIds.has(occurrence.number)) replacement = `@${id}`;
      } else if (existingIds.has(occurrence.number)) {
        replacement = `@${occurrence.number}`;
      }
    }
    if (replacement !== null) {
      parts.push(source.slice(occurrence.end, end), replacement);
    end = occurrence.start;
    }
  }
  if (!parts.length) return source;
  parts.push(source.slice(0, end));
  return parts.reverse().join('');
}

module.exports = {
  NUMERIC_HASHTAG_REGEX,
  extractNumericHashtagUserIds,
  extractMentionedUserIds,
  isMentionedInText,
  normalizeMentions,
};
