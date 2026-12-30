const { collector, newestFirst, pageWindow } = require('../inventory');
const fs = require('fs').promises;
const path = require('path');
const crypto = require('crypto');
const StorageAdapter = require('../StorageAdapter');
const {
  createStorageFileName,
  getOriginalFileNameFromStorageKey,
  normalizeFolder,
  normalizeStorageKey,
  CONTENT_TYPE_EXTENSIONS,
} = require('../safeStoragePath');
const { resolveByteRange } = require('../../../utils/fileRange');

const IMAGE_CONTENT_TYPES_BY_EXTENSION = new Map([
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.png', 'image/png'],
  ['.gif', 'image/gif'],
  ['.webp', 'image/webp'],
]);
const CONTENT_TYPES_BY_EXTENSION = new Map(
  [...CONTENT_TYPE_EXTENSIONS].map(([type, ext]) => [ext, type]).concat([...IMAGE_CONTENT_TYPES_BY_EXTENSION]),
);

class LocalStorageAdapter extends StorageAdapter {
  constructor(options = {}) {
    super();
    this.uploadDir = path.resolve(options.uploadDir || './uploads');
    this.publicEndpoint = typeof options.publicEndpoint === 'string'
      ? options.publicEndpoint.replace(/\/+$/, '') || null
      : null;
  }

  _getPublicUrl(normalizedKey) {
    return this.publicEndpoint && !normalizedKey.startsWith('attachments/')
      ? `${this.publicEndpoint}/${normalizedKey}` : null;
  }

  async _ensureDir(dir) {
    await fs.mkdir(dir, { recursive: true });
  }

  _resolveStorageKey(key) {
    const normalizedKey = normalizeStorageKey(key);
    const resolvedPath = path.resolve(this.uploadDir, ...normalizedKey.split('/'));
    const rootPrefix = `${this.uploadDir}${path.sep}`;

    if (!resolvedPath.startsWith(rootPrefix)) {
      throw new Error('Storage key resolves outside upload directory');
    }

    return { normalizedKey, resolvedPath };
  }

  async upload(params) {
    const { file, fileName, originalFileName, contentType, folder = 'attachments' } = params;
    const id = crypto.randomBytes(16).toString('hex');
    const target = this.createUploadTarget({ fileName, originalFileName, contentType, folder, id });
    return this.uploadToId({ ...params, id: target.id, key: target.key });
  }

  createUploadTarget({ fileName, originalFileName, contentType, folder = 'attachments', id = crypto.randomBytes(16).toString('hex') }) {
    const normalizedFolder = normalizeFolder(folder);
    const finalFileName = createStorageFileName(id, originalFileName || fileName, contentType);
    const { normalizedKey } = this._resolveStorageKey(`${normalizedFolder}/${finalFileName}`);
    return { id: normalizedKey, key: normalizedKey, url: this._getPublicUrl(normalizedKey) };
  }

  async uploadToId({ file, id, key }) {
    const targetKey = key || id;
    const { normalizedKey, resolvedPath } = this._resolveStorageKey(targetKey);

    await this._ensureDir(path.dirname(resolvedPath));

    if (Buffer.isBuffer(file)) {
      await fs.writeFile(resolvedPath, file);
    } else {
      const chunks = [];
      for await (const chunk of file) {
        chunks.push(chunk);
      }
      await fs.writeFile(resolvedPath, Buffer.concat(chunks));
    }

    return {
      id: normalizedKey,
      url: this._getPublicUrl(normalizedKey),
      key: normalizedKey,
    };
  }

  async delete(fileId) {
    const { resolvedPath } = this._resolveStorageKey(fileId);
    try {
      await fs.unlink(resolvedPath);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }

  async getPublicUrl(fileId) {
    const { normalizedKey } = this._resolveStorageKey(fileId);
    return this._getPublicUrl(normalizedKey);
  }

  async read(fileId) {
    const { normalizedKey, resolvedPath } = this._resolveStorageKey(fileId);
    const buffer = await fs.readFile(resolvedPath);
    return {
      buffer,
      contentType: IMAGE_CONTENT_TYPES_BY_EXTENSION.get(path.extname(normalizedKey).toLowerCase()) || null,
    };
  }

  async openRead(fileId, { head = false, range = null } = {}) {
    const { normalizedKey, resolvedPath } = this._resolveStorageKey(fileId);
    const file = await fs.open(resolvedPath, 'r');
    try {
      const stat = await file.stat();
      if (!stat.isFile()) throw Object.assign(new Error('File not found'), { code: 'ENOENT' });
      const selection = resolveByteRange(head ? null : range, stat.size);
      const length = selection ? selection.end - selection.start + 1 : stat.size;
      const contentType = CONTENT_TYPES_BY_EXTENSION.get(path.extname(normalizedKey).toLowerCase());
      // サイズと更新時刻が変われば値も変わる検証子。再取得の問い合わせに使う。
      const lastModifiedMs = Math.floor(stat.mtimeMs);
      const etag = `"${stat.size.toString(16)}-${lastModifiedMs.toString(16)}"`;
      if (head || length === 0) {
        await file.close();
        return { stream: null, contentType, length, etag, lastModifiedMs };
      }
      const options = selection && { start: selection.start, end: selection.end };
      const stream = file.createReadStream(options || {});
      // The caller owns this read, including paths that never start piping.
      let releasePromise;
      const release = () => releasePromise ??= (async () => {
        let closeError;
        if (!stream.closed) {
          const onError = (error) => { closeError ??= error; };
          stream.on('error', onError);
          try {
            const closed = new Promise((resolve) => stream.once('close', resolve));
            stream.destroy();
            await closed;
          } finally {
            stream.off('error', onError);
          }
        }
        // Keep the handle alive until its stream has released it.
        if (file.fd !== -1) await file.close();
        if (closeError) throw closeError;
      })();
      return { stream, release, contentType, length, contentRange: selection?.contentRange, etag, lastModifiedMs };
    } catch (error) {
      await file.close().catch(() => {});
      throw error;
    }
  }

  async copy(sourceFileId, destinationFileId) {
    const { resolvedPath: sourcePath } = this._resolveStorageKey(sourceFileId);
    const { normalizedKey: destinationKey, resolvedPath: destinationPath } = this._resolveStorageKey(destinationFileId);
    await this._ensureDir(path.dirname(destinationPath));
    await fs.copyFile(sourcePath, destinationPath, fs.constants.COPYFILE_EXCL);
    return {
      id: destinationKey,
      key: destinationKey,
      url: this._getPublicUrl(destinationKey),
    };
  }

  async deleteMany(fileIds) {
    await Promise.all(fileIds.map((id) => this.delete(id)));
  }

  _resolveFolder(folder) {
    const normalizedFolder = normalizeFolder(folder);
    const resolvedPath = path.resolve(this.uploadDir, ...normalizedFolder.split('/'));
    const rootPrefix = `${this.uploadDir}${path.sep}`;
    if (!resolvedPath.startsWith(rootPrefix)) {
      throw new Error('Storage folder resolves outside upload directory');
    }
    return { normalizedFolder, resolvedPath };
  }

  async _walkFiles(directory, visit) {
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
        await this._walkFiles(filePath, visit);
      } else if (entry.isFile()) {
        await visit(filePath, entry.name);
      }
    }
  }

  // 容量・一覧は同じフォルダを再走査せず、同じ stat 結果から求める。
  // 一覧の上限にかかわらず容量は全ファイル分を集計する。
  async readInventoryWindow(folder, window, withIds = false, skip = null) {
    const { normalizedFolder, resolvedPath } = this._resolveFolder(folder);
    let usedBytes = 0;
    const result = collector(window, withIds, skip);
    await this._walkFiles(resolvedPath, async (filePath) => {
      const stat = await fs.stat(filePath).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (!stat || !stat.isFile()) return;
      usedBytes += stat.size;
      if (!window && !withIds) return;
      const relativePath = path.relative(resolvedPath, filePath).split(path.sep).join('/');
      const id = `${normalizedFolder}/${relativePath}`;
      result.add({
        id,
        name: getOriginalFileNameFromStorageKey(id),
        size: stat.size,
        updatedAt: stat.mtime.toISOString(),
      });
    });
    return result.finish(usedBytes);
  }

  async findFilesByName(folder, name) {
    const { normalizedFolder, resolvedPath } = this._resolveFolder(folder);
    const matches = [];
    await this._walkFiles(resolvedPath, async filePath => {
      const relativePath = path.relative(resolvedPath, filePath).split(path.sep).join('/');
      const id = `${normalizedFolder}/${relativePath}`;
      if (getOriginalFileNameFromStorageKey(id) !== name) return;
      const stat = await fs.stat(filePath).catch(error => {
        if (error.code === 'ENOENT') return null;
        throw error;
      });
      if (stat?.isFile()) matches.push({ id, name, size: stat.size, updatedAt: stat.mtime.toISOString() });
    });
    return matches.sort(newestFirst);
  }

  async getUsage(folder) {
    return (await this.readInventoryWindow(folder, 0)).usedBytes;
  }

  async listFiles(folder, options) {
    const { window, offset } = pageWindow(options);
    const { files } = await this.readInventoryWindow(folder, window);
    return files.slice(offset);
  }
}

module.exports = LocalStorageAdapter;
