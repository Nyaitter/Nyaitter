#!/usr/bin/env node
'use strict';

const fs = require('fs').promises;
const { createReadStream } = require('fs');
const crypto = require('crypto');
const path = require('path');
const { ListObjectsV2Command } = require('@aws-sdk/client-s3');

require('dotenv').config({ path: path.join(__dirname, '.env') });
const config = require('./config');
const R2StorageAdapter = require('./adapters/storage/r2/R2StorageAdapter');
const { CONTENT_TYPE_EXTENSIONS, normalizeStorageKey } = require('./adapters/storage/safeStoragePath');

const EXTENSION_CONTENT_TYPES = new Map();
for (const [contentType, extension] of CONTENT_TYPE_EXTENSIONS) {
  if (!EXTENSION_CONTENT_TYPES.has(extension)) EXTENSION_CONTENT_TYPES.set(extension, contentType);
}
EXTENSION_CONTENT_TYPES.set('.jpeg', 'image/jpeg');

const PROJECT_ROOT = path.resolve(__dirname, '..');
const UPLOAD_CONCURRENCY = 8;

async function walkFiles(directory, baseDirectory, visit) {
  let entries;
  try {
    entries = await fs.readdir(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  for (const entry of entries) {
    const filePath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      await walkFiles(filePath, baseDirectory, visit);
    } else if (entry.isFile()) {
      const key = path.relative(baseDirectory, filePath).split(path.sep).join('/');
      await visit(filePath, key);
    }
  }
}

async function listR2Objects(adapter) {
  const objects = new Map();
  let continuationToken;
  do {
    const page = await adapter.client.send(new ListObjectsV2Command({
      Bucket: adapter.bucket,
      ContinuationToken: continuationToken,
      MaxKeys: 1000,
    }));
    for (const object of page.Contents || []) {
      if (object.Key) {
        objects.set(object.Key, {
          size: Math.max(0, Number(object.Size) || 0),
          etag: String(object.ETag || '').replaceAll('"', ''),
        });
      }
    }
    continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
  } while (continuationToken);
  return objects;
}

function md5OfFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('md5');
    const stream = createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

// 差分判定。サイズが同じでも内容が変わっていることがあるため、
// リモートの ETag が単一パートの MD5 なら内容ハッシュでも比べる。
async function findPending(localFiles, remoteObjects) {
  const pending = [];
  for (const item of localFiles) {
    const remote = remoteObjects.get(item.key);
    if (!remote || remote.size !== item.size) {
      pending.push(item);
      continue;
    }
    if (/^[0-9a-f]{32}$/.test(remote.etag)) {
      const localMd5 = await md5OfFile(item.filePath);
      if (localMd5 !== remote.etag) pending.push(item);
    }
  }
  return pending;
}

async function main() {
  const configuredUploadDir = config.storage?.local?.uploadDir || './uploads';
  const uploadsDir = path.isAbsolute(configuredUploadDir)
    ? configuredUploadDir
    : path.resolve(PROJECT_ROOT, configuredUploadDir);

  const adapter = new R2StorageAdapter(config.storage);
  const remoteObjects = await listR2Objects(adapter);

  const localFiles = [];
  const invalidKeys = [];
  await walkFiles(uploadsDir, uploadsDir, async (filePath, key) => {
    try {
      normalizeStorageKey(key);
    } catch {
      // 保存キーの形式に合わないファイルは同期対象外。毎回失敗として数えない。
      invalidKeys.push(key);
      return;
    }
    const stat = await fs.stat(filePath);
    localFiles.push({ filePath, key, size: stat.size });
  });
  if (invalidKeys.length) {
    console.warn(`[sync-uploads-to-r2] skipped ${invalidKeys.length} file(s) with invalid storage keys: ${invalidKeys.slice(0, 5).join(', ')}${invalidKeys.length > 5 ? ', ...' : ''}`);
  }

  const pending = await findPending(localFiles, remoteObjects);
  let uploaded = 0;
  let failed = 0;
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < pending.length) {
      const item = pending[nextIndex];
      nextIndex += 1;
      try {
        const buffer = await fs.readFile(item.filePath);
        await adapter.uploadToId({
          file: buffer,
          id: item.key,
          key: item.key,
          contentType: EXTENSION_CONTENT_TYPES.get(path.extname(item.key).toLowerCase()),
        });
        uploaded += 1;
      } catch (error) {
        failed += 1;
        console.error(`[sync-uploads-to-r2] Failed to upload ${item.key}: ${error.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(UPLOAD_CONCURRENCY, pending.length || 1) }, worker));

  console.log(`[sync-uploads-to-r2] local=${localFiles.length} remote=${remoteObjects.size} uploaded=${uploaded} skipped=${localFiles.length - pending.length} failed=${failed}`);
  if (failed > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(`[sync-uploads-to-r2] ${error.message}`);
  process.exitCode = 1;
});
