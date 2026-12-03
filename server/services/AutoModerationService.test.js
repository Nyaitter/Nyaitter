'use strict';

// 画像の読み取りは保存先キーで行う。短い id は保存先キーではない。
const assert = require('node:assert/strict');
const { test } = require('node:test');
const { AutoModerationService } = require('./AutoModerationService');

function makeService(readCalls) {
  const storage = {
    read: async (key) => {
      readCalls.push(key);
      return { buffer: Buffer.from([1, 2, 3]), contentType: 'image/png' };
    },
  };
  return new AutoModerationService({
    dbAdapter: {},
    storageAdapter: storage,
    moderationConfig: { maxImages: 5 },
    aiService: {},
  });
}

test('新しい添付は key で画像を読む', async () => {
  const readCalls = [];
  const service = makeService(readCalls);
  const parts = await service._getGeminiImageParts([
    { id: 'fkxECsSAZAQ', key: 'attachments/5530/abc.webp', type: 'image' },
  ]);
  assert.deepEqual(readCalls, ['attachments/5530/abc.webp']);
  assert.equal(parts.length, 1);
  assert.equal(parts[0].inlineData.mimeType, 'image/png');
});

test('key のない添付は id を保存先キーとして読む', async () => {
  const readCalls = [];
  const service = makeService(readCalls);
  const parts = await service._getGeminiImageParts([
    { id: 'attachments/5530/abc.webp', type: 'image' },
  ]);
  assert.deepEqual(readCalls, ['attachments/5530/abc.webp']);
  assert.equal(parts.length, 1);
});
