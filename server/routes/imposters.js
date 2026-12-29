'use strict';

const api = require('../utils/ApiRegistry');
const config = require('../config');
const { requireAuth, requireAuthAllowFrozen } = require('../middleware/auth');
const { hasAppScope } = require('../utils/appScope');
const { attachGroupBadgesToUsers, serializeUserBrief, invalidateUserBriefCache } = require('../utils/serialize');
const timelineCacheManager = require('../utils/TimelineCacheManager');
const { getPublicUrl } = require('../utils/nyaitterAddress');
const SessionManager = require('../services/auth/SessionManager');
const {
  IMPOSTER_ROLES,
  normalizeUserId,
  normalizeRole,
  getImposterMetadata,
  getImposterRole,
  isImposter,
  canManageImposter,
  toImposterSettings,
  listOwnedImposters,
  listAccessibleImposters,
} = require('../services/ImposterService');

const router = api.createRouter({
  tag: 'imposters',
  basePath: '/imposters',
  description: 'インポスターAPI',
});

const { createKeyedLock } = require('../utils/keyedLock');
const { createRateLimiter } = require('../middleware/rateLimit');
const imposterCreateLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const imposterMemberAddLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const imposterMemberRemoveLimiter = createRateLimiter(config.rateLimit.profileUpdate);
const { runUserSettingsSerialized } = require('../utils/userSettingsLock');
const runImposterCreateSerialized = createKeyedLock();

function getDbAdapter(req) {
  return req.app.locals.dbAdapter;
}

async function deleteStoredAttachments(storage, keys) {
  if (!storage || !Array.isArray(keys) || keys.length === 0) return;
  try {
    if (typeof storage.deleteMany === 'function') await storage.deleteMany(keys);
    else if (typeof storage.delete === 'function') await Promise.all(keys.map((key) => storage.delete(key)));
  } catch (error) {
    console.warn('[imposters] attachment deletion failed:', error.message);
  }
}

// ログイン済み端末のセッションに加え、imposters:manage を許可された連携アプリの
// トークンでもインポスターを管理できる。Bot トークンは使えない。
function requireImposterManagement(req, res, next) {
  if (req.user?.tokenType === 'session' && req.user?.sessionTokenHash) {
    return next();
  }
  if (req.user?.tokenType === 'app') {
    if (hasAppScope(req.user, ['imposters:manage'])) return next();
    return res.status(403).json({
      error: 'Insufficient scope',
      message: 'このアプリには必要な権限が許可されていません。',
    });
  }
  return res.status(403).json({ error: 'ログイン済み端末のセッションが必要です。' });
}

function serializeImposter(user, operatorId, publicUrl) {
  const metadata = getImposterMetadata(user);
  return {
    ...serializeUserBrief(user, publicUrl),
    imposter: {
      is_imposter: true,
      role: getImposterRole(user, operatorId),
      member_count: metadata?.members.length || 0,
      members: metadata?.members || [],
    },
  };
}

async function getManageableImposter(req, imposterId) {
  const db = getDbAdapter(req);
  const imposter = await db.getUserById(imposterId);
  if (!imposter || !isImposter(imposter)) return { db, imposter: null };
  // インポスターとして切り替えたセッションは操作者のロールを持たないため、
  // メンバー管理は操作者自身のアカウントからだけ行える。
  const operator = req.user?.visibilityUser || await db.getUserById(req.user.id).catch(() => null);
  if (!operator || isImposter(operator)) return { db, imposter: null };
  if (!canManageImposter(imposter, req.user.id)) return { db, imposter: null };
  return { db, imposter };
}

router.get({
  path: '/',
  summary: 'アクセス可能なインポスター一覧の取得',
  auth: 'required',
}, requireAuthAllowFrozen, requireImposterManagement, async (req, res) => {
  const db = getDbAdapter(req);
  try {
    const imposters = await listAccessibleImposters(db, req.user.id);
    await attachGroupBadgesToUsers(db, imposters);
    res.json({
      imposters: imposters.map((imposter) => serializeImposter(
        imposter,
        req.user.id,
        getPublicUrl(req),
      )),
      limit: config.limits.impostersPerParent,
      member_limit: config.limits.imposterMembersPerImposter,
    });
  } catch (error) {
    console.error('[imposters] list error:', error);
    res.status(500).json({ error: 'インポスター一覧の取得に失敗しました。' });
  }
});

router.post({
  path: '/',
  summary: '新規インポスターの作成',
  auth: 'required',
}, requireAuth, requireImposterManagement, imposterCreateLimiter, async (req, res) => {
  const db = getDbAdapter(req);
  const knownParent = req.user?.visibilityUser;
  const parent = knownParent && Number(knownParent.id) === Number(req.user.id)
    ? knownParent
    : await db.getUserById(req.user.id);
  if (!parent || isImposter(parent)) {
    return res.status(403).json({ error: 'インポスターから新しいインポスターを作成することはできません。' });
  }

  const name = String(req.body?.name || '').trim();
  if (!name || name.length > config.limits.userNameLength.max) {
    return res.status(400).json({ error: 'インポスター名の長さが正しくありません。' });
  }

  try {
    // 件数確認から作成までを親単位で直列化し、同時作成で上限を超えないようにする。
    const outcome = await runImposterCreateSerialized(String(parent.id), async () => {
      const owned = await listOwnedImposters(db, parent.id);
      if (owned.length >= config.limits.impostersPerParent) {
        return { limited: true };
      }
      const created = await db.createUser({
        name,
        auth_provider: 'imposter',
        settings: {
          imposter: toImposterSettings(parent.id),
        },
      });
      return { imposter: created };
    });
    if (outcome.limited) {
      return res.status(409).json({ error: `インポスターは最大${config.limits.impostersPerParent}件まで作成できます。` });
    }
    const imposter = outcome.imposter;
    await attachGroupBadgesToUsers(db, [imposter]);
    res.status(201).json({
      imposter: serializeImposter(imposter, parent.id, getPublicUrl(req)),
    });
  } catch (error) {
    console.error('[imposters] create error:', error);
    res.status(500).json({ error: 'インポスターの作成に失敗しました。' });
  }
});

router.post({
  path: '/:imposterId/members',
  summary: 'インポスターに共同運用メンバーを追加',
  auth: 'required',
}, requireAuth, requireImposterManagement, imposterMemberAddLimiter, async (req, res) => {
  const imposterId = normalizeUserId(req.params.imposterId);
  const memberId = normalizeUserId(req.body?.user_id);
  if (!imposterId || !memberId) {
    return res.status(400).json({ error: 'インポスターIDと共同運用者IDが必要です。' });
  }
  if (req.body?.role !== undefined && !IMPOSTER_ROLES.has(req.body.role)) {
    return res.status(400).json({ error: '共同運用者のロールが正しくありません。' });
  }

  try {
    // 読み取りから書き戻しまでをインポスター単位で直列化し、同時更新で
    // 削除済みメンバーが復活したり上限を超えたりしないようにする。
    // PUT /me と同じロックを共有する。
    await runUserSettingsSerialized(String(imposterId), async () => {
      const { db, imposter } = await getManageableImposter(req, imposterId);
      if (!imposter) return res.status(403).json({ error: 'インポスターの管理権限がありません。' });
      const metadata = getImposterMetadata(imposter);
      if (memberId === metadata.parent_id || memberId === imposter.id) {
        return res.status(400).json({ error: '親IDまたはインポスター自身を共同運用者に追加することはできません。' });
      }
      const alreadyMember = metadata.members.some((entry) => entry.user_id === memberId);
      if (!alreadyMember && metadata.members.length >= config.limits.imposterMembersPerImposter) {
        return res.status(409).json({ error: `共同運用者は最大${config.limits.imposterMembersPerImposter}人まで追加できます。` });
      }
      const member = await db.getUserById(memberId);
      if (!member) return res.status(404).json({ error: '共同運用者が見つかりません。' });
      if (isImposter(member)) {
        return res.status(400).json({ error: 'インポスターアカウントを共同運用者に追加することはできません。' });
      }

      const existingEntry = metadata.members.find((entry) => entry.user_id === memberId);
      const members = metadata.members.filter((entry) => entry.user_id !== memberId);
      // ロール未指定の再追加では既存のロールを保ち、降格させない。
      members.push({
        user_id: memberId,
        role: req.body?.role === undefined
          ? normalizeRole(existingEntry?.role)
          : normalizeRole(req.body.role),
      });
      const updated = await db.updateUserProfile(imposter.id, {
        settings: {
          ...(imposter.settings || {}),
          imposter: toImposterSettings(metadata.parent_id, members),
        },
      });
      await attachGroupBadgesToUsers(db, [updated]);
      res.json({ imposter: serializeImposter(updated, req.user.id, getPublicUrl(req)) });
    });
  } catch (error) {
    console.error('[imposters] add member error:', error);
    res.status(500).json({ error: '共同運用者の追加に失敗しました。' });
  }
});

router.patch({
  path: '/:imposterId/members/:memberId',
  summary: 'インポスターの共同運用メンバーのロール変更',
  auth: 'required',
}, requireAuth, requireImposterManagement, async (req, res) => {
  const imposterId = normalizeUserId(req.params.imposterId);
  const memberId = normalizeUserId(req.params.memberId);
  if (!imposterId || !memberId) {
    return res.status(400).json({ error: 'インポスターIDと共同運用者IDが必要です。' });
  }
  if (!IMPOSTER_ROLES.has(req.body?.role)) {
    return res.status(400).json({ error: '共同運用者のロールが正しくありません。' });
  }

  try {
    await runUserSettingsSerialized(String(imposterId), async () => {
      const { db, imposter } = await getManageableImposter(req, imposterId);
      if (!imposter) return res.status(403).json({ error: 'インポスターの管理権限がありません。' });
      const metadata = getImposterMetadata(imposter);
      const target = metadata.members.find((entry) => entry.user_id === memberId);
      if (!target) return res.status(404).json({ error: '共同運用者が見つかりません。' });

      const members = metadata.members.map((entry) => {
        if (entry.user_id !== memberId) return entry;
        return { ...entry, role: normalizeRole(req.body?.role) };
      });
      const updated = await db.updateUserProfile(imposter.id, {
        settings: {
          ...(imposter.settings || {}),
          imposter: toImposterSettings(metadata.parent_id, members),
        },
      });
      await attachGroupBadgesToUsers(db, [updated]);
      res.json({ imposter: serializeImposter(updated, req.user.id, getPublicUrl(req)) });
    });
  } catch (error) {
    console.error('[imposters] update member role error:', error);
    res.status(500).json({ error: '共同運用者のロール変更に失敗しました。' });
  }
});

router.delete({
  path: '/:imposterId/members/:memberId',
  summary: 'インポスターから共同運用メンバーを削除',
  auth: 'required',
}, requireAuthAllowFrozen, requireImposterManagement, imposterMemberRemoveLimiter, async (req, res) => {
  const imposterId = normalizeUserId(req.params.imposterId);
  const memberId = normalizeUserId(req.params.memberId);
  if (!imposterId || !memberId) {
    return res.status(400).json({ error: 'インポスターIDと共同運用者IDが必要です。' });
  }

  try {
    await runUserSettingsSerialized(String(imposterId), async () => {
      const { db, imposter } = await getManageableImposter(req, imposterId);
      if (!imposter) return res.status(403).json({ error: 'インポスターの管理権限がありません。' });
      const metadata = getImposterMetadata(imposter);
      const wasMember = metadata.members.some((entry) => entry.user_id === memberId);
      const members = metadata.members.filter((entry) => entry.user_id !== memberId);
      const updated = await db.updateUserProfile(imposter.id, {
        settings: {
          ...(imposter.settings || {}),
          imposter: toImposterSettings(metadata.parent_id, members),
        },
      });
      if (wasMember) {
        // 切り替え済みセッションはインポスター自身のものなので、メンバーを
        // 外しただけでは残る。残りの操作者は切り替え直せば戻れる。
        req.app.locals.realtime?.closeUser?.(imposter.id, 1012, 'Imposter member removed');
        await db.invalidateAllSessions(imposter.id);
        SessionManager.notifySessionsInvalidated();
      }
      await attachGroupBadgesToUsers(db, [updated]);
      res.json({ imposter: serializeImposter(updated, req.user.id, getPublicUrl(req)) });
    });
  } catch (error) {
    console.error('[imposters] delete member error:', error);
    res.status(500).json({ error: '共同運用者の削除に失敗しました。' });
  }
});

router.delete({
  path: '/:imposterId',
  summary: 'インポスターの削除',
  auth: 'required',
}, requireAuthAllowFrozen, requireImposterManagement, async (req, res) => {
  const imposterId = normalizeUserId(req.params.imposterId);
  if (!imposterId) return res.status(400).json({ error: 'インポスターIDが必要です。' });

  const db = getDbAdapter(req);
  let deletionStarted = false;
  try {
    await runUserSettingsSerialized(String(imposterId), async () => {
      const { imposter } = await getManageableImposter(req, imposterId);
      if (!imposter) return res.status(403).json({ error: 'インポスターの削除権限がありません。' });

      const metadata = getImposterMetadata(imposter);
      if (metadata.parent_id !== normalizeUserId(req.user.id)) {
        return res.status(403).json({ error: 'インポスターの削除は親アカウントのみ実行できます。' });
      }

      deletionStarted = Boolean(await db.beginAccountOperation(imposter.id, 'deleting'));
      if (!deletionStarted) return res.status(409).json({ error: 'インポスターは別のアカウント操作中です。しばらく待って再試行してください。' });
      const attachmentKeys = db.attachmentCleanup ? [] : await db.getAccountAttachmentKeys(imposter.id);
      req.app.locals.realtime?.closeUser?.(imposter.id, 1012, 'Imposter account deletion');
      await db.invalidateAllSessions(imposter.id);
      SessionManager.notifySessionsInvalidated();
      const deleted = await db.deleteAccount(imposter.id);
      if (!deleted) throw new Error('Imposter account deletion did not complete');
      invalidateUserBriefCache(imposter.id);
      timelineCacheManager.clear();
      await deleteStoredAttachments(req.app.locals.storageAdapter, attachmentKeys);
      res.json({ success: true });
    });
  } catch (error) {
    console.error('[imposters] delete error:', error);
    if (deletionStarted) {
      await db.finishAccountOperation(imposterId, 'deleting').catch(() => {});
    }
    res.status(500).json({ error: 'インポスターの削除に失敗しました。' });
  }
});

module.exports = router;
