'use strict';

// アーカイブのバッチ処理で1件が決定的に失敗しても、全体が巻き戻って
// 後続のポストが永久に処理されなくならないことの回帰テスト。
// トランザクションのステージング（COMMIT で反映、ROLLBACK で破棄）を再現する fake を使う。

const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

function makeFakePool({ poisonId = null, missingTable = false } = {}) {
  const posts = [1, 2, 3, 4, 5].map((id) => ({
    id, content: `body-${id}`, tags: null, genres: null, attachments: null,
  }));
  const archived = new Set();
  const held = new Set();
  let blockSeq = 0;

  const candidateRows = (limit) => posts
    .filter((p) => !archived.has(p.id) && !held.has(p.id))
    .slice(0, limit);

  function makeClient() {
    let stagedArchive = [];
    let stagedHeld = [];
    return {
      release() {},
      async query(sql, params = []) {
        const s = String(sql);
        if (s === 'BEGIN') { stagedArchive = []; stagedHeld = []; return { rows: [] }; }
        if (s === 'COMMIT') {
          for (const id of stagedArchive) archived.add(id);
          for (const id of stagedHeld) held.add(id);
          return { rows: [] };
        }
        if (s === 'ROLLBACK') { stagedArchive = []; stagedHeld = []; return { rows: [] }; }
        if (missingTable) {
          const err = new Error('relation "post_body_archive" does not exist');
          err.code = '42P01';
          throw err;
        }
        if (s.includes('FROM posts p')) {
          if (s.includes('ANY')) {
            const ids = new Set(params[1].map(Number));
            return { rows: candidateRows(500).filter((p) => ids.has(p.id)) };
          }
          return { rows: candidateRows(Number(params[1]) || 500) };
        }
        if (s.includes('INSERT INTO post_body_archive_blocks')) {
          blockSeq += 1;
          return { rows: [{ block_id: blockSeq }] };
        }
        if (s.includes('INSERT INTO post_body_archive')) {
          const postId = Number(params[0]);
          if (postId === poisonId) {
            const err = new Error('numeric field overflow');
            err.code = '22003';
            throw err;
          }
          stagedArchive.push(postId);
          return { rows: [], rowCount: 1 };
        }
        if (s.includes('archive_hold_until')) {
          stagedHeld.push(Number(params[params.length - 1]));
          return { rows: [], rowCount: 1 };
        }
        throw new Error('unexpected SQL: ' + s.slice(0, 80));
      },
    };
  }

  const pool = {
    connect: async () => makeClient(),
    async query(sql, params = []) {
      const client = makeClient();
      const res = await client.query(sql, params);
      await client.query('COMMIT');
      return res;
    },
  };
  return { pool, archived, held };
}

function adapterWith(pool) {
  const adapter = new PostgresAdapter({});
  adapter.pool = pool;
  return adapter;
}

test('archiveColdPostBodies は失敗する1件があっても他のポストをアーカイブできる', async () => {
  const { pool, archived, held } = makeFakePool({ poisonId: 2 });
  const adapter = adapterWith(pool);
  const res = await adapter.archiveColdPostBodies({});
  assert.equal(res.archived, 4);
  assert.equal(res.failed, 1);
  assert.deepEqual([...archived].sort((a, b) => a - b), [1, 3, 4, 5]);
  // 失敗した行は保持期限で後回しになり、次の実行では対象に戻らない。
  assert.deepEqual([...held], [2]);
  const second = await adapter.archiveColdPostBodies({});
  assert.equal(second.archived, 0);
  assert.equal(second.candidates, 0);
});

test('archiveColdPostBodies は失敗が無ければ全件アーカイブする', async () => {
  const { pool, archived } = makeFakePool({});
  const adapter = adapterWith(pool);
  const res = await adapter.archiveColdPostBodies({});
  assert.equal(res.archived, 5);
  assert.equal(res.failed, 0);
  assert.equal(archived.size, 5);
});

test('archiveColdPostBodies はアーカイブ表が無い DB では無効化して 0 を返す', async () => {
  const { pool } = makeFakePool({ missingTable: true });
  const adapter = adapterWith(pool);
  const res = await adapter.archiveColdPostBodies({});
  assert.equal(res.archived, 0);
  const second = await adapter.archiveColdPostBodies({});
  assert.equal(second.archived, 0);
});
