'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { startTrustFactorArchiveSweeper } = require('./TrustFactorArchiveSweeper');

test('TrustRank v2 アーカイブスイープは空バッチになるまで続けて合計をログに残す', async () => {
  const calls = [];
  const replies = [{ archived: 2, extended: 1 }, { archived: 1, extended: 0 }, { archived: 0, extended: 0 }];
  const db = { archiveTrustV2Expired: async options => { calls.push(options); return replies.shift(); } };
  const logs = [];
  const sweeper = startTrustFactorArchiveSweeper(db, { autoStart: false, logger: { log: m => logs.push(m), error: () => {} } });
  await sweeper.run();
  assert.equal(calls.length, 3);
  assert.equal(calls[0].limit, 1000);
  assert.match(logs[0], /archived 3 factor\(s\), extended 1/);
  sweeper.stop();
});

test('TrustRank v2 アーカイブスイープは未対応アダプタでは走らず、失敗しても投げない', async () => {
  const unsupported = startTrustFactorArchiveSweeper({}, { autoStart: false, logger: { log: () => {}, error: () => {} } });
  await unsupported.run();
  unsupported.stop();

  const errors = [];
  const failing = { archiveTrustV2Expired: async () => { throw new Error('boom'); } };
  const sweeper = startTrustFactorArchiveSweeper(failing, { autoStart: false, logger: { log: () => {}, error: (...a) => errors.push(a.join(' ')) } });
  await sweeper.run();
  assert.match(errors[0], /boom/);
  sweeper.stop();
});
