'use strict';

const { canOperateImposter } = require('../services/ImposterService');

const SCHEDULED_ORIGIN_KINDS = new Set(['remembered', 'imposter', 'app']);

// 予約投稿の委譲元。予約した本人（委譲した側）と委譲の種類を残し、発行時に再検証する。
function normalizeScheduledOrigin(value) {
  if (typeof value === 'string') {
    try {
      return normalizeScheduledOrigin(JSON.parse(value));
    } catch (_) {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const byUserId = Number(value.byUserId ?? value.by_user_id);
  if (!Number.isInteger(byUserId) || byUserId <= 0) return null;
  const kind = String(value.kind || '');
  if (!kind) return null;
  const origin = { byUserId, kind };
  if (!SCHEDULED_ORIGIN_KINDS.has(kind)) return origin;
  const sessionHash = value.sessionHash ?? value.session_hash;
  if (typeof sessionHash === 'string' && sessionHash) origin.sessionHash = sessionHash;
  const appId = value.appId ?? value.app_id;
  if (typeof appId === 'string' && appId) origin.appId = appId;
  return origin;
}

function scheduledOriginError(message) {
  const error = new Error(message);
  error.statusCode = 403;
  throw error;
}

// 発行直前に委譲が今も有効かを確かめる。委譲元がなければ本人分として通す。
// 失効していたら公開せず、予約は残す（他の発行前検証と同じ扱い）。
async function assertScheduledOriginStillValid(db, post) {
  const raw = post?.scheduledOrigin ?? post?.scheduled_origin;
  if (raw == null) return;
  const origin = normalizeScheduledOrigin(raw);
  // 形が読めない委譲元は、本人分として通さず公開しない。
  if (!origin) scheduledOriginError('投稿の委譲が確認できません');
  const authorId = Number(post.userId ?? post.user_id);
  if (origin.kind === 'remembered') {
    if (!origin.sessionHash || typeof db.getSessionByToken !== 'function') {
      scheduledOriginError('投稿の委譲が確認できません');
    }
    const session = await db.getSessionByToken(origin.sessionHash);
    if (!session || Number(session.userId ?? session.user_id) !== authorId) {
      scheduledOriginError('投稿の委譲が失効しています');
    }
    return;
  }
  if (origin.kind === 'imposter') {
    const author = typeof db.getUserById === 'function'
      ? await db.getUserById(authorId, { fresh: true }).catch(() => null)
      : null;
    if (!author || !canOperateImposter(author, origin.byUserId)) {
      scheduledOriginError('投稿の委譲が失効しています');
    }
    return;
  }
  // kind=app の再検証はメモ5側で実装する。未対応の間は公開しない。
  scheduledOriginError('投稿の委譲が確認できません');
}

module.exports = { normalizeScheduledOrigin, assertScheduledOriginStillValid, SCHEDULED_ORIGIN_KINDS };
