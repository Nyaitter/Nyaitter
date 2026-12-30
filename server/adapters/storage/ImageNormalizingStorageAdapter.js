const StorageAdapter = require('./StorageAdapter');
const { readWindow } = require('./inventory');
const { normalizeImageUpload, inferContentType, isSupportedImage } = require('../../services/ImageUploadProcessor');
const { normalizeFolder } = require('./safeStoragePath');
const { createKeyedLock } = require('../../utils/keyedLock');
const { runImageGeneration } = require('../../utils/imageGenerationGate');

// 画像の正規化は重い処理のため、画像生成ゲートに通す。
// 満杯のときは 503 で断り、並行実行でメモリと CPU を食い潰さない。
// 非画像は正規化しないため、ゲートには通さない。
async function normalizeUploadImage(params, imageOptions) {
  if (!isSupportedImage(inferContentType(params))) {
    return normalizeImageUpload(params, imageOptions);
  }
  return runImageGeneration(() => normalizeImageUpload(params, imageOptions));
}

function getFileSize(file) {
  if (Buffer.isBuffer(file) || file instanceof Uint8Array) return file.byteLength;
  return null;
}

// 正規化で確定した画像の寸法を、保存結果へ引き継ぐ。
function withImageDimensions(result, normalizedParams) {
  if (!result || typeof result !== 'object') return result;
  const { width, height } = normalizedParams || {};
  if (!Number.isInteger(width) || width <= 0 || !Number.isInteger(height) || height <= 0) return result;
  return { ...result, width, height };
}

function getUserStorageFolder(folder) {
  const normalizedFolder = normalizeFolder(folder || 'attachments');
  return /^attachments\/\d+$/.test(normalizedFolder) ? normalizedFolder : null;
}

// 保存先キーが所有者フォルダ配下なら、そのフォルダを容量判定の対象にする。
// フォルダ指定のない直接アップロードでも上限を素通りできないようにする。
function getUserStorageFolderFromKey(key) {
  const match = /^attachments\/(\d+)\//.exec(String(key || ''));
  return match ? `attachments/${match[1]}` : null;
}

class StorageQuotaExceededError extends Error {
  constructor(limitBytes, usedBytes, requestedBytes) {
    super('Storage quota exceeded');
    this.name = 'StorageQuotaExceededError';
    this.code = 'STORAGE_QUOTA_EXCEEDED';
    this.limitBytes = limitBytes;
    this.usedBytes = usedBytes;
    this.requestedBytes = requestedBytes;
  }
}

class ImageNormalizingStorageAdapter extends StorageAdapter {
  constructor(storageAdapter, imageOptions = {}, { userQuotaMB = 1024 } = {}) {
    super();
    this.storageAdapter = storageAdapter;
    this.imageOptions = imageOptions;
    this.userQuotaBytes = Math.max(1, Math.floor(Number(userQuotaMB) || 1024)) * 1024 * 1024;
    this._runUploadSerialized = createKeyedLock();
    this.usagePoolFoldersResolver = null;
  }

  setUsagePoolFoldersResolver(resolver) {
    this.usagePoolFoldersResolver = typeof resolver === 'function' ? resolver : null;
  }

  async _resolvePoolFolders(userFolder) {
    if (!this.usagePoolFoldersResolver) return [userFolder];
    try {
      const resolved = await this.usagePoolFoldersResolver(userFolder);
      if (Array.isArray(resolved) && resolved.length > 0) return [...new Set(resolved)];
    } catch (_) {}
    return [userFolder];
  }

  async _sumUsageBytes(folders) {
    const usages = await Promise.all(
      folders.map((folder) => this.storageAdapter.getUsage(folder)),
    );
    return usages.reduce((total, usage) => total + Math.max(0, Number(usage) || 0), 0);
  }

  _withFolderUploadLock(folder, operation) {
    return this._runUploadSerialized(folder, operation);
  }

  async upload(params) {
    // 画像はここで再エンコード済みなので、以降の判定は圧縮後の実サイズに基づく。
    const normalizedParams = await normalizeUploadImage(params, this.imageOptions);
    const userFolder = getUserStorageFolder(normalizedParams.folder);
    const fileSize = getFileSize(normalizedParams.file);
    if (!userFolder || fileSize == null || typeof this.storageAdapter.getUsage !== 'function') {
      return withImageDimensions(await this.storageAdapter.upload(normalizedParams), normalizedParams);
    }

    const poolFolders = await this._resolvePoolFolders(userFolder);
    const result = await this._withFolderUploadLock(poolFolders[0], async () => {
      const usedBytes = await this._sumUsageBytes(poolFolders);
      if (usedBytes + fileSize > this.userQuotaBytes) {
        throw new StorageQuotaExceededError(this.userQuotaBytes, usedBytes, fileSize);
      }
      return this.storageAdapter.upload(normalizedParams);
    });
    return withImageDimensions(result, normalizedParams);
  }

  createUploadTarget(params) {
    return this.storageAdapter.createUploadTarget(params);
  }

  setAttachmentWriteGuard(guard) {
    this.attachmentWriteGuard = guard;
  }

  _writeToId(params) {
    const write = () => this.storageAdapter.uploadToId(params);
    return this.attachmentWriteGuard ? this.attachmentWriteGuard(params.key || params.id, write) : write();
  }

  async uploadToId(params) {
    const normalizedParams = await normalizeUploadImage(params, this.imageOptions);
    const userFolder = getUserStorageFolder(normalizedParams.folder)
      || getUserStorageFolderFromKey(normalizedParams.key || normalizedParams.id);
    const fileSize = getFileSize(normalizedParams.file);
    if (!userFolder || fileSize == null || typeof this.storageAdapter.getUsage !== 'function') {
      return withImageDimensions(await this._writeToId(normalizedParams), normalizedParams);
    }

    const poolFolders = await this._resolvePoolFolders(userFolder);
    const result = await this._withFolderUploadLock(poolFolders[0], async () => {
      const usedBytes = await this._sumUsageBytes(poolFolders);
      let replacedBytes = 0;
      try {
        replacedBytes = Number((await this.storageAdapter.read(normalizedParams.id || normalizedParams.key)).buffer?.length) || 0;
      } catch (_) {}
      if (usedBytes - replacedBytes + fileSize > this.userQuotaBytes) {
        throw new StorageQuotaExceededError(this.userQuotaBytes, usedBytes - replacedBytes, fileSize);
      }
      return this._writeToId(normalizedParams);
    });
    return withImageDimensions(result, normalizedParams);
  }

  async delete(fileId) {
    return this.storageAdapter.delete(fileId);
  }

  async deleteMany(fileIds) {
    if (typeof this.storageAdapter.deleteMany === 'function') {
      return this.storageAdapter.deleteMany(fileIds);
    }
    return Promise.all(fileIds.map((fileId) => this.storageAdapter.delete(fileId)));
  }

  async getPublicUrl(fileId) {
    return this.storageAdapter.getPublicUrl(fileId);
  }

  async read(fileId) {
    return this.storageAdapter.read(fileId);
  }

  async openRead(fileId, options) {
    return this.storageAdapter.openRead(fileId, options);
  }

  async copy(sourceFileId, destinationFileId) {
    return this.storageAdapter.copy(sourceFileId, destinationFileId);
  }

  async findFilesByName(folder, name) {
    const find = this.storageAdapter.findFilesByName || StorageAdapter.prototype.findFilesByName;
    return find.call(this.storageAdapter, folder, name);
  }

  async getUsage(folder) {
    return this.storageAdapter.getUsage(folder);
  }

  async readInventoryWindow(folder, window, withIds, skip, needUsage) {
    return readWindow(this.storageAdapter, folder, window, withIds, needUsage, skip);
  }

  async getInventory(folder, options = {}) {
    const inventory = this.storageAdapter.getInventory || StorageAdapter.prototype.getInventory;
    return inventory.call(this.storageAdapter, folder, options);
  }

  async listFiles(folder, options = {}) {
    return this.storageAdapter.listFiles(folder, options);
  }
}

module.exports = ImageNormalizingStorageAdapter;
module.exports.StorageQuotaExceededError = StorageQuotaExceededError;
