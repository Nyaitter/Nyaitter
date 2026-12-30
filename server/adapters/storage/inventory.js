'use strict';

const PAGE_SIZE = 1000;
const INVENTORY_LIMIT = 5000;
const newestFirst = (left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''));

function pageWindow({ limit = 500, offset = 0 } = {}) {
  const size = Math.min(PAGE_SIZE, Math.max(1, Math.floor(Number(limit) || 500)));
  const start = Math.max(0, Math.floor(Number(offset) || 0));
  return { offset: start, window: start + size };
}

// サイズは全件を数え、並べ替え用のメタデータは必要な範囲だけ保持する。
function collector(window, withIds = false, skip = null) {
  const files = [];
  const ids = withIds ? new Set() : null;
  let count = 0;
  const trim = () => {
    files.sort(newestFirst);
    if (files.length > window) files.length = window;
  };
  return {
    add(file) {
      count++;
      if (ids) ids.add(file.id);
      if (!window || skip?.(file.id)) return;
      files.push(file);
      if (files.length >= window + PAGE_SIZE) trim();
    },
    finish(usedBytes) {
      trim();
      return { usedBytes, files, count, ids };
    },
  };
}

async function readWindow(adapter, folder, window, withIds = false, needUsage = true, skip = null) {
  if (typeof adapter.readInventoryWindow === 'function') return adapter.readInventoryWindow(folder, window, withIds, skip, needUsage);
  // 個別取得だけを実装するアダプタのページ順を保つ。
  const readFiles = async () => {
    const files = [], ids = withIds ? new Set() : null;
    let offset = 0;
    while (withIds || files.length < window) {
      const limit = withIds || skip ? PAGE_SIZE : Math.min(PAGE_SIZE, window - files.length);
      const page = await adapter.listFiles(folder, { limit, offset });
      const rows = Array.isArray(page) ? page : [];
      for (const row of rows) {
        if (ids) ids.add(row.id);
        if (files.length < window && !skip?.(row.id)) files.push(row);
      }
      offset += rows.length;
      if (rows.length < limit) break;
    }
    return { files, ids };
  };
  const [usedBytes, result] = await Promise.all([needUsage ? adapter.getUsage(folder) : 0, readFiles()]);
  return { usedBytes, ...result };
}

module.exports = { PAGE_SIZE, INVENTORY_LIMIT, newestFirst, pageWindow, collector, readWindow };
