'use strict';

function parseByteRange(value) {
  if (typeof value !== 'string') return null;
  const match = /^bytes=(\d{0,16})-(\d{0,16})$/.exec(value);
  if (!match || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : null;
  const end = match[2] ? Number(match[2]) : null;
  if ((start != null && !Number.isSafeInteger(start)) || (end != null && !Number.isSafeInteger(end))) return null;
  return { start, end };
}

function rangeNotSatisfiable(size = null) {
  return Object.assign(new Error('Range not satisfiable'), { statusCode: 416, size });
}

function resolveByteRange(range, size) {
  if (!range) return null;
  const start = range.start == null ? Math.max(0, size - range.end) : range.start;
  const end = range.start == null ? size - 1 : Math.min(range.end ?? size - 1, size - 1);
  if (size === 0 || start >= size || end < start) throw rangeNotSatisfiable(size);
  return { start, end, contentRange: `bytes ${start}-${end}/${size}` };
}

module.exports = { parseByteRange, resolveByteRange, rangeNotSatisfiable };
