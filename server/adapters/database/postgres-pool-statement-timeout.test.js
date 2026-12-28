'use strict';

// PostgresAdapter のプールに既定の statement_timeout（15000ms）が設定され、
// 設定・環境変数で上書きできることの回帰テスト。
// 実 DB には接続せず、プール生成直後（_poolOptions）に設定値を確かめる。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const PostgresAdapter = require('./postgres/PostgresAdapter');

const unreachableUrl = 'postgres://nyaitter:nyaitter@127.0.0.1:1/nyaitter_test';

async function poolOptionsFor(config, envValue) {
  const previous = process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
  if (envValue === undefined) delete process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
  else process.env.POSTGRES_STATEMENT_TIMEOUT_MS = envValue;
  const adapter = new PostgresAdapter({
    connectionString: unreachableUrl,
    poolMax: 1,
    poolMin: 1,
    connectionTimeoutMs: 300,
    poolIdleTimeoutMillis: 1000,
    ...config,
  });
  try {
    await assert.rejects(() => adapter.connect());
    return adapter._poolOptions;
  } finally {
    if (previous === undefined) delete process.env.POSTGRES_STATEMENT_TIMEOUT_MS;
    else process.env.POSTGRES_STATEMENT_TIMEOUT_MS = previous;
    await adapter.pool?.end?.().catch(() => {});
  }
}

test('Postgres プールに既定の statement_timeout=15000ms が設定される', async () => {
  const options = await poolOptionsFor({}, undefined);
  assert.equal(options.statement_timeout, 15000);
});

test('statement_timeout は設定と環境変数で上書きでき、範囲内に収まる', async () => {
  const fromConfig = await poolOptionsFor({ statementTimeoutMs: 8000 }, undefined);
  assert.equal(fromConfig.statement_timeout, 8000);
  const fromEnv = await poolOptionsFor({}, '20000');
  assert.equal(fromEnv.statement_timeout, 20000);
  // 極端な値は 1s〜120s に丸める。
  const tooSmall = await poolOptionsFor({ statementTimeoutMs: 10 }, undefined);
  assert.equal(tooSmall.statement_timeout, 1000);
  const tooLarge = await poolOptionsFor({ statementTimeoutMs: 999999 }, undefined);
  assert.equal(tooLarge.statement_timeout, 120000);
});
