'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { readRulesFile } = require('./rules');

test('規約は更新されるまで読み直さず、更新後は新しい内容を返す', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nyaitter-rules-'));
  const file = path.join(dir, 'rule.nd');
  try {
    fs.writeFileSync(file, '最初の規約');
    const first = readRulesFile(file);
    assert.equal(first.content, '最初の規約');
    // 同じ更新時刻・大きさのままでは控えた内容を返す。
    assert.equal(readRulesFile(file), first);
    fs.writeFileSync(file, '書き換えた規約です');
    const later = new Date(Date.now() + 2000);
    fs.utimesSync(file, later, later);
    const second = readRulesFile(file);
    assert.equal(second.content, '書き換えた規約です');
    assert.notEqual(second.updatedAt, first.updatedAt);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
