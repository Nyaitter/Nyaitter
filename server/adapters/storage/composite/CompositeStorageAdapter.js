const StorageAdapter = require('../StorageAdapter');

class CompositeStorageAdapter extends StorageAdapter {
  constructor({ primary, fallback } = {}) {
    super();
    if (!primary || !fallback) {
      throw new Error('CompositeStorageAdapter requires primary and fallback adapters');
    }
    this.primary = primary;
    this.fallback = fallback;
  }

  async upload(params) {
    return this.primary.upload(params);
  }

  createUploadTarget(params) {
    return this.primary.createUploadTarget(params);
  }

  async uploadToId(params) {
    return this.primary.uploadToId(params);
  }

  async delete(fileId) {
    const results = await Promise.allSettled([
      this.primary.delete(fileId),
      this.fallback.delete(fileId),
    ]);
    const error = results.find((result) => result.status === 'rejected');
    if (error) throw error.reason;
  }

  async deleteMany(fileIds) {
    const deleteFrom = async (adapter) => {
      if (typeof adapter.deleteMany === 'function') return adapter.deleteMany(fileIds);
      await Promise.all(fileIds.map((fileId) => adapter.delete(fileId)));
    };
    const results = await Promise.allSettled([deleteFrom(this.primary), deleteFrom(this.fallback)]);
    const error = results.find((result) => result.status === 'rejected');
    if (error) throw error.reason;
  }

  async getPublicUrl(fileId) {
    return this.primary.getPublicUrl(fileId);
  }

  async read(fileId) {
    try {
      return await this.primary.read(fileId);
    } catch (primaryError) {
      return this.fallback.read(fileId);
    }
  }

  async openRead(fileId, options) {
    try {
      return await this.primary.openRead(fileId, options);
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.name !== 'NoSuchKey'
        && Number(error?.$metadata?.httpStatusCode) !== 404) throw error;
      return this.fallback.openRead(fileId, options);
    }
  }

  async copy(sourceFileId, destinationFileId) {
    const source = await this.read(sourceFileId);
    return this.primary.uploadToId({
      file: source.buffer,
      id: destinationFileId,
      key: destinationFileId,
      contentType: source.contentType || undefined,
    });
  }

  async getUsage(folder) {
    return this.primary.getUsage(folder);
  }

  async listFiles(folder, { limit = 500, offset = 0 } = {}) {
    const maxItems = Math.min(1000, Math.max(1, Math.floor(Number(limit) || 500)));
    const safeOffset = Math.max(0, Math.floor(Number(offset) || 0));
    const [primaryFiles, fallbackFiles] = await Promise.all([
      this.primary.listFiles(folder, { limit: 1000, offset: 0 }),
      this.fallback.listFiles(folder, { limit: 1000, offset: 0 }),
    ]);
    return this._mergeFiles(primaryFiles, fallbackFiles).slice(safeOffset, safeOffset + maxItems);
  }

  async getInventory(folder, { limit = 5000 } = {}) {
    const readPrimary = this.primary.getInventory || StorageAdapter.prototype.getInventory;
    const [{ usedBytes, files: primaryFiles }, fallbackFiles] = await Promise.all([
      readPrimary.call(this.primary, folder, { limit: 1000 }),
      this.fallback.listFiles(folder, { limit: 1000, offset: 0 }),
    ]);
    return { usedBytes, files: this._mergeFiles(primaryFiles, fallbackFiles).slice(0, limit) };
  }

  async findFilesByName(folder, name, { limit = 1 } = {}) {
    const maxItems = Math.min(5000, Math.max(1, Math.floor(Number(limit) || 1)));
    const lookup = adapter => (adapter.findFilesByName || StorageAdapter.prototype.findFilesByName)
      .call(adapter, folder, name, { limit: 1000 });
    const [primaryFiles, fallbackFiles] = await Promise.all([lookup(this.primary), lookup(this.fallback)]);
    return this._mergeFiles(primaryFiles, fallbackFiles).slice(0, maxItems);
  }

  _mergeFiles(primaryFiles, fallbackFiles) {
    const byId = new Map();
    for (const file of fallbackFiles) byId.set(file.id, file);
    for (const file of primaryFiles) byId.set(file.id, file);
    return [...byId.values()]
      .sort((left, right) => String(right.updatedAt || '').localeCompare(String(left.updatedAt || '')));
  }
}

module.exports = CompositeStorageAdapter;
