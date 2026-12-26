'use strict';

/**
 * タグ同士の共起から、検索語と関連の高い単語を求める。
 * 関連性はポストのタグ集合だけから決定的に計算し、外部モデルは使わない。
 * このファイルは D1 ワーカーからも読み込まれるため、依存を持たない形に保つ。
 */

const RELATIONS_TTL_MS = 60 * 1000;
const RELATIONS_CORPUS_LIMIT = 2000;
const MIN_COOCURRENCE = 2;
const MAX_RELATED_WORDS = 5;

function normalizeWordKey(value) {
  const normalized = String(value || '')
    .normalize('NFKC')
    .trim()
    .replace(/^[#＃]+/, '')
    .toLocaleLowerCase('ja-JP');
  return normalized || null;
}

function buildTagRelations(tagArrays, { minCooccurrence = MIN_COOCURRENCE } = {}) {
  const frequency = new Map();
  const cooccurrence = new Map();
  for (const tags of tagArrays || []) {
    const unique = [...new Set((Array.isArray(tags) ? tags : []).map(normalizeWordKey).filter(Boolean))];
    for (const tag of unique) frequency.set(tag, (frequency.get(tag) || 0) + 1);
    for (const a of unique) {
      for (const b of unique) {
        if (a === b) continue;
        let inner = cooccurrence.get(a);
        if (!inner) {
          inner = new Map();
          cooccurrence.set(a, inner);
        }
        inner.set(b, (inner.get(b) || 0) + 1);
      }
    }
  }
  return { frequency, cooccurrence, minCooccurrence };
}

function findRelatedWords(relations, query, { max = MAX_RELATED_WORDS } = {}) {
  if (!relations || !relations.frequency) return [];
  const q = normalizeWordKey(query);
  if (!q || q.length < 2) return [];
  const { frequency, cooccurrence } = relations;
  const minCooccurrence = relations.minCooccurrence || MIN_COOCURRENCE;

  let seeds = frequency.has(q) ? [q] : [];
  if (seeds.length === 0) {
    // 検索語そのものがタグでない場合は、それを含むタグを起点にする。
    seeds = [...frequency.keys()]
      .filter((tag) => tag.length > q.length && tag.includes(q))
      .sort((a, b) => (frequency.get(b) - frequency.get(a)) || a.localeCompare(b, 'ja'))
      .slice(0, 3);
  }
  if (seeds.length === 0) return [];

  const totals = new Map();
  for (const seed of seeds) {
    const inner = cooccurrence.get(seed);
    if (!inner) continue;
    for (const [candidate, count] of inner) {
      if (candidate === q || seeds.includes(candidate)) continue;
      if (/^\d+$/.test(candidate)) continue;
      totals.set(candidate, (totals.get(candidate) || 0) + count);
    }
  }
  return [...totals.entries()]
    .filter(([, count]) => count >= minCooccurrence)
    .map(([word, count]) => ({
      word,
      count,
      // ありふれたタグは共起数だけでは上位に来すぎるため、頻度で割り引く。
      score: count / Math.sqrt(frequency.get(word) || 1),
    }))
    .sort((a, b) => (b.score - a.score) || (b.count - a.count) || a.word.localeCompare(b.word, 'ja'))
    .slice(0, max)
    .map((entry) => entry.word);
}

// コーパスの読み込みを TTL で再利用する。loadTagArrays はタグ配列の配列を返す。
// 期限切れの場合は古い結果を返しながら背景で更新し、検索を待たせない。
class TagRelationsCache {
  constructor() {
    this.cached = null;
    this.pending = null;
  }

  async get(loadTagArrays) {
    const now = Date.now();
    if (this.cached && now - this.cached.at < RELATIONS_TTL_MS) return this.cached.relations;
    if (!this.pending) {
      this.pending = (async () => {
        try {
          const tagArrays = await loadTagArrays();
          const relations = buildTagRelations(tagArrays || []);
          this.cached = { at: Date.now(), relations };
          return relations;
        } catch {
          return this.cached ? this.cached.relations : buildTagRelations([]);
        } finally {
          this.pending = null;
        }
      })();
    }
    if (this.cached) return this.cached.relations;
    return this.pending;
  }
}

module.exports = {
  buildTagRelations,
  findRelatedWords,
  normalizeWordKey,
  TagRelationsCache,
  RELATIONS_CORPUS_LIMIT,
  MAX_RELATED_WORDS,
};
