'use strict';

const { emptyDraftRecord, isDraftAttachmentKey } = require('../../../../utils/postDrafts');

function fromRow(row) {
  return row ? { revision: Number(row.revision), state: row.state } : emptyDraftRecord();
}

const methods = {
  async getPostDrafts(viewerId, postingUserId) {
    const { rows } = await this.pool.query(
      'SELECT revision, state FROM post_drafts WHERE viewer_id = $1 AND posting_user_id = $2',
      [viewerId, postingUserId],
    );
    return fromRow(rows[0]);
  },

  async compareAndSetPostDrafts(viewerId, postingUserId, baseRevision, state) {
    const result = baseRevision === 0
      ? await this.pool.query(`
        INSERT INTO post_drafts (viewer_id, posting_user_id, revision, state)
        VALUES ($1, $2, 1, $3::jsonb)
        ON CONFLICT (viewer_id, posting_user_id) DO NOTHING
        RETURNING revision, state`, [viewerId, postingUserId, JSON.stringify(state)])
      : await this.pool.query(`
        UPDATE post_drafts SET revision = revision + 1, state = $4::jsonb
        WHERE viewer_id = $1 AND posting_user_id = $2 AND revision = $3
        RETURNING revision, state`, [viewerId, postingUserId, baseRevision, JSON.stringify(state)]);
    if (result.rows[0]) return { applied: true, ...fromRow(result.rows[0]) };
    return { applied: false, ...await this.getPostDrafts(viewerId, postingUserId) };
  },

  async claimPostDraftAttachmentDeletion(keys) {
    keys = [...new Set(keys.filter(isDraftAttachmentKey))].sort();
    if (!keys.length) return [];
    return this._withTransaction(async client => {
      await client.query(`
        INSERT INTO attachment_cleanup (fingerprint, state)
        SELECT sha256(convert_to(key, 'UTF8')), 'live'
        FROM unnest($1::text[]) AS wanted(key) ORDER BY key
        ON CONFLICT (fingerprint) DO NOTHING`, [keys]);
      const { rows } = await client.query(`
        SELECT q.state FROM unnest($1::text[]) AS wanted(key)
        JOIN attachment_cleanup q ON q.fingerprint = sha256(convert_to(wanted.key, 'UTF8'))
        ORDER BY wanted.key FOR UPDATE OF q`, [keys]);
      if (rows.some(row => row.state === 'removing')) return null;
      const held = await client.query(
        'SELECT EXISTS (SELECT FROM post_drafts WHERE ny_draft_attachment_keys(state) && $1::text[]) AS held',
        [keys],
      );
      if (held.rows[0]?.held) return null;
      const claimed = await client.query(`
        UPDATE attachment_cleanup q SET state = 'removing', storage_key = wanted.key,
            attempts = attempts + 1, available_at = now() + interval '5 minutes'
        FROM unnest($1::text[]) AS wanted(key)
        WHERE q.fingerprint = sha256(convert_to(wanted.key, 'UTF8'))
        RETURNING q.storage_key AS key, q.attempts`, [keys]);
      return claimed.rows;
    });
  },

  async finishPostDraftAttachmentDeletion(claim, succeeded) {
    if (!claim.length) return;
    const keys = claim.map(row => row.key);
    const attempts = claim.map(row => row.attempts);
    await this.pool.query(`
      UPDATE attachment_cleanup q SET ${succeeded
        ? "state = 'removed', storage_key = NULL"
        : "available_at = now() + interval '1 minute'"}
      FROM unnest($1::text[], $2::int[]) AS wanted(key, attempts)
      WHERE q.fingerprint = sha256(convert_to(wanted.key, 'UTF8'))
        AND q.state = 'removing' AND q.attempts = wanted.attempts`, [keys, attempts]);
  },

  async hasPostDraftAttachmentKeys(keys) {
    if (keys.length === 0) return false;
    const { rows } = await this.pool.query(
      'SELECT EXISTS (SELECT FROM post_drafts WHERE ny_draft_attachment_keys(state) && $1::text[]) AS held',
      [keys],
    );
    return rows[0]?.held === true;
  },
};

module.exports = { methods };
