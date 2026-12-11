'use strict';

// 上限を超える入力は、全件を走査し終える前に打ち切る。
// transform が null か undefined を返した要素は数えない。
// 上限を超えた場合と、走査件数自体が多すぎる場合は null を返す。
const MAX_SCAN = 50000;

function collectUnique(values, transform, max) {
  if (!Array.isArray(values) || values.length > MAX_SCAN) return null;
  const seen = new Set();
  const out = [];
  for (const value of values) {
    const item = transform(value);
    if (item == null || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
    if (out.length > max) return null;
  }
  return out;
}

module.exports = { collectUnique, MAX_SCAN };
