'use strict';

// Buffer を持つ項目を総バイト数で抑える LRU キャッシュ。
// 同じキーへの再設定では古い分を差し引いてから数える。
class ByteBoundedCache {
  constructor({ maxBytes, maxEntries = Infinity }) {
    this.maxBytes = Math.max(1, Number(maxBytes) || 1);
    this.maxEntries = Math.max(1, Math.floor(Number(maxEntries)) || 1);
    this.entries = new Map();
    this.bytes = 0;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return null;
    this.entries.delete(key);
    this.entries.set(key, entry);
    return entry;
  }

  set(key, entry) {
    const existing = this.entries.get(key);
    if (existing) {
      this.bytes -= existing.buffer.length;
      this.entries.delete(key);
    }
    this.entries.set(key, entry);
    this.bytes += entry.buffer.length;
    while (this.entries.size > 1 && (this.bytes > this.maxBytes || this.entries.size > this.maxEntries)) {
      const oldestKey = this.entries.keys().next().value;
      const oldest = this.entries.get(oldestKey);
      this.entries.delete(oldestKey);
      if (oldest) this.bytes -= oldest.buffer.length;
    }
  }

  get size() {
    return this.entries.size;
  }
}

module.exports = ByteBoundedCache;
