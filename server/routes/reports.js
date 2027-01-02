const api = require('../utils/ApiRegistry');
const { requireAuth, requireAuthAllowFrozen } = require('../middleware/auth');
const { createRateLimiter } = require('../middleware/rateLimit');
const config = require('../config');
const { resolveUserIdValue } = require('../utils/nyaitterAddress');
const { createPostVisibilityContext, canViewPostWithContext } = require('../utils/postVisibility');
const { REPORT_TARGET_KINDS } = require('../services/ModerationReportService');
const { hasDmKeyAccess } = require('../utils/dmKeyProof');
const { sanitizeSnapshot } = require('../services/DmReportEvidence');

const router = api.createRouter({
  tag: 'reports',
  basePath: '/reports',
  description: '通報およびモデレーション審査 API',
});

// Review responses can now contain private decrypted message evidence. Neither
// previews nor moderator responses may be retained in shared/browser caches.
router.use((req, res, next) => { res.set('Cache-Control', 'no-store, private'); next(); });

const reportRateLimiter = createRateLimiter(config.rateLimit.reportCreate);
const reportActionLimiter = createRateLimiter(config.rateLimit.reportAction);

router.post({path:'/:id/trust-retract',summary:'報告による利用状態への影響を取消',auth:'admin'},requireAuth,requireAdmin,reportActionLimiter,async(req,res)=>{
  const reportId=Number(req.params.id); const {userId,targetKind,targetId,reporterId,reason}=req.body || {};
  const validId=id=>typeof id==='number' && Number.isSafeInteger(id) && id>0;
  const isDmTarget=targetKind==='dm' || targetKind==='dm_message';
  const validTargetId=isDmTarget
    ? (typeof targetId==='string' && targetId.length>0 && targetId.length<=260)
    : (targetId==null || validId(targetId));
  if (!Number.isSafeInteger(reportId) || reportId<=0 || [userId,reporterId].some(id=>id!=null && !validId(id))
    || !validTargetId || (targetKind!=null && !REPORT_TARGET_KINDS.has(targetKind))
    || String(reason || '').trim().length<10) return res.status(400).json({error:'報告と取消理由を指定してください'});
  const moderationService = getModerationService(req);
  if (moderationService) {
    const targetReport = await moderationService.getReportById(reportId).catch(() => null);
    if (targetReport?.targetSnapshot?.post?.groupId != null) return res.status(403).json({error:'このリクエストを対応する権限がありません'});
  }
  try {
    const db=req.app.locals.dbAdapter;
    await require('../services/ModLogService').operation(db, 'admin', req.user.id, 'report_trust_processing', 'report', reportId, async () => {
      await require('../services/ReputationService').retractReportTrust(db,{reportId,userId:userId ?? undefined,targetKind,targetId:targetId ?? undefined,reporterId:reporterId ?? undefined,adminId:req.user.id,reason});
      return true;
    }, 'failure');
    return res.json({success:true});
  } catch(error) { console.error('[reports] trust retraction:',error.message); return res.status([400,404,409].includes(error.statusCode)?error.statusCode:500).json({error:'影響を取り消せませんでした'}); }
});

function getModerationService(req) {
  return req.app.locals.moderationReportService || null;
}

function requireReportHandlerSession(req, res, next) {
  if (req.user?.tokenType !== 'session') {
    return res.status(403).json({ error: 'この操作にはログイン済み端末のセッションが必要です。' });
  }
  return next();
}

function requireAdmin(req, res, next) {
  if (!req.user || req.user.role !== 'admin' && !req.user.admin) {
    return res.status(403).json({ error: '管理者権限が必要です。' });
  }
  return next();
}

function serializeReportBrief(report, reporterId = null) {
  if (!report) return null;
  return {
    id: Number(report.id),
    status: report.status,
    assignment_type: report.assignmentType,
    reporter_id: reporterId ?? report.reporterUserId ?? report.reporterId ?? null,
    target_kind: report.targetKind ?? null,
    target_id: report.targetId ?? null,
    group_id: report.targetSnapshot?.post?.groupId ?? null,
    assigned_at: report.assignedAt || null,
    created_at: report.createdAt || null,
  };
}

function isSiteAdmin(user) {
  return Boolean(user && (user.role === 'admin' || user.admin));
}

// 過去のスナップショットに残る検索除外状態と凍結理由は、サイト管理者以外へは出さない。
// 新規作成分は snapshotUser がそもそも含めないため、ここは過去分の表示時対応。
function stripSnapshotUserSecrets(value) {
  if (Array.isArray(value)) {
    for (const entry of value) stripSnapshotUserSecrets(entry);
    return;
  }
  if (!value || typeof value !== 'object') return;
  delete value.shadow;
  delete value.freeze;
  for (const entry of Object.values(value)) stripSnapshotUserSecrets(entry);
}

function cloneSnapshot(value) {
  try {
    return structuredClone(value);
  } catch (_) {
    try {
      return JSON.parse(JSON.stringify(value));
    } catch (_) {
      return {};
    }
  }
}

// グループ内の報告は担当のモデレーターだけが扱える。それ以外の報告は管理者と担当者が扱える。
async function loadReportForHandler(req, res) {
  const service = getModerationService(req);
  if (!service) {
    res.status(503).json({ error: 'Moderation service is unavailable' });
    return null;
  }
  const reportId = /^\d+$/.test(String(req.params.id ?? '')) ? Number(req.params.id) : NaN;
  if (!Number.isInteger(reportId) || reportId < 1) {
    res.status(400).json({ error: '通報IDが不正です' });
    return null;
  }
  const report = await service.getReportById(reportId);
  if (!report) {
    res.status(404).json({ error: '通報が見つかりません' });
    return null;
  }
  const isAssignee = report.assignedAdminId != null && Number(report.assignedAdminId) === Number(req.user.id);
  const groupId = report.targetSnapshot?.post?.groupId;
  const allowed = groupId != null
    ? (isAssignee && await service.canHandleGroupReport(groupId, req.user.id))
    : isSiteAdmin(req.user);
  if (!allowed) {
    res.status(403).json({ error: 'このリクエストを対応する権限がありません' });
    return null;
  }
  return { service, report };
}

async function reportSnapshotsForViewer(db, reports, viewer, { includeDmEvidence = true } = {}) {
  const snapshots = reports.map((report) => {
    const source = report?.targetSnapshot || report?.target_snapshot || {};
    const { dmEvidence, ...withoutEvidence } = source;
    const snapshot = cloneSnapshot(includeDmEvidence ? source : withoutEvidence);
    sanitizeSnapshot(snapshot, report?.targetKind ?? report?.target_kind);
    return snapshot;
  });
  const relatedPostIds = new Set();
  for (const snapshot of snapshots) {
    const post = snapshot.post;
    if (post?.groupId == null) continue;
    for (const part of [post.reply_to_post, post.reposted_post]) {
      const id = Number(part?.id);
      if (Number.isSafeInteger(id) && id > 0) relatedPostIds.add(id);
    }
  }
  const visibleIds = new Set();
  if (relatedPostIds.size) {
    try {
      const posts = (await db.getPostsByIds([...relatedPostIds])).filter(Boolean);
      const visibility = await createPostVisibilityContext(db, posts, viewer.id, null, viewer.visibilityUser);
      for (const post of posts) {
        if (canViewPostWithContext(post, visibility)) visibleIds.add(Number(post.id));
      }
    } catch (error) {
      console.warn('[reports] related post visibility unavailable:', error.message);
    }
  }

  for (const snapshot of snapshots) {
    if (!isSiteAdmin(viewer)) stripSnapshotUserSecrets(snapshot);
    const post = snapshot.post;
    if (post?.groupId == null) continue;
    if ((post.reply_id != null || post.reply_to_post)
      && !visibleIds.has(Number(post.reply_to_post?.id))) {
      post.reply_id = null;
      post.reply_to_post = null;
    }
    if ((post.repost_to != null || post.reposted_post)
      && !visibleIds.has(Number(post.reposted_post?.id))) {
      post.repost_to = null;
      post.reposted_post = null;
    }
  }
  return snapshots;
}

function serializeReport(report, snapshot) {
  if (!report) return null;
  return {
    ...serializeReportBrief(report),
    reporter_id: report.reporterUserId ?? report.reporter_id ?? null,
    description: report.description || '',
    reports: Array.isArray(report.reports) ? report.reports : [{
      reporter_id: report.reporterUserId ?? report.reporter_id ?? null,
      description: report.description || '',
      created_at: report.createdAt || report.created_at || null,
    }],
    target_snapshot: snapshot,
    assigned_admin_id: report.assignedAdminId ?? report.assigned_admin_id ?? null,
    excluded_admin_ids: report.excludedAdminIds || report.excluded_admin_ids || [],
    resolution: report.resolution || null,
    resolved_at: report.resolvedAt || report.resolved_at || null,
  };
}

async function serializeReportsForHandler(req, reports, options) {
  const snapshots = await reportSnapshotsForViewer(req.app.locals.dbAdapter, reports, req.user, options);
  return reports.map((report, index) => serializeReport(report, snapshots[index]));
}

async function mutationReportForHandler(req, report) {
  if (!report) return report;
  const [snapshot] = await reportSnapshotsForViewer(req.app.locals.dbAdapter, [report], req.user);
  const result = { ...report, targetSnapshot: snapshot };
  if (Object.hasOwn(result, 'target_snapshot')) result.target_snapshot = snapshot;
  return result;
}

const dmReportPreviewLimiter = createRateLimiter({ category: 'dmReportPreview', max: 30, windowMs: 60000 });

async function requireDmReportKeyAccess(req, res, next) {
  try {
    if (await hasDmKeyAccess(req.app.locals.dbAdapter, req.user)) return next();
    return res.status(403).json({ error: 'キーコードの入力が必要です', code: 'dm-key-proof-required' });
  } catch (_) {
    return res.status(500).json({ error: 'キーコードの状態を取得できませんでした' });
  }
}

function validDmMessageTargetId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}:[A-Za-z0-9_-]{1,128}$/.test(value)
    && value.length <= 256;
}

// Preview uses the same membership, visible-message and key-proof gates as
// the conversation. No write, no read-mark side effect, and no caching.
router.get({
  path: '/dm-message-context',
  summary: 'DMメッセージの報告対象と直前の最大10件を確認',
  auth: 'required',
}, requireAuthAllowFrozen, requireDmReportKeyAccess, dmReportPreviewLimiter, async (req, res) => {
  res.set('Cache-Control', 'no-store, private');
  const service = getModerationService(req);
  if (!service) return res.status(503).json({ error: 'Moderation service is unavailable' });
  const targetId = req.query.target_id;
  if (!validDmMessageTargetId(targetId)) return res.status(400).json({ error: 'Invalid target_id' });
  try {
    const preview = await service.getDmMessageReportContext({ reporterUserId: req.user.id, targetId });
    return res.json(preview);
  } catch (error) {
    if (error.statusCode && error.statusCode < 500) return res.status(error.statusCode).json({ error: error.message });
    // Never print report body or ciphertext into the logs.
    return res.status(500).json({ error: '報告対象を取得できませんでした' });
  }
});

router.post({
  path: '/',
  summary: '不適切な投稿またはユーザーの通報・報告',
  auth: 'required',
}, requireAuthAllowFrozen, reportRateLimiter, async (req, res) => {
  const service = getModerationService(req);
  if (!service) return res.status(503).json({ error: 'Moderation service is unavailable' });

  const { target_kind, target_id, description, post_as_user_id, dm_message_evidence } = req.body || {};
  if (!REPORT_TARGET_KINDS.has(target_kind)) {
    return res.status(400).json({ error: 'target_kind must be post, user, dm, dm_message, hub_emoji_set or hub_theme' });
  }

  let parsedTargetId;
  if (target_kind === 'hub_emoji_set' || target_kind === 'hub_theme') {
    parsedTargetId = String(target_id ?? '').trim();
    if (!parsedTargetId || parsedTargetId.length > 40) {
      return res.status(400).json({ error: 'Invalid target_id' });
    }
  } else if (target_kind === 'dm_message' || target_kind === 'dm') {
    parsedTargetId = typeof target_id === 'string' ? target_id.trim() : '';
    const parts = target_kind === 'dm_message' ? parsedTargetId.split(':') : [parsedTargetId];
    if (parts.length !== (target_kind === 'dm_message' ? 2 : 1)
      || parsedTargetId.length > 256
      || parts.some((part) => !/^[A-Za-z0-9_-]{1,128}$/.test(part))) {
      return res.status(400).json({ error: 'Invalid target_id' });
    }
  } else {
    parsedTargetId = target_kind === 'user'
      ? await resolveUserIdValue(req.app.locals.dbAdapter, target_id)
      : (/^\d+$/.test(String(target_id ?? '').trim()) ? Number(target_id) : NaN);
    if (!Number.isInteger(parsedTargetId) || parsedTargetId <= 0) {
      return res.status(400).json({ error: 'Invalid target_id' });
    }
  }

  try {
    if (target_kind === 'dm_message' && !await hasDmKeyAccess(req.app.locals.dbAdapter, req.user)) {
      return res.status(403).json({ error: 'キーコードの入力が必要です', code: 'dm-key-proof-required' });
    }
    const report = await service.createReport({
      reporterUserId: req.user.id,
      targetKind: target_kind,
      targetId: parsedTargetId,
      description: typeof description === 'string' ? description.trim() : '',
      postAsUserId: post_as_user_id,
      dmMessageEvidence: target_kind === 'dm_message' ? dm_message_evidence : null,
    });
    return res.status(201).json({
      success: true,
      report: serializeReportBrief(report, req.user.id),
    });
  } catch (error) {
    if (error.statusCode && error.statusCode < 500) {
      return res.status(error.statusCode).json({ error: error.message });
    }
    if (target_kind !== 'dm_message') console.error('[reports] create error:', error);
    else console.error('[reports] DM message report create failed');
    return res.status(500).json({ error: '通報を送信できませんでした' });
  }
});

router.get({
  path: '/',
  summary: '通報一覧の取得',
  auth: 'admin',
}, requireAuth, requireAdmin, async (req, res) => {
  const service = getModerationService(req);
  if (!service) return res.status(503).json({ error: 'Moderation service is unavailable' });
  try {
    const status = req.query.status || 'assigned';
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const offset = parseInt(req.query.offset, 10) || 0;
    const targetKind = req.query.target_kind || req.query.targetKind || null;
    const groupId = req.query.group_id ?? req.query.groupId ?? null;
    const reports = await service.listReports({ status, limit, offset, adminId: req.user.id, targetKind, groupId });
    res.json({ reports: await serializeReportsForHandler(req, reports, { includeDmEvidence: false }) });
  } catch (error) {
    console.error('[reports] list error:', error);
    res.status(500).json({ error: '通報一覧の取得に失敗しました' });
  }
});

router.get({
  path: '/assigned',
  summary: '自分に割り当てられた通報一覧の取得',
  auth: 'required',
}, requireAuth, requireReportHandlerSession, async (req, res) => {
  const service = getModerationService(req);
  if (!service) return res.status(503).json({ error: 'Moderation service is unavailable' });
  try {
    const status = req.query.status || 'assigned';
    const limit = Math.min(parseInt(req.query.limit, 10) || 50, 100);
    const offset = parseInt(req.query.offset, 10) || 0;
    const targetKind = req.query.target_kind || req.query.targetKind || null;
    const groupId = req.query.group_id ?? req.query.groupId ?? null;
    const reports = await service.listReports({ status, limit, offset, adminId: req.user.id, targetKind, groupId });
    res.json({ reports: await serializeReportsForHandler(req, reports, { includeDmEvidence: false }) });
  } catch (error) {
    console.error('[reports] list assigned error:', error);
    res.status(500).json({ error: '割り当てられた通報一覧の取得に失敗しました' });
  }
});

router.get({
  path: '/assigned/summary',
  summary: '自分に割り当てられた通報の種別・グループ別件数集計',
  auth: 'required',
}, requireAuth, requireReportHandlerSession, async (req, res) => {
  const service = getModerationService(req);
  if (!service) return res.status(503).json({ error: 'Moderation service is unavailable' });
  try {
    const status = req.query.status || 'assigned';
    const summary = typeof service.getAssignedReportSummary === 'function'
      ? await service.getAssignedReportSummary({ adminId: req.user.id, status })
      : { total: 0, by_target_kind: {}, by_group: {} };
    res.json({ summary });
  } catch (error) {
    console.error('[reports] assigned summary error:', error);
    res.status(500).json({ error: '割り当てられた通報の集計取得に失敗しました' });
  }
});

router.get({
  path: '/summary',
  summary: '通報の種別・グループ別件数集計',
  auth: 'admin',
}, requireAuth, requireAdmin, async (req, res) => {
  const service = getModerationService(req);
  if (!service) return res.status(503).json({ error: 'Moderation service is unavailable' });
  try {
    const status = req.query.status || 'assigned';
    const summary = typeof service.getAssignedReportSummary === 'function'
      ? await service.getAssignedReportSummary({ adminId: req.user.id, status })
      : { total: 0, by_target_kind: {}, by_group: {} };
    res.json({ summary });
  } catch (error) {
    console.error('[reports] summary error:', error);
    res.status(500).json({ error: '通報の集計取得に失敗しました' });
  }
});

router.get({
  path: '/:id',
  summary: '通報詳細の取得',
  auth: 'required',
}, requireAuth, requireReportHandlerSession, async (req, res) => {
  try {
    const loaded = await loadReportForHandler(req, res);
    if (!loaded) return;
    const { service, report } = loaded;
    let targetState = null;
    if (typeof service.getTargetState === 'function') {
      targetState = await service.getTargetState(report);
    }
    const [serialized] = await serializeReportsForHandler(req, [report]);
    res.json({ report: { ...serialized, target_state: targetState } });
  } catch (error) {
    console.error('[reports] get error:', error);
    res.status(500).json({ error: '通報詳細の取得に失敗しました' });
  }
});

router.patch({
  path: '/:id',
  summary: '通報の審査ステータス更新・処置実行',
  auth: 'required',
}, requireAuth, requireReportHandlerSession, reportActionLimiter, async (req, res) => {
  try {
    const loaded = await loadReportForHandler(req, res);
    if (!loaded) return;
    const { service, report } = loaded;
    const { status, note, action } = req.body || {};
    const updated = await service.updateReportStatus(report.id, { status, note, action, moderatorId: req.user.id });

    res.json({ success: true, report: await mutationReportForHandler(req, updated) });
  } catch (error) {
    console.error('[reports] update error:', error);
    res.status(error.statusCode || 500).json({ error: (error.statusCode && error.statusCode < 500) ? error.message : '通報の更新に失敗しました' });
  }
});

router.post({
  path: '/:id/resolve',
  summary: '通報・申請の対応完了',
  auth: 'required',
}, requireAuth, requireReportHandlerSession, reportActionLimiter, async (req, res) => {
  try {
    const loaded = await loadReportForHandler(req, res);
    if (!loaded) return;
    const { service, report } = loaded;
    const reportId = report.id;

    let resolved = null;
    if (report.assignmentType === 'freeze_appeal') {
      const decision = req.body?.decision || (req.body?.action === 'approve' || req.body?.approved ? 'approved' : 'rejected');
      resolved = await service.resolveFreezeAppeal({ reportId, adminId: req.user.id, decision });
    } else if (report.assignmentType === 'verification_application') {
      const decision = req.body?.decision || (req.body?.action === 'approve' || req.body?.approved ? 'approved' : 'rejected');
      resolved = await service.resolveVerificationApplication({ reportId, adminId: req.user.id, decision });
    } else {
      const actions = req.body?.actions || req.body || {};
      resolved = await service.resolveReport({ reportId, adminId: req.user.id, actions });
    }

    res.json({ success: true, report: await mutationReportForHandler(req, resolved) });
  } catch (error) {
    console.error('[reports] resolve error:', error);
    res.status(error.statusCode || 500).json({ error: (error.statusCode && error.statusCode < 500) ? error.message : '通報の処理に失敗しました' });
  }
});

router.post({
  path: '/direct',
  summary: '直接モデレート',
  auth: 'required',
}, requireAuth, requireReportHandlerSession, reportActionLimiter, async (req, res) => {
  try {
    const service = getModerationService(req);
    if (!service) return res.status(503).json({ error: 'Moderation service is unavailable' });
    const postId = Number(req.body?.postId);
    const targetUserId = Number(req.body?.targetUserId);
    let resolved;
    if (Number.isSafeInteger(postId) && postId >= 1) {
      resolved = await service.moderatePostDirectly({
        adminId: req.user.id,
        postId,
        actions: req.body?.actions || {},
      });
    } else if (Number.isSafeInteger(targetUserId) && targetUserId >= 1) {
      resolved = await service.moderateUserDirectly({
        adminId: req.user.id,
        userId: targetUserId,
        actions: req.body?.actions || {},
      });
    } else {
      return res.status(400).json({ error: '対象を指定してください' });
    }
    const [serialized] = await serializeReportsForHandler(req, [resolved]);
    res.json({ success: true, report: serialized });
  } catch (error) {
    console.error('[reports] direct moderation error:', error);
    res.status(error.statusCode || 500).json({ error: (error.statusCode && error.statusCode < 500) ? error.message : 'モデレートに失敗しました' });
  }
});

router.post({
  path: '/:id/undo',
  summary: '対応済みリクエストの対応取り消し',
  auth: 'required',
}, requireAuth, requireReportHandlerSession, reportActionLimiter, async (req, res) => {
  try {
    const loaded = await loadReportForHandler(req, res);
    if (!loaded) return;
    const { service, report } = loaded;
    const updated = await service.undoResolution({ reportId: report.id, adminId: req.user.id });
    const [serialized] = await serializeReportsForHandler(req, [updated]);
    res.json({ success: true, report: { ...serialized, target_state: typeof service.getTargetState === 'function' ? await service.getTargetState(updated) : null } });
  } catch (error) {
    console.error('[reports] undo error:', error);
    res.status(error.statusCode || 500).json({ error: (error.statusCode && error.statusCode < 500) ? error.message : '対応の取り消しに失敗しました' });
  }
});

module.exports = router;
