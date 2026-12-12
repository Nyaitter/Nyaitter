'use strict';

const { canOperateImposter } = require('../services/ImposterService');

const SCHEDULED_ORIGIN_KINDS = new Set(['app', 'bot', 'remembered', 'imposter']);

// 予約投稿の委譲元は一つの形にまとめる。予約した本人（委譲した側）と
// 委譲の種類を残し、発行時に再検証する。app / bot では投稿者本人が
// 委譲元の利用者なので byUserId は省略できる。連携アプリ経由で
// post_as_user を併用した分は postAsUser の中へ二重に記録する。
function normalizeScheduledOrigin(value) {
  if (typeof value === 'string') {
    try {
      return normalizeScheduledOrigin(JSON.parse(value));
    } catch (_) {
      return null;
    }
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const kind = String(value.kind || '');
  if (!kind) return null;
  const origin = { kind };
  const byUserId = Number(value.byUserId ?? value.by_user_id);
  if (Number.isInteger(byUserId) && byUserId > 0) origin.byUserId = byUserId;
  // 未知の種別は形だけ残し、発行時に弾く。記録時に落とすと本人分として通ってしまう。
  if (!SCHEDULED_ORIGIN_KINDS.has(kind)) return origin;
  if (kind === 'app') {
    const appId = value.appId ?? value.app_id;
    if (typeof appId === 'string' && appId) origin.appId = appId;
    const appTokenHash = value.appTokenHash ?? value.app_token_hash;
    if (typeof appTokenHash === 'string' && appTokenHash) origin.appTokenHash = appTokenHash;
  } else if (kind === 'bot') {
    const botTokenId = value.botTokenId ?? value.bot_token_id;
    if (typeof botTokenId === 'string' && botTokenId) origin.botTokenId = botTokenId;
  } else if (kind === 'remembered') {
    const sessionHash = value.sessionHash ?? value.session_hash;
    if (typeof sessionHash === 'string' && sessionHash) origin.sessionHash = sessionHash;
  }
  const postAsUser = value.postAsUser ?? value.post_as_user;
  if (postAsUser != null) {
    const normalized = normalizePostAsUserOrigin(postAsUser);
    origin.postAsUser = normalized ?? { kind: String(postAsUser.kind || '') };
  }
  return origin;
}

// post_as_user の委譲元。remembered / imposter のどちらかで、委譲した本人は必須。
function normalizePostAsUserOrigin(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const kind = String(value.kind || '');
  if (kind !== 'remembered' && kind !== 'imposter') return null;
  const byUserId = Number(value.byUserId ?? value.by_user_id);
  if (!Number.isInteger(byUserId) || byUserId <= 0) return null;
  const origin = { byUserId, kind };
  if (kind === 'remembered') {
    const sessionHash = value.sessionHash ?? value.session_hash;
    if (typeof sessionHash === 'string' && sessionHash) origin.sessionHash = sessionHash;
  }
  return origin;
}

function scheduledOriginError(message) {
  const error = new Error(message);
  error.statusCode = 403;
  throw error;
}

// 一つの委譲が今も有効かを確かめる。委譲の種類ごとに確認する相手が違う。
async function assertOriginDelegationValid(db, origin, authorId) {
  if (origin.kind === 'app') {
    const record = typeof db.getAuthorizedAppByUserAndAppToken === 'function'
      ? await db.getAuthorizedAppByUserAndAppToken(
        authorId,
        String(origin.appId ?? ''),
        String(origin.appTokenHash ?? ''),
      )
      : null;
    const scopes = Array.isArray(record?.scopes) ? record.scopes : [];
    if (!record || !(scopes.includes('posts:write') || scopes.includes('write:posts'))) {
      scheduledOriginError('連携アプリの許可が取り消されたため公開できません');
    }
    return;
  }
  if (origin.kind === 'bot') {
    const record = typeof db.getBotTokenById === 'function'
      ? await db.getBotTokenById(String(origin.botTokenId ?? ''))
      : null;
    if (!record || Number(record.userId) !== authorId) {
      scheduledOriginError('Botトークンが失効したため公開できません');
    }
    return;
  }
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
  // 未知の種別は発行時に弾く。
  scheduledOriginError('投稿の委譲が確認できません');
}

// 発行直前に委譲が今も有効かを確かめる。委譲元がなければ本人分として通す。
// 失効していたら公開せず、予約は残す（他の発行前検証と同じ扱い）。
// 併用した委譲は両方を確かめる。片方でも失効していたら公開しない。
async function assertScheduledOriginStillValid(db, post) {
  const raw = post?.scheduledOrigin ?? post?.scheduled_origin;
  if (raw == null) return;
  const origin = normalizeScheduledOrigin(raw);
  // 形が読めない委譲元は、本人分として通さず公開しない。
  if (!origin) scheduledOriginError('投稿の委譲が確認できません');
  const authorId = Number(post.userId ?? post.user_id);
  await assertOriginDelegationValid(db, origin, authorId);
  if (origin.postAsUser) await assertOriginDelegationValid(db, origin.postAsUser, authorId);
}

module.exports = { normalizeScheduledOrigin, assertScheduledOriginStillValid, SCHEDULED_ORIGIN_KINDS };
