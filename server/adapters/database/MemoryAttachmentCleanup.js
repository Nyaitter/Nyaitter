'use strict';

const { isOwnedAttachmentKey, normalizeStorageKey } = require('../storage/safeStoragePath');
const { startFixedSweep } = require('../../services/periodicSweep');
const { draftAttachmentKeys } = require('../../utils/postDrafts');

function keyOf(value) {
  if (typeof value !== 'string') return null;
  if (value.startsWith('/user_files/')) {
    try { value = decodeURIComponent(value); } catch (_) { return null; }
  }
  const key = value.trim().replace(/^\/user_files\//, '').replace(/\\/g, '/');
  return /^attachments\/\d+\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key) ? key : null;
}

function files(record, includeAliases = true) {
  let items = record?.attachments ?? record?.emojis;
  if (typeof items === 'string') {
    try { items = JSON.parse(items); } catch (_) { return []; }
  }
  if (!Array.isArray(items)) items = items ? [items] : [];
  return items.filter((a) => a && a.type !== 'poll').flatMap((a) => {
    const raw = a.key || a.id;
    const primary = keyOf(raw);
    if (!includeAliases) return raw === primary ? [primary] : [];
    return [primary, String(a.key).startsWith('moderation-reports/') ? null : keyOf(a.id)];
  }).filter(Boolean);
}

function references(record) {
  return [
    ...files(record), keyOf(record.icon_data ?? record.iconData), keyOf(record.header_image ?? record.headerImage),
    ...(Array.isArray(record.post) ? record.post.flatMap((m) => files(m)) : []),
  ];
}

function evidence(snapshot) {
  const posts = [snapshot?.post, snapshot?.post?.reposted_post];
  const people = [snapshot?.subjectUser, ...(snapshot?.dm?.members || []),
    ...posts.flatMap((p) => [p?.author, p?.user, p?.reply_to_post?.author, p?.group])];
  return [...posts, snapshot?.message, ...(snapshot?.dm?.recentMessages || [])].flatMap((m) => files(m))
    .concat(people.map((p) => keyOf(p?.icon_data)));
}

// 開発用。永続DBと同様に参照判定と削除中への遷移の間に非同期処理を挟まない。
class MemoryAttachmentCleanup {
  constructor(db) {
    this.db = db;
    this.states = new Map();
  }

  useStorage(storage) {
    if (!storage || this.storage === storage) return;
    this.storage = storage;
    storage.setAttachmentWriteGuard?.(async (raw, write) => {
      const key = normalizeStorageKey(raw);
      const previous = this.states.get(key);
      if (['writing', 'removing', 'retry'].includes(previous) || this.db.hasPostDraftAttachmentKeysSync([key])) throw this.unavailable();
      this.states.set(key, 'writing');
      try {
        const result = await write();
        this.states.delete(key);
        return result;
      } catch (error) {
        if (previous) this.states.set(key, previous);
        else this.states.delete(key);
        throw error;
      }
    });
  }

  start(storage, invalidatePreview) {
    this.useStorage(storage);
    this.invalidatePreview = invalidatePreview;
    this.sweep = startFixedSweep(async () => {
      for (const [key, state] of this.states) {
        if (state === 'retry' || state === 'held') await this.remove(key);
      }
    }, { intervalMs: 30000, autoStart: false });
  }

  stop() { this.sweep?.stop(); }

  unavailable() {
    return Object.assign(new Error('ファイルを利用できません。'), { statusCode: 409 });
  }

  check(record, report = false) {
    if (!this.states.size || !record) return;
    for (const key of report ? evidence(record) : references(record)) {
      if (key && this.states.has(key) && this.states.get(key) !== 'held') throw this.unavailable();
    }
  }

  referenced(key) {
    const db = this.db;
    for (const { record } of db.postDrafts.values()) if (draftAttachmentKeys(record.state).includes(key)) return true;
    for (const table of [db.posts, db.users, db.groups, db.spaces, db.groupDms, db.hubEmojiSets || []]) {
      for (const record of table.values()) if (references(record).includes(key)) return true;
    }
    for (const report of db.moderationReports.values()) if (evidence(report.targetSnapshot).includes(key)) return true;
    return false;
  }

  async release(records) {
    if (!this.storage) return;
    const keys = new Set();
    for (const record of records) {
      const owner = record.type === 'user' ? record.userid : record.userId;
      for (const key of files(record, false)) if (isOwnedAttachmentKey(key, owner)) keys.add(key);
    }
    for (const key of keys) await this.remove(key);
  }

  async remove(key) {
    if (['removed', 'removing', 'writing'].includes(this.states.get(key))) return;
    if (this.referenced(key)) {
      this.states.set(key, 'held');
      return;
    }
    this.states.set(key, 'removing');
    try {
      if (typeof this.storage.delete === 'function') await this.storage.delete(key);
      else await this.storage.deleteMany([key]);
      this.invalidatePreview?.(key);
      this.states.set(key, 'removed');
    } catch (error) {
      this.states.set(key, 'retry');
      console.warn('[attachments] storage deletion will retry:', error.code || error.name);
    }
  }
}

module.exports = MemoryAttachmentCleanup;
