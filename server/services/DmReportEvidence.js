'use strict';

const crypto = require('node:crypto');

const PREVIOUS_COUNT = 10;
// Existing DM transport allows up to 64 KiB encrypted payload. Bound evidence
// independently of caller-controlled fields and cap the aggregate report row.
const MAX_MESSAGE_BYTES = 65536;
const MAX_EVIDENCE_BYTES = 1024 * 1024;
const error = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode });

const digest = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex');
const stable = value => Array.isArray(value) ? value.map(stable)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, stable(value[key])]))
  : value;
const hasText = content => typeof content === 'string' && content.trim().length > 0;
const isDeleted = message => Boolean(message?.deleted || message?.deleted_at);
const text = message => typeof message?.content === 'string' ? message.content : '';
function attachments(message) {
  if (Array.isArray(message?.attachments)) return message.attachments;
  if (typeof message?.attachments === 'string') {
    try { const parsed = JSON.parse(message.attachments); return Array.isArray(parsed) ? parsed : []; } catch (_) {}
  }
  return [];
}
function metadata(message) {
  return {
    id: String(message?.id ?? ''),
    userid: Number.isInteger(Number(message?.userid)) ? Number(message.userid) : null,
    type: typeof message?.type === 'string' ? message.type : 'user',
    created_at: message?.created_at ?? message?.createdAt ?? message?.time ?? null,
    edited_at: message?.edited_at ?? message?.editedAt ?? null,
    deleted: isDeleted(message),
    attachment_count: Number.isSafeInteger(message?.attachment_count) && message.attachment_count >= 0
      ? message.attachment_count : attachments(message).length,
    encrypted: Boolean(message?.e2e || message?.encrypted),
  };
}

// This identifies the exact server-held message revision (including encrypted
// payload and attachments) without disclosing attachment keys or ciphertext
// to moderators. A digest is not a sender signature or plaintext proof.
function version(message) {
  return digest(stable({
    ...metadata(message),
    content: text(message),
    envelope: message?.e2e ?? null,
    attachments: attachments(message),
    reply_to: message?.reply_to ?? null,
  }));
}

function previewRow(message, targetId) {
  const meta = metadata(message);
  const result = {
    ...meta,
    target: meta.id === targetId,
    version: version(message),
    content: !meta.deleted && !meta.encrypted ? text(message) : null,
  };
  // Only the normal v2 AES-GCM envelope for the reporter's already-visible
  // message. Never return key material, attachment URLs or unknown legacy data.
  const e = message?.e2e;
  if (!meta.deleted && e?.v === 2 && Number.isInteger(e.kv)
      && typeof e.iv === 'string' && typeof e.data === 'string') {
    result.e2e = { v: 2, kv: e.kv, iv: e.iv, data: e.data };
  }
  return result;
}

function assertReportableTarget(message) {
  if (!message || isDeleted(message) || (message.type && message.type !== 'user')
      || (!(message.e2e || message.encrypted) && !hasText(text(message)))) {
    throw error('報告対象メッセージの本文を取得できません', 409);
  }
}

function validateEvidence(messages, targetId, evidence) {
  if (!evidence || typeof evidence !== 'object' || evidence.confirmed !== true
    || !Array.isArray(evidence.messages) || evidence.messages.length !== messages.length
    || messages.length < 1 || messages.length > PREVIOUS_COUNT + 1) {
    throw error('対象メッセージと直前のメッセージを確認して提出してください');
  }
  const rows = messages.map((message, index) => {
    const row = evidence.messages[index];
    const meta = metadata(message);
    const target = meta.id === targetId;
    const expectedVersion = version(message);
    if (!row || typeof row !== 'object' || row.id !== meta.id || row.version !== expectedVersion) {
      throw error('メッセージが変更されました。もう一度確認してください', 409);
    }
    const result = { ...meta, target, version: expectedVersion };
    if (meta.deleted) {
      if (row.plaintext !== null) throw error('削除されたメッセージの本文は提出できません');
      return { ...result, content: null, source: 'deleted' };
    }
    if (!meta.encrypted) {
      // Canonical server text only; do not accept a client replacement.
      if (row.plaintext !== null) throw error('暗号化されていない本文を指定できません');
      return { ...result, content: text(message) || null, source: 'server' };
    }
    if (row.plaintext !== null && (typeof row.plaintext !== 'string'
      || Buffer.byteLength(row.plaintext, 'utf8') > MAX_MESSAGE_BYTES)) {
      throw error('復号済み本文の形式または長さが不正です');
    }
    if (target && !hasText(row.plaintext)) throw error('報告対象の復号済み本文は必須です');
    // A reporter may be unable to decrypt an older key version. Keep the
    // canonical position and say unavailable rather than fabricating context.
    if (row.plaintext === null) return { ...result, content: null, source: 'unavailable' };
    return { ...result, content: row.plaintext, source: 'reporter' };
  });
  if (!rows.at(-1)?.target || rows.filter(row => row.target).length !== 1) {
    throw error('報告対象メッセージが変更されました', 409);
  }
  if (Buffer.byteLength(JSON.stringify(rows), 'utf8') > MAX_EVIDENCE_BYTES) throw error('提出する証拠が大きすぎます', 413);
  return rows;
}

// Historical reviews used an unsanitized raw DM snapshot. Do not expose raw
// envelopes, keys, or unrelated messages; the existing database is not edited.
function historicalRow(message) {
  const meta = metadata(message);
  return {
    ...meta,
    content: !meta.deleted && !meta.encrypted ? text(message) || null : null,
    source: meta.deleted ? 'deleted' : meta.encrypted ? 'unavailable' : 'server',
  };
}

function sanitizeSnapshot(snapshot, targetKind) {
  if (!snapshot || typeof snapshot !== 'object') return;
  if (targetKind === 'dm_message') {
    if (snapshot.message) snapshot.message = historicalRow(snapshot.message);
    if (snapshot.dm) delete snapshot.dm.recentMessages;
    // Only new, normalized evidence contains authorized scoped context.
  } else if (targetKind === 'dm' && Array.isArray(snapshot.dm?.recentMessages)) {
    snapshot.dm.recentMessages = snapshot.dm.recentMessages.map(historicalRow);
  }
}

module.exports = {
  PREVIOUS_COUNT, MAX_EVIDENCE_BYTES, error, metadata, previewRow,
  assertReportableTarget, validateEvidence, historicalRow, sanitizeSnapshot,
};
