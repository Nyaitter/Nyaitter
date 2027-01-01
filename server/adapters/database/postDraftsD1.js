'use strict';

const { emptyDraftRecord, validRevision, validUserId, isDraftAttachmentKey, validateDraftState } = require('../../utils/postDrafts');

function fromRow(row) {
  return row ? { revision: Number(row.revision), state: JSON.parse(row.state) } : emptyDraftRecord();
}
async function readDrafts(db, viewerId, postingUserId) {
  return fromRow(await db.prepare(
    'SELECT revision, state FROM post_drafts WHERE viewer_id = ? AND posting_user_id = ?',
  ).bind(viewerId, postingUserId).first());
}

// The referenced owner index bounds the lookup to affected posting accounts.
const referencesSql = `
  SELECT 1 AS found FROM post_drafts p,
    json_each(json_array(json_extract(p.state, '$.full'), json_extract(p.state, '$.quick'))) d,
    json_each(d.value, '$.files') f
  WHERE p.posting_user_id IN (SELECT owner FROM wanted)
    AND json_extract(f.value, '$.key') IN (SELECT key FROM wanted)
  UNION ALL
  SELECT 1 AS found FROM post_drafts p, json_each(p.state, '$.manual') d,
    json_each(d.value, '$.files') f
  WHERE p.posting_user_id IN (SELECT owner FROM wanted)
    AND json_extract(f.value, '$.key') IN (SELECT key FROM wanted)
`;
const wantedSql = `wanted(key,owner) AS (
  SELECT json_extract(value,'$.key'),json_extract(value,'$.owner') FROM json_each(?1)
)`;

async function handleD1(db, action, body) {
  if (['has-attachments', 'claim-attachments'].includes(action)) {
    const keys = body?.keys;
    if (!Array.isArray(keys) || keys.length > 50000 || keys.some(key => typeof key !== 'string')) {
      return { status: 400, data: { error: 'invalid_draft_state' } };
    }
    // Other legacy attachment paths cannot occur in a synced draft.
    const wantedKeys = [...new Set(keys.filter(isDraftAttachmentKey))]
      .map(key => ({ key, owner: Number(key.split('/')[1]) }));
    if (action === 'has-attachments') {
      if (!wantedKeys.length) return { status: 200, data: false };
      const row = await db.prepare(`WITH ${wantedSql} ${referencesSql} LIMIT 1`)
        .bind(JSON.stringify(wantedKeys)).first();
      return { status: 200, data: Boolean(row) };
    }
    const kind = body.kind;
    if (!['writing', 'removing'].includes(kind)) return { status: 400, data: { error: 'invalid_attachment_operation' } };
    if (!wantedKeys.length) return { status: 200, data: { keys: [], kind, token: null } };
    const token = crypto.randomUUID();
    // The check and reservation are a single SQLite write statement. The draft
    // CAS trigger checks the same table, including removed-key tombstones.
    const { results } = await db.prepare(`
      WITH ${wantedSql}, refs AS (${referencesSql})
      INSERT INTO post_draft_attachment_guards(storage_key, posting_user_id, state, token)
      SELECT key, owner, ?2, ?3 FROM wanted
      WHERE NOT EXISTS (SELECT 1 FROM refs)
        AND NOT EXISTS (
          SELECT 1 FROM post_draft_attachment_guards g JOIN wanted w ON g.storage_key=w.key
          WHERE g.state <> 'removed'
        )
      ON CONFLICT (storage_key) DO UPDATE SET state=excluded.state, token=excluded.token
      RETURNING storage_key`).bind(JSON.stringify(wantedKeys), kind, token).all();
    if (results.length !== wantedKeys.length) return { status: 200, data: null };
    return { status: 200, data: { keys: results.map(row => row.storage_key), token, kind } };
  }
  if (action === 'finish-attachments') {
    const { token, kind, succeeded } = body || {};
    if (typeof token !== 'string' || !['writing', 'removing'].includes(kind) || typeof succeeded !== 'boolean') {
      return { status: 400, data: { error: 'invalid_attachment_operation' } };
    }
    // A failed or uncertain storage operation remains unavailable to drafts.
    // Reissuing a real upload may remove a completed tombstone.
    if (kind === 'writing' && succeeded) {
      await db.prepare("DELETE FROM post_draft_attachment_guards WHERE token = ? AND state = 'writing'").bind(token).run();
    } else {
      await db.prepare("UPDATE post_draft_attachment_guards SET state='removed', token=NULL WHERE token = ? AND state = ?").bind(token, kind).run();
    }
    return { status: 200, data: true };
  }
  const { viewerId, postingUserId } = body || {};
  if (!validUserId(viewerId) || !validUserId(postingUserId)) {
    return { status: 400, data: { error: 'invalid_draft_state' } };
  }
  if (action === 'get') return { status: 200, data: await readDrafts(db, viewerId, postingUserId) };
  const { baseRevision, state, limits } = body;
  if (action !== 'cas' || !validRevision(baseRevision) || !limits
    || !Number.isSafeInteger(limits.postAttachmentsPerPost) || !Number.isSafeInteger(limits.pollMaxOptions)
    || !validateDraftState(state, postingUserId, limits)) {
    return { status: 400, data: { error: 'invalid_draft_state' } };
  }
  let row;
  try {
    row = baseRevision === 0
      ? await db.prepare(`
        INSERT INTO post_drafts (viewer_id, posting_user_id, revision, state) VALUES (?, ?, 1, ?)
        ON CONFLICT (viewer_id, posting_user_id) DO NOTHING RETURNING revision, state
      `).bind(viewerId, postingUserId, JSON.stringify(state)).first()
      : await db.prepare(`
        UPDATE post_drafts SET revision = revision + 1, state = ?
        WHERE viewer_id = ? AND posting_user_id = ? AND revision = ? RETURNING revision, state
      `).bind(JSON.stringify(state), viewerId, postingUserId, baseRevision).first();
  } catch (error) {
    if (String(error?.message).includes('draft_attachment_unavailable')) {
      return { status: 200, data: { attachment_unavailable: true } };
    }
    throw error;
  }
  return { status: 200, data: row
    ? { applied: true, ...fromRow(row) }
    : { applied: false, ...await readDrafts(db, viewerId, postingUserId) } };
}

module.exports = { handleD1 };
