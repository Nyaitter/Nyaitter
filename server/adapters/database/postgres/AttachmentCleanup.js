'use strict';

const { startFixedSweep } = require('../../../services/periodicSweep');
const { normalizeStorageKey, isOwnedAttachmentKey } = require('../../storage/safeStoragePath');

// 候補は削除トランザクション内のトリガーが記録する。処理対象はその候補だけ。
async function trackRemoval(client) {
  await client.query("SET LOCAL nyaitter.track_removal = 'on'");
}

class AttachmentCleanup {
  constructor(db) {
    this.db = db;
  }

  async start(storage, invalidatePreview, { logger = console, autoStart = true } = {}) {
    const { rows } = await this.db.pool.query(`
      SELECT count(*) = 8 AS ready FROM pg_trigger
       WHERE tgname = 'ny_attachment_change' AND tgenabled IN ('O', 'A')
         AND tgrelid IN ('posts'::regclass, to_regclass('group_dm_messages'), to_regclass('group_dms'),
             'users'::regclass, to_regclass('groups'), to_regclass('spaces'),
             to_regclass('hub_emoji_sets'), to_regclass('moderation_reports'))`);
    if (!rows[0]?.ready) {
      logger.warn('[attachments] cleanup disabled: migration 105 required');
      return;
    }
    this.logger = logger;
    this.storage = storage;
    this.invalidatePreview = invalidatePreview;
    // 容量判定のためのDB参照を終えてから、実ファイルの書き込みだけを直列化する。
    storage.setAttachmentWriteGuard?.((key, write) => this.write(key, write));
    if (autoStart) {
      this.sweep = startFixedSweep(async () => {
        try {
          for (let i = 0; i < 20 && this.sweep; i++) {
            if (!await this.runOne()) break;
          }
        } catch (error) {
          logger.error('[attachments] cleanup unavailable:', error.code || error.name);
        }
      }, { intervalMs: 5000, autoStart: false });
    }
  }

  stop() {
    this.sweep?.stop();
    this.sweep = null;
  }

  async write(key, write) {
    return this.db._withTransaction(async (client) => {
      const { rowCount } = await client.query(`
        INSERT INTO attachment_cleanup AS q (fingerprint, state)
        VALUES (sha256(convert_to($1, 'UTF8')), 'live')
        ON CONFLICT (fingerprint) DO UPDATE
           SET state = 'live', storage_key = NULL, attempts = 0
         WHERE q.state <> 'removing'`, [normalizeStorageKey(key)]);
      if (!rowCount) {
        throw Object.assign(new Error('ファイルを削除中です。もう一度お試しください。'), { statusCode: 409 });
      }
      const refs = await client.query(
        'SELECT EXISTS (SELECT FROM post_drafts WHERE ny_draft_attachment_keys(state) @> ARRAY[$1::text]) AS held',
        [normalizeStorageKey(key)],
      );
      if (refs.rows[0]?.held) {
        throw Object.assign(new Error('使用中のファイルは上書きできません'), { statusCode: 409 });
      }
      return write();
    });
  }

  async claim() {
    return this.db._withTransaction(async (client) => {
      const { rows } = await client.query(`
        SELECT fingerprint, storage_key FROM attachment_cleanup
        WHERE state IN ('pending', 'removing') AND available_at <= now()
        ORDER BY available_at LIMIT 1 FOR UPDATE SKIP LOCKED`);
      if (!rows.length) return null;
      const { fingerprint, storage_key: key } = rows[0];
      const owner = /^attachments\/(\d+)\/[^/]+$/.exec(key)?.[1];
      if (!owner || !isOwnedAttachmentKey(key, owner)) throw new Error('Invalid cleanup candidate');
      // 行ロックの取得後、新しいスナップショットで全ての参照元を確認する。
      // 参照確認は式に対する GIN 索引で引く形だが、計画は一致行数を
      // 多く見積もり全走査を選ぶため、ここでは全走査を止める。
      // 対象の表は小さく、索引のない経路は従来どおり全走査になる。
      await client.query('SET LOCAL enable_seqscan = off');
      const refs = await client.query('SELECT ny_asset_referenced($1) AS used', [key]);
      if (refs.rows[0]?.used !== false) {
        await client.query("UPDATE attachment_cleanup SET state = 'held', storage_key = NULL WHERE fingerprint = $1", [fingerprint]);
        return { held: true };
      }
      // 外部削除より前に確定する。直後にプロセスが落ちても再添付と上書きを許さない。
      const result = await client.query(`
        UPDATE attachment_cleanup SET state = 'removing', attempts = attempts + 1,
               available_at = now() + interval '1 minute'
         WHERE fingerprint = $1 RETURNING attempts`, [fingerprint]);
      return { fingerprint, key, attempts: result.rows[0].attempts };
    });
  }

  async runOne() {
    if (!this.storage) return false;
    const job = await this.claim();
    if (!job) return false;
    if (job.held) return true;
    const { fingerprint, key, attempts } = job;
    await this.db._withTransaction(async (client) => {
      const { rowCount } = await client.query(`
        SELECT FROM attachment_cleanup
         WHERE fingerprint = $1 AND state = 'removing' AND attempts = $2 FOR UPDATE SKIP LOCKED`,
      [fingerprint, attempts]);
      if (!rowCount) return;
      try {
        await this.storage.delete(key);
      } catch (error) {
        const seconds = Math.min(3600, 5 * (2 ** Math.min(attempts, 10)));
        await client.query(`
          UPDATE attachment_cleanup SET available_at = now() + $2 * interval '1 second'
          WHERE fingerprint = $1`, [fingerprint, seconds]);
        this.logger.warn('[attachments] storage deletion will retry:', error.code || error.name);
        return;
      }
      this.invalidatePreview?.(key);
      await client.query("UPDATE attachment_cleanup SET state = 'removed', storage_key = NULL WHERE fingerprint = $1", [fingerprint]);
    });
    return true;
  }
}

module.exports = { AttachmentCleanup, trackRemoval };
