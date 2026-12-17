'use strict';

async function runWorkers(items, limit, visit, results) {
  let next = 0;
  // 失敗した処理は呼び出し元へ伝え、すでに動いている他のワーカーは止めない。
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      const result = await visit(items[index], index);
      if (results) results[index] = result;
    }
  }));
}

function forEachWithConcurrency(items, limit, visit) {
  return runWorkers(items, limit, visit);
}

async function mapWithConcurrency(items, limit, visit) {
  const results = new Array(items.length);
  await runWorkers(items, limit, visit, results);
  return results;
}

module.exports = { forEachWithConcurrency, mapWithConcurrency };
