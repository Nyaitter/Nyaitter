const { newestFirst, pageWindow, readWindow } = require('../inventory');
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

  async findFilesByName(folder, name) {
    const find = adapter => (adapter.findFilesByName || StorageAdapter.prototype.findFilesByName).call(adapter, folder, name);
    const [primary, fallback] = await Promise.all([find(this.primary), find(this.fallback)]);
    const primaryIds = new Set(primary.map(file => file.id));
    return fallback.filter(file => !primaryIds.has(file.id)).concat(primary).sort(newestFirst);
  }

  async getUsage(folder) {
    return this.primary.getUsage(folder);
  }

  async readInventoryWindow(folder, window, withIds = false, skip = null, needUsage = true) {
    if (!window && !withIds) return { usedBytes: needUsage ? await this.getUsage(folder) : 0, files: [], ids: null };
    // 主側の全キーで古い複製を除く。予備側のメタデータを全件保持しない。
    const primary = await readWindow(this.primary, folder, window, true, needUsage, skip);
    const fallback = await readWindow(this.fallback, folder, window, withIds, false,
      id => primary.ids.has(id) || !!skip?.(id));
    // 同時刻は予備側の固有分、主側の順。ページの大きさで順序を変えない。
    const merged = fallback.files.concat(primary.files).sort(newestFirst);
    const ids = withIds ? new Set(primary.ids) : null;
    if (ids) for (const id of fallback.ids) ids.add(id);
    return { usedBytes: primary.usedBytes, files: merged.slice(0, window), ids };
  }

  async listFiles(folder, options) {
    const { window, offset } = pageWindow(options);
    const { files } = await this.readInventoryWindow(folder, window);
    return files.slice(offset);
  }
}

module.exports = CompositeStorageAdapter;
