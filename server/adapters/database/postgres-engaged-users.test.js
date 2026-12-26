'use strict';

// ノート配布の関与ユーザー走査の回帰テスト。
// listEngagedUsersByPostPage は絞り込みを UNION の各枝へ押し込み、
// 500件ページングのたびに UNION 全体を再走査しないこと。
// 絞り込みは UNION の分配則で等価なため、返すページは変わらない。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

function recordingAdapter() {
  const adapter = new PostgresAdapter({});
  const calls = [];
  adapter.pool = {
    async query(sql, params) {
      calls.push({ sql: String(sql), params });
      return { rows: [], rowCount: 0 };
    },
  };
  return { adapter, calls };
}

test('関与ユーザーのページ取得は絞り込みを UNION の各枝へ押し込む', async () => {
  const { adapter, calls } = recordingAdapter();
  await adapter.listEngagedUsersByPostPage(42, { afterUserId: 100, limit: 500 });
  assert.equal(calls.length, 1);
  const { sql, params } = calls[0];
  assert.deepEqual(params, [42, 100, 500]);
  // 各枝に絞り込みがあること。
  assert.equal((sql.match(/user_id>\$2/g) || []).length, 4);
  // UNION の後で全体を絞り込む形が残っていないこと。
  assert.ok(!/\)\s*engaged\s+WHERE/i.test(sql));
  assert.ok(/ORDER BY user_id LIMIT \$3/.test(sql));
});

test('枝への押し込みはページの内容を変えない', () => {
  // 旧SQL: UNION してから絞り込み・並び替え・制限。
  // 新SQL: 各枝で絞り込んでから UNION・並び替え・制限。
  const oldQuery = (branches, afterUserId, limit) => {
    const merged = [...new Set(branches.flat())].filter((id) => id > afterUserId);
    merged.sort((a, b) => a - b);
    return merged.slice(0, limit);
  };
  const newQuery = (branches, afterUserId, limit) => {
    const merged = [...new Set(branches.flatMap((ids) => ids.filter((id) => id > afterUserId)))];
    merged.sort((a, b) => a - b);
    return merged.slice(0, limit);
  };
  let seed = 12345;
  const random = () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  for (let trial = 0; trial < 200; trial += 1) {
    const branches = Array.from({ length: 4 }, () => {
      const size = Math.floor(random() * 30);
      return Array.from({ length: size }, () => Math.floor(random() * 200));
    });
    const afterUserId = Math.floor(random() * 200);
    const limit = 1 + Math.floor(random() * 10);
    assert.deepEqual(newQuery(branches, afterUserId, limit), oldQuery(branches, afterUserId, limit));
    // 全ページを歩いても一致すること。
    let after = 0;
    const oldAll = [];
    const newAll = [];
    for (;;) {
      const oldPage = oldQuery(branches, after, 7);
      const newPage = newQuery(branches, after, 7);
      assert.deepEqual(newPage, oldPage);
      if (oldPage.length === 0) break;
      oldAll.push(...oldPage);
      newAll.push(...newPage);
      after = oldPage[oldPage.length - 1];
      if (oldPage.length < 7) break;
    }
    assert.deepEqual(newAll, oldAll);
  }
});
