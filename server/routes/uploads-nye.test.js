'use strict';

const assert = require('node:assert/strict');
const { test } = require('node:test');
const uploadsRouter = require('./uploads');
const { createStorageFileName } = require('../adapters/storage/safeStoragePath');

test('暗号化添付コンテナは .nye の保存キーになる', () => {
  const key = createStorageFileName(
    '0123456789abcdef0123456789abcdef',
    'fedcba9876543210fedcba9876543210.nye',
    'application/octet-stream',
  );
  assert.ok(key.endsWith('.nye'));
});

test('.nye はコンテナの膨らみ分だけ上限が広がり、通常ファイルは従来どおり', () => {
  const max = uploadsRouter.maxFileUploadSizeBytes;
  assert.equal(uploadsRouter.uploadSizeLimitBytes('attachments/1/a.txt'), max);
  assert.ok(uploadsRouter.uploadSizeLimitBytes('attachments/1/a.nye') > max);
  assert.ok(uploadsRouter.uploadSizeLimitBytes('attachments/1/a.nye') <= max + 64 * 1024);
});
