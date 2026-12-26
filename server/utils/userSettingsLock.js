'use strict';

const { createKeyedLock } = require('./keyedLock');

// ユーザー設定の読み取りから書き戻しまでをユーザー単位で直列化する。
// PUT /me とインポスター共同運用者の操作は同じ行の設定を書き換えるため、
// 経路ごとに別のロックでは除去済みの共同運用者が復活する。両経路で共有する。
const runUserSettingsSerialized = createKeyedLock();

module.exports = { runUserSettingsSerialized };
