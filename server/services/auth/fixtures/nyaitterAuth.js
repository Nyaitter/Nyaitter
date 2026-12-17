'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { mock } = require('node:test');
const NyaitterAuthManager = require('../NyaitterAuthManager');

// ルーター経由の保存も含め、テストのプロセスごとに保留ストアを分ける。
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'nyaitter-auth-'));
const storeFile = path.join(directory, 'pending.json');
mock.method(NyaitterAuthManager, '_pendingStoreFile', () => storeFile);
// サーバーの終了処理とすべての after フックが済んでから削除する。
process.once('exit', () => fs.rmSync(directory, { recursive: true, force: true }));

function clearMemory() {
  NyaitterAuthManager.pendingRequests.clear();
  NyaitterAuthManager.pendingCodes.clear();
  NyaitterAuthManager._pendingStoreKey = null;
}

function resetStore() {
  clearMemory();
  fs.rmSync(storeFile, { force: true });
}

module.exports = { NyaitterAuthManager, directory, storeFile, clearMemory, resetStore };
