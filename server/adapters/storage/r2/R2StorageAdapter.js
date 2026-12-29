process.env.AWS_SDK_JS_SUPPRESS_MAINTENANCE_MODE_MESSAGE = '1';

const {
  S3Client,
  PutObjectCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
} = require('@aws-sdk/client-s3');
const { getSignedUrl } = require('@aws-sdk/s3-request-presigner');
const StorageAdapter = require('../StorageAdapter');
const { forEachWithConcurrency } = require('../../../utils/boundedAsync');
const crypto = require('crypto');
const {
  createStorageFileName,
  getOriginalFileNameFromStorageKey,
  normalizeFolder,
  normalizeStorageKey,
  normalizeContentType,
  CONTENT_TYPE_EXTENSIONS,
} = require('../safeStoragePath');
const { rangeNotSatisfiable } = require('../../../utils/fileRange');

function getSafeServingContentType(value) {
  const type = normalizeContentType(value);
  return CONTENT_TYPE_EXTENSIONS.has(type) ? type : 'application/octet-stream';
}

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

// 条件付きGETの検証子。オブジェクト応答に含まれるときだけ返す。
function validatorFields(result) {
  const fields = {};
  if (typeof result?.ETag === 'string' && result.ETag) fields.etag = result.ETag;
  const lastModified = result?.LastModified ? new Date(result.LastModified).getTime() : NaN;
  if (Number.isFinite(lastModified)) fields.lastModifiedMs = lastModified;
  return fields;
}

class R2StorageAdapter extends StorageAdapter {
  constructor(options = {}) {
    super();

    const r2Config = options.r2 || options || {};

    this.bucket = r2Config.bucket || options.bucket || process.env.R2_BUCKET;
    this.publicDomain = r2Config.publicDomain || options.publicDomain || options.publicUrl || process.env.R2_PUBLIC_DOMAIN;
    this.publicBaseUrl = this.publicDomain
      ? String(this.publicDomain).trim().replace(/\/+$/, '')
      : null;

    if (!this.bucket) {
      throw new Error('R2 bucket name is required');
    }

    const accountId = r2Config.accountId || process.env.R2_ACCOUNT_ID;
    this.cacheControl = typeof r2Config.cacheControl === 'string' && r2Config.cacheControl.trim()
      ? r2Config.cacheControl.trim()
      : 'public, max-age=31536000, immutable';
    this.signedUrlCacheSeconds = Math.max(0, Number(r2Config.signedUrlCacheSeconds) || 0);
    this.signedUrlCacheMaxEntries = Math.min(10000, Math.max(1, Math.floor(Number(r2Config.signedUrlCacheMaxEntries) || 2000)));
    this.retryAttempts = Math.max(0, Number(r2Config.retryAttempts) || 0);
    this.retryBaseDelayMs = Math.max(0, Number(r2Config.retryBaseDelayMs) || 0);
    // R2のS3 APIはDeleteObjectsを実装していないため、単体削除の並行数を抑える。
    this.deleteConcurrency = Math.min(32, Math.max(1, Math.floor(Number(r2Config.deleteConcurrency) || 8)));
    this.signedUrlCache = new Map();
    this.inventoryCacheTtlMs = Math.max(0, Number(r2Config.inventoryCacheTtlMs ?? 30000));
    this.inventoryCacheMaxEntries = Math.min(2000, Math.max(1, Math.floor(Number(r2Config.inventoryCacheMaxEntries) || 500)));
    this.usageCache = new Map();
    this.listFilesCache = new Map();
    // テスト時のみ差し替え可能。通常はAWS SDKの署名関数を使用する。
    this.signUrl = options.getSignedUrl || getSignedUrl;

    this.client = new S3Client({
      region: 'auto',
      endpoint: accountId
        ? `https://${accountId}.r2.cloudflarestorage.com`
        : undefined,
      credentials: {
        accessKeyId: r2Config.accessKeyId || process.env.R2_ACCESS_KEY_ID,
        secretAccessKey: r2Config.secretAccessKey || process.env.R2_SECRET_ACCESS_KEY,
      },
    });
  }

  _getPublicUrlForKey(key) {
    return this.publicBaseUrl && !key.startsWith('attachments/') ? `${this.publicBaseUrl}/${key}` : null;
  }

  _cacheControlForKey(key) {
    return key.startsWith('attachments/') ? 'private, no-store' : (this.cacheControl || undefined);
  }

  _isRetryable(error) {
    const statusCode = Number(
      error?.$metadata?.httpStatusCode
      || error?.statusCode
      || error?.status,
    );
    return !Number.isInteger(statusCode)
      || statusCode === 408
      || statusCode === 425
      || statusCode === 429
      || statusCode >= 500;
  }

  async _send(command, { retry = true } = {}) {
    let attempt = 0;
    while (true) {
      try {
        return await this.client.send(command);
      } catch (error) {
        if (!retry || attempt >= this.retryAttempts || !this._isRetryable(error)) throw error;
        const delay = this.retryBaseDelayMs * (2 ** attempt);
        attempt += 1;
        if (delay > 0) await sleep(delay);
      }
    }
  }

  _readCachedSignedUrl(cacheKey) {
    const cached = this.signedUrlCache.get(cacheKey);
    if (!cached) return null;
    if (cached.expiresAt <= Date.now()) {
      this.signedUrlCache.delete(cacheKey);
      return null;
    }
    this.signedUrlCache.delete(cacheKey);
    this.signedUrlCache.set(cacheKey, cached);
    return cached.url;
  }

  async _getSignedUrlCached(cacheKey, command, expiresIn) {
    const cached = this._readCachedSignedUrl(cacheKey);
    if (cached) return cached;

    const url = await this.signUrl(this.client, command, { expiresIn });
    const cacheSeconds = Math.min(
      this.signedUrlCacheSeconds,
      Math.max(0, Number(expiresIn) - 30),
    );
    if (cacheSeconds > 0) {
      const now = Date.now();
      for (const [key, entry] of this.signedUrlCache) {
        if (!entry || entry.expiresAt <= now) this.signedUrlCache.delete(key);
      }
      while (this.signedUrlCache.size >= this.signedUrlCacheMaxEntries) {
        const oldestKey = this.signedUrlCache.keys().next().value;
        if (oldestKey === undefined) break;
        this.signedUrlCache.delete(oldestKey);
      }
      this.signedUrlCache.set(cacheKey, {
        url,
        expiresAt: Date.now() + cacheSeconds * 1000,
      });
    }
    return url;
  }

  _clearSignedUrlCacheForKey(key) {
    for (const cacheKey of this.signedUrlCache.keys()) {
      if (cacheKey.includes(`:${key}:`) || cacheKey.endsWith(`:${key}`)) {
        this.signedUrlCache.delete(cacheKey);
      }
    }
  }

  async upload(params) {
    const { file, fileName, originalFileName, contentType, folder = 'attachments' } = params;
    const id = crypto.randomBytes(16).toString('hex');
    const target = this.createUploadTarget({ fileName, originalFileName, contentType, folder, id });
    return this.uploadToId({ ...params, id: target.id, key: target.key });
  }

  createUploadTarget({ fileName, originalFileName, contentType, folder = 'attachments', id = crypto.randomBytes(16).toString('hex') }) {
    const normalizedFolder = normalizeFolder(folder);
    const key = normalizeStorageKey(`${normalizedFolder}/${createStorageFileName(id, originalFileName || fileName, contentType)}`);
    return { id: key, key, url: this._getPublicUrlForKey(key) };
  }

  async uploadToId({ file, id, key, contentType }) {
    const targetKey = normalizeStorageKey(key || id);

    // AWS SDK v3 accepts Buffer and Node.js Readable bodies directly. Do not
    // concatenate async iterable chunks here: R2 can receive the stream while
    // it is read, which avoids a second full-size buffer in memory.
    await this._send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: targetKey,
        Body: file,
        ContentType: getSafeServingContentType(contentType),
        CacheControl: this._cacheControlForKey(targetKey),
      }),
      // 読み込みストリームは失敗後に先頭から再利用できないため、再試行は
      { retry: Buffer.isBuffer(file) || file instanceof Uint8Array },
    );

    this._invalidateInventoryCacheForKey(targetKey);
    const url = this._getPublicUrlForKey(targetKey);
    return { id: targetKey, url, key: targetKey };
  }

  async delete(fileId) {
    const key = normalizeStorageKey(fileId);
    await this._send(
      new DeleteObjectCommand({
        Bucket: this.bucket,
        Key: key,
      }),
    );
    this._clearSignedUrlCacheForKey(key);
    this._invalidateInventoryCacheForKey(key);
  }

  async getPublicUrl(fileId) {
    const key = normalizeStorageKey(fileId);
    if (key.startsWith('attachments/')) return null;
    const publicUrl = this._getPublicUrlForKey(key);
    if (publicUrl) return publicUrl;

    const expiresIn = 3600;
    const command = new GetObjectCommand({ Bucket: this.bucket, Key: key });
    return this._getSignedUrlCached(`download:${key}:${expiresIn}`, command, expiresIn);
  }

  async read(fileId) {
    const key = normalizeStorageKey(fileId);
    const result = await this._send(new GetObjectCommand({
      Bucket: this.bucket,
      Key: key,
    }));
    const body = result?.Body;
    if (!body) throw new Error('R2 object body is unavailable');

    let buffer;
    if (Buffer.isBuffer(body) || body instanceof Uint8Array) {
      buffer = Buffer.from(body);
    } else if (typeof body.transformToByteArray === 'function') {
      buffer = Buffer.from(await body.transformToByteArray());
    } else {
      const chunks = [];
      for await (const chunk of body) chunks.push(Buffer.from(chunk));
      buffer = Buffer.concat(chunks);
    }
    return {
      buffer,
      contentType: result.ContentType || null,
    };
  }

  async openRead(fileId, { head = false, range = null } = {}) {
    const params = { Bucket: this.bucket, Key: normalizeStorageKey(fileId) };
    if (head) {
      const result = await this._send(new HeadObjectCommand(params));
      return { stream: null, contentType: result.ContentType, length: result.ContentLength, ...validatorFields(result) };
    }
    const rangeHeader = range ? `bytes=${range.start ?? ''}-${range.end ?? ''}` : undefined;
    let result;
    try {
      result = await this._send(new GetObjectCommand({ ...params, Range: rangeHeader }));
    } catch (error) {
      if (Number(error?.$metadata?.httpStatusCode) !== 416 && error?.name !== 'InvalidRange') throw error;
      const meta = await this._send(new HeadObjectCommand(params));
      throw rangeNotSatisfiable(meta.ContentLength);
    }
    return {
      stream: result.Body, contentType: result.ContentType, length: result.ContentLength,
      contentRange: result.ContentRange,
      ...validatorFields(result),
    };
  }

  async copy(sourceFileId, destinationFileId) {
    const sourceKey = normalizeStorageKey(sourceFileId);
    const destinationKey = normalizeStorageKey(destinationFileId);
    const source = await this.read(sourceKey);
    await this._send(new PutObjectCommand({
      Bucket: this.bucket,
      Key: destinationKey,
      Body: source.buffer,
      ContentType: getSafeServingContentType(source.contentType),
      CacheControl: destinationKey.startsWith('moderation-reports/')
        ? 'private, no-store'
        : this._cacheControlForKey(destinationKey),
    }));
    this._invalidateInventoryCacheForKey(destinationKey);
    return {
      id: destinationKey,
      key: destinationKey,
      url: this._getPublicUrlForKey(destinationKey),
    };
  }

  async deleteMany(fileIds) {
    const keys = [...new Set((fileIds || []).map((fileId) => normalizeStorageKey(fileId)))];
    if (keys.length === 0) return;

    // Cloudflare R2ではDeleteObjectsが未実装のため、単体DeleteObjectを使う。
    // ただし直列化せず、負荷を限定したワーカープールで往復待ち時間を短縮する。
    await forEachWithConcurrency(keys, this.deleteConcurrency, (key) => this.delete(key));
  }

  _getFolderPrefix(folder) {
    return `${normalizeFolder(folder)}/`;
  }

  _invalidateInventoryCacheForKey(key) {
    const containsKey = prefix => !key || key.startsWith(prefix);
    for (const scan of this.pendingInventoryScans || []) {
      if (containsKey(scan.prefix)) this.pendingInventoryScans.delete(scan);
    }
    for (const prefix of this.usageCache?.keys() || []) {
      if (containsKey(prefix)) this.usageCache.delete(prefix);
    }
    for (const cacheKey of this.listFilesCache?.keys() || []) {
      if (containsKey(cacheKey.split('|', 1)[0])) this.listFilesCache.delete(cacheKey);
    }
  }

  async _readAndCacheInventory(folder, window, store) {
    if (!(this.inventoryCacheTtlMs > 0)) return this._scanInventory(folder, window);
    const pending = this.pendingInventoryScans ??= new Set();
    const scan = { prefix: this._getFolderPrefix(folder) };
    pending.add(scan);
    try {
      const result = await this._scanInventory(folder, window);
      // 更新より前に始まった走査で、新しいキャッシュを上書きしない。
      if (pending.has(scan)) store(result);
      return result;
    } finally {
      pending.delete(scan);
    }
  }

  _getCachedInventory(cache, key) {
    if (!cache || !(this.inventoryCacheTtlMs > 0)) return undefined;
    const entry = cache.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      cache.delete(key);
      return undefined;
    }
    return entry.value;
  }

  _setCachedInventory(cache, key, value) {
    if (!cache || !(this.inventoryCacheTtlMs > 0)) return;
    if (cache.size >= this.inventoryCacheMaxEntries && !cache.has(key)) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey !== undefined) cache.delete(oldestKey);
    }
    cache.set(key, {
      value,
      expiresAt: Date.now() + this.inventoryCacheTtlMs,
    });
  }

  async *_listObjectPages(folder) {
    const prefix = this._getFolderPrefix(folder);
    let continuationToken = undefined;
    do {
      const page = await this._send(new ListObjectsV2Command({
        Bucket: this.bucket,
        Prefix: prefix,
        ContinuationToken: continuationToken,
        MaxKeys: 1000,
      }));
      continuationToken = page.IsTruncated ? page.NextContinuationToken : undefined;
      yield Array.isArray(page.Contents) ? page.Contents : [];
    } while (continuationToken);
  }

  async _scanInventory(folder, window, nameFilter = null) {
    const newestFirst = (left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || ''));
    let usedBytes = 0;
    const files = [];
    for await (const page of this._listObjectPages(folder)) {
      for (const object of page) {
        const size = Math.max(0, Number(object.Size) || 0);
        usedBytes += size;
        if (!window || !object.Key || String(object.Key).endsWith('/')) continue;
        const name = getOriginalFileNameFromStorageKey(object.Key);
        if (nameFilter !== null && name !== nameFilter) continue;
        files.push({
          id: normalizeStorageKey(object.Key),
          name,
          size,
          updatedAt: object.LastModified ? new Date(object.LastModified).toISOString() : null,
        });
      }
      if (window && files.length >= window * 2) {
        files.sort(newestFirst);
        files.length = window;
      }
    }
    return { usedBytes, files: files.sort(newestFirst).slice(0, window) };
  }

  async getInventory(folder, { limit = 5000 } = {}) {
    const window = Math.min(5000, Math.max(0, Math.floor(Number(limit) || 0)));
    const prefix = this._getFolderPrefix(folder);
    const usedBytes = this._getCachedInventory(this.usageCache, prefix);
    if (usedBytes !== undefined) {
      const files = [];
      let complete = true;
      for (let offset = 0; offset < window; offset += 1000) {
        const size = Math.min(1000, window - offset);
        const page = this._getCachedInventory(this.listFilesCache, `${prefix}|${size}|${offset}`);
        if (page === undefined) { complete = false; break; }
        files.push(...page);
        if (page.length < size) break;
      }
      if (complete) return { usedBytes, files };
    }
    return this._readAndCacheInventory(folder, window, result => {
      this._setCachedInventory(this.usageCache, prefix, result.usedBytes);
      for (let offset = 0; offset < window; offset += 1000) {
        const size = Math.min(1000, window - offset);
        const page = result.files.slice(offset, offset + size);
        this._setCachedInventory(this.listFilesCache, `${prefix}|${size}|${offset}`, page);
        if (page.length < size) break;
      }
    });
  }

  async findFilesByName(folder, name, { limit = 1 } = {}) {
    const window = Math.min(5000, Math.max(1, Math.floor(Number(limit) || 1)));
    return (await this._scanInventory(folder, window, name)).files;
  }

  async getUsage(folder) {
    const prefix = this._getFolderPrefix(folder);
    const cached = this._getCachedInventory(this.usageCache, prefix);
    if (cached !== undefined) return cached;
    const { usedBytes } = await this._readAndCacheInventory(folder, 0, result => {
      this._setCachedInventory(this.usageCache, prefix, result.usedBytes);
    });
    return usedBytes;
  }

  async listFiles(folder, { limit = 500, offset = 0 } = {}) {
    const maxItems = Math.min(1000, Math.max(1, Math.floor(Number(limit) || 500)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const prefix = this._getFolderPrefix(folder);
    const cacheKey = `${prefix}|${maxItems}|${safeOffset}`;
    const cached = this._getCachedInventory(this.listFilesCache, cacheKey);
    if (cached !== undefined) return cached.slice();
    const { files } = await this._readAndCacheInventory(folder, safeOffset + maxItems, result => {
      this._setCachedInventory(this.listFilesCache, cacheKey, result.files.slice(safeOffset));
    });
    return files.slice(safeOffset);
  }

  async getSignedUploadUrl(key, contentType, expiresInSeconds = 3600) {
    const normalizedKey = normalizeStorageKey(key);
    const expiresIn = Math.max(60, Math.min(Number(expiresInSeconds) || 3600, 86400));
    const command = new PutObjectCommand({
      Bucket: this.bucket,
      Key: normalizedKey,
      ContentType: getSafeServingContentType(contentType),
      CacheControl: this._cacheControlForKey(normalizedKey),
    });

    const uploadUrl = await this._getSignedUrlCached(
      `upload:${normalizedKey}:${contentType || ''}:${expiresIn}`,
      command,
      expiresIn,
    );
    return {
      uploadUrl,
      publicUrl: this._getPublicUrlForKey(normalizedKey),
      key: normalizedKey,
    };
  }
}

module.exports = R2StorageAdapter;
