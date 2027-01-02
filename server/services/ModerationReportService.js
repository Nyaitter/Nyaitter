const crypto = require('crypto');
const { createNotificationIfAllowed } = require('./NotificationDeliveryService');
const config = require('../config');
const modLog = require('./ModLogService');
const { normalizeMaskReason } = require('../utils/maskReason');
const { createKeyedLock } = require('../utils/keyedLock');
const { canViewPost } = require('../utils/postVisibility');
const { resolveGroupMembership, hasPermission } = require('./GroupService');
const dmEvidence = require('./DmReportEvidence');
const { findBlockedTargetIds } = require('../utils/blockRelationship');
const { findMutedTargetIds } = require('../utils/muteRelationship');

const REPORT_TARGET_KINDS = new Set(['user', 'post', 'dm', 'dm_message', 'hub_emoji_set', 'hub_theme']);
const STRING_TARGET_KINDS = new Set(['dm', 'dm_message', 'hub_emoji_set', 'hub_theme']);
const REPORT_DESCRIPTION_MAX_LENGTH = config.moderation?.descriptionMaxLength || 2000;
const REPORT_REASSIGN_AFTER_MS = config.moderation?.reassignAfterMs || (24 * 60 * 60 * 1000);
// 破壊的処理前の lease(claimed_at) が「作業中」と見なされる猶予。この間だけ再割り当てスイープが行を飛ばす。
const REPORT_CLAIM_STALE_AFTER_MS = config.moderation?.claimStaleAfterMs || (5 * 60 * 1000);
// 1件のリクエストへ相乗りできる報告の上限。理由は1件ごとに長さ上限まで
// スナップショットへ積まれるため、上限がないと1対象への報告だけで
// 行と一覧応答が際限なく膨らみ、追加のたびに全体を書き直すことになる。
const MAX_REPORT_ENTRIES = 100;

function assignmentNotificationMessage() {
  return '新しいリクエストが割り当てられました。';
}

function cloneJson(value, fallback = {}) {
  try {
    return JSON.parse(JSON.stringify(value ?? fallback));
  } catch (_) {
    return fallback;
  }
}

// 処分理由そのものは resolution へ残さない。取り消し時に現在の理由と
// 照合するため、理由のハッシュだけを残す。
function reasonDigest(value) {
  return crypto.createHash('sha256').update(String(value ?? '')).digest('hex');
}

function toSafeInteger(value, field, { minimum = 0 } = {}) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < minimum) {
    throw new Error(`${field} is invalid`);
  }
  return parsed;
}

function snapshotUser(user) {
  if (!user) return null;
  return {
    id: Number(user.id),
    name: user.name || '',
    scid: user.scid || null,
    handle: user.handle || null,
    handle_id: user.handle_id || null,
    icon_data: user.icon_data || null,
    verify: Boolean(user.verify),
    admin: Boolean(user.admin || user.role === 'admin'),
  };
}

function contentModerationNotificationMessage(applied) {
  if (applied.deletePost) {
    return '運営による審査の結果、あなたのポストを削除しました。';
  }
  if (applied.makePrivate && applied.maskPost) {
    return '運営による審査の結果、あなたのポストを限定公開にしワンクッションを付与しました。';
  }
  if (applied.makePrivate) {
    return '運営による審査の結果、あなたのポストを限定公開にしました。';
  }
  if (applied.maskPost) {
    return '運営による審査の結果、あなたのポストにワンクッションを付与しました。';
  }
  return '';
}

// 1件のリクエストに集まった報告の一覧。統合前に作られたリクエストは
// 行の報告者と理由から先頭の1件を組み立てる。
function reportEntriesOf(report) {
  const fromSnapshot = report?.targetSnapshot?.reports;
  if (Array.isArray(fromSnapshot) && fromSnapshot.length > 0) {
    return fromSnapshot
      .filter((entry) => entry && typeof entry === 'object')
      .map((entry) => ({
        reporter_id: Number(entry.reporter_id) || 0,
        description: typeof entry.description === 'string' ? entry.description : '',
        created_at: entry.created_at || null,
      }));
  }
  if (!report) return [];
  return [{
    reporter_id: Number(report.reporterUserId ?? report.reporterId ?? report.reporter_user_id) || 0,
    description: typeof report.description === 'string' ? report.description : '',
    created_at: report.createdAt || report.created_at || null,
  }];
}

function parseAttachments(attachments) {
  const parsed = typeof attachments === 'string'
    ? (() => { try { return JSON.parse(attachments); } catch (_) { return []; } })()
    : attachments;
  return Array.isArray(parsed) ? parsed : [];
}

function attachmentSourceKey(attachment) {
  if (!attachment || typeof attachment !== 'object') return null;
  if (typeof attachment.key === 'string' && attachment.key.length > 0) return attachment.key;
  // key を持たない旧形式では、アタッチメントId自体が保存キーになっている。
  if (typeof attachment.id === 'string' && attachment.id.includes('/')) return attachment.id;
  return null;
}

function safeCopyFileName(sourceKey, index) {
  const base = String(sourceKey || '').split('/').pop() || 'file';
  const safe = base.replace(/[^A-Za-z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, 100) || 'file';
  return `${index}-${safe}`;
}

class ModerationReportService {
  constructor({ dbAdapter, storageAdapter = null, now = () => new Date(), config: serviceConfig = null, realtime = null } = {}) {
    this.db = dbAdapter;
    this.storage = storageAdapter;
    dbAdapter?.attachmentCleanup?.useStorage?.(storageAdapter);
    this.realtime = realtime;
    this.now = now;
    this.descriptionMaxLength = serviceConfig?.descriptionMaxLength || config.moderation?.descriptionMaxLength || REPORT_DESCRIPTION_MAX_LENGTH;
    this.reassignAfterMs = serviceConfig?.reassignAfterMs || config.moderation?.reassignAfterMs || REPORT_REASSIGN_AFTER_MS;
    this.claimStaleAfterMs = serviceConfig?.claimStaleAfterMs || config.moderation?.claimStaleAfterMs || REPORT_CLAIM_STALE_AFTER_MS;
    this._runOpenEntrySerialized = createKeyedLock();
    this._runUndoSerialized = createKeyedLock();
  }

  // 同一ユーザーの未処理申立ては1件だけに保つため、存在確認と作成を
  // キー単位で直列化する（同時に投げられた申立てのすり抜け防止）。
  _withOpenEntryLock(key, fn) {
    return this._runOpenEntrySerialized(key, fn);
  }

  async createReport({ reporterUserId, reporterId: altReporterId, targetKind, targetId, description = '', dmMessageEvidence = null }) {
    const reporterId = toSafeInteger(reporterUserId ?? altReporterId, 'reporterUserId');
    const kind = String(targetKind || '');
    if (!REPORT_TARGET_KINDS.has(kind)) throw Object.assign(new Error('targetKind is invalid'), { statusCode: 400 });
    const id = STRING_TARGET_KINDS.has(kind)
      ? String(targetId ?? '').trim()
      : toSafeInteger(targetId, 'targetId', { minimum: kind === 'user' ? 0 : 1 });
    if (STRING_TARGET_KINDS.has(kind) && (!id || id.length > 256)) {
      throw Object.assign(new Error('targetId is invalid'), { statusCode: 400 });
    }

    const normalizedDescription = String(description || '').trim();
    if (normalizedDescription.length > this.descriptionMaxLength) {
      throw Object.assign(new Error(`description must be ${this.descriptionMaxLength} characters or less`), { statusCode: 400 });
    }

    if (kind === 'user' && reporterId === id) throw Object.assign(new Error('自分自身は報告できません'), { statusCode: 400 });

    // 存在確認から作成・相乗りまでを対象単位で直列化する。同時に届いた
    // 報告がそれぞれ新規リクエストを作ったり、相乗り同士で理由を
    // 上書きし合って消したりしないようにする。
    return this._withOpenEntryLock(`report:${kind}:${id}`, () => this._createReport({
      reporterId, kind, id, normalizedDescription, dmMessageEvidence,
    }));
  }

  async _createReport({ reporterId, kind, id, normalizedDescription, dmMessageEvidence }) {
    // 同じ対象への対応中の報告があれば新しいリクエストを作らず、
    // 理由を追加して1件にまとめる。
    const existing = typeof this.db.getOpenModerationReportByTarget === 'function'
      ? await this.db.getOpenModerationReportByTarget(kind, id)
      : null;
    // 通報者の閲覧権限は既存の報告へ相乗りする場合も毎回確認する。
    const dmTarget = kind === 'dm' || kind === 'dm_message'
      ? await this._loadDmReportTarget({ reporterUserId: reporterId, targetKind: kind, targetId: id })
      : null;
    let evidenceEntry = null;
    if (kind === 'dm_message') {
      const rows = dmEvidence.validateEvidence(dmTarget.recentMessagesSource, String(dmTarget.targetMessage.id), dmMessageEvidence);
      evidenceEntry = { reporter_id: reporterId, created_at: this.now().toISOString(), messages: rows };
    }
    if (kind === 'post') {
      // 見られないポストは、存在しないポストと同じ扱いにする。
      // 公開ポストは作者にブロックされていても報告できる。
      const post = await this.db.getPostById(id);
      if (!post && !existing) {
        throw Object.assign(new Error('報告対象のポストが見つかりません'), { statusCode: 404 });
      }
      if (post
        && !await canViewPost(this.db, post, reporterId)
        && !await canViewPost(this.db, post, null)) {
        throw Object.assign(new Error('報告対象のポストが見つかりません'), { statusCode: 404 });
      }
    }
    if (existing) {
      // 既存の報告へ相乗る場合も、自分の対象は報告できない。
      if (Number(existing.targetSnapshot?.subjectUser?.id) === reporterId) {
        throw new Error(kind === 'post' ? '自分のポストは報告できません' : '自分の対象は報告できません');
      }
      const preserved = await this._preserveReportAttachments(existing);
      const entries = reportEntriesOf(preserved);
      const duplicate = entries.some((entry) => entry.reporter_id === reporterId);
      const priorEvidence = Array.isArray(preserved.targetSnapshot?.dmEvidence) ? preserved.targetSnapshot.dmEvidence : [];
      if (duplicate && (!evidenceEntry || priorEvidence.some(entry => Number(entry.reporter_id) === reporterId))) return preserved;
      if (!duplicate && entries.length >= MAX_REPORT_ENTRIES) {
        if (evidenceEntry) throw dmEvidence.error('この報告への追加は上限に達しました', 409);
        // 上限を超えた分は理由を積まない。既存分が上限を超えて
        // 残っている場合は、この機会に上限まで切り詰めて保存し直す。
        if (entries.length > MAX_REPORT_ENTRIES
          && typeof this.db.updateModerationReportSnapshot === 'function') {
          const updated = await this.db.updateModerationReportSnapshot(preserved.id, {
            ...(preserved.targetSnapshot || {}),
            reports: entries.slice(0, MAX_REPORT_ENTRIES),
          });
          if (updated) return updated;
        }
        return preserved;
      }
      if (!duplicate) entries.push({
        reporter_id: reporterId,
        description: normalizedDescription,
        created_at: this.now().toISOString(),
      });
      if (typeof this.db.updateModerationReportSnapshot === 'function') {
        const targetSnapshot = { ...cloneJson(preserved.targetSnapshot, {}), reports: entries };
        if (evidenceEntry) {
          const previous = Array.isArray(targetSnapshot.dmEvidence) ? targetSnapshot.dmEvidence : [];
          const evidence = [...previous, evidenceEntry];
          if (Buffer.byteLength(JSON.stringify(evidence), 'utf8') > dmEvidence.MAX_EVIDENCE_BYTES) {
            throw dmEvidence.error('報告の証拠量が上限に達しました', 409);
          }
          targetSnapshot.dmEvidence = evidence;
          dmEvidence.sanitizeSnapshot(targetSnapshot, kind);
        }
        const updated = await this.db.updateModerationReportSnapshot(preserved.id, targetSnapshot);
        if (updated) return updated;
      }
      return preserved;
    }

    const createdAt = this.now().toISOString();
    const snapshot = await this._captureTargetSnapshot({
      reporterUserId: reporterId,
      targetKind: kind,
      targetId: id,
      dmTarget,
    });
    if (evidenceEntry) snapshot.dmEvidence = [evidenceEntry];
    snapshot.reports = [{
      reporter_id: reporterId,
      description: normalizedDescription,
      created_at: createdAt,
    }];
    const report = await this.db.createModerationReport({
      reporterUserId: reporterId,
      targetKind: kind,
      targetId: id,
      description: normalizedDescription,
      targetSnapshot: snapshot,
      createdAt,
    });
    const preserved = await this._preserveReportAttachments(report);
    return (await this._assignReport(preserved)) || preserved;
  }

  async createAutomodReport({ postId, description = '' }) {
    const id = toSafeInteger(postId, 'postId', { minimum: 1 });
    const normalizedDescription = String(description || '').trim();
    if (!normalizedDescription) throw new Error('description is required');
    if (normalizedDescription.length > this.descriptionMaxLength) {
      throw new Error(`description must be ${this.descriptionMaxLength} characters or less`);
    }
    // 利用者の報告と同じ対象キーで直列化し、同時作成で重複させない。
    return this._withOpenEntryLock(`report:post:${id}`, () => this._createAutomodReport(id, normalizedDescription));
  }

  async _createAutomodReport(id, normalizedDescription) {
    if (typeof this.db.getOpenModerationReportByTarget === 'function') {
      const existing = await this.db.getOpenModerationReportByTarget('post', id, { reporterUserId: 0 });
      if (existing) return this._preserveReportAttachments(existing);
    }
    const snapshot = await this._captureTargetSnapshot({ reporterUserId: 0, targetKind: 'post', targetId: id });
    snapshot.automod = true;
    const report = await this.db.createModerationReport({
      reporterUserId: 0,
      targetKind: 'post',
      targetId: id,
      description: normalizedDescription,
      targetSnapshot: snapshot,
      createdAt: this.now().toISOString(),
    });
    const preserved = await this._preserveReportAttachments(report);
    return (await this._assignReport(preserved)) || preserved;
  }

  async createFreezeAppeal({ userId, description = '' }) {
    const appellantId = toSafeInteger(userId, 'userId');
    const normalizedDescription = String(description || '').trim();
    if (!normalizedDescription) throw new Error('異議申し立ての説明を入力してください');
    if (normalizedDescription.length > this.descriptionMaxLength) {
      throw new Error(`description must be ${this.descriptionMaxLength} characters or less`);
    }

    return this._withOpenEntryLock(`freeze_appeal:${appellantId}`, async () => {
      const appellant = await this.db.getUserById(appellantId);
      if (!appellant || !appellant.freeze) throw new Error('凍結中のアカウントのみ異議申し立てできます');
      const existing = await this.db.getOpenModerationAppealByUserId(appellantId);
      if (existing) throw new Error('すでに確認中の異議申し立てがあります');

      let appeal;
      try {
        appeal = await this.db.createModerationReport({
          reporterUserId: appellantId,
          targetKind: 'user',
          targetId: appellantId,
          description: normalizedDescription,
          targetSnapshot: {
            subjectUser: snapshotUser(appellant),
            freezeReason: String(appellant.freeze),
          },
          assignmentType: 'freeze_appeal',
          createdAt: this.now().toISOString(),
        });
      } catch (error) {
        if (error?.code === '23505') throw new Error('すでに確認中の異議申し立てがあります');
        throw error;
      }
      return (await this._assignReport(appeal)) || appeal;
    });
  }

  async getFreezeAppealStatus(userId) {
    return this.db.getOpenModerationAppealByUserId(toSafeInteger(userId, 'userId'));
  }

  async createVerificationApplication({ userId }) {
    const applicantId = toSafeInteger(userId, 'userId');
    return this._withOpenEntryLock(`verification_application:${applicantId}`, async () => {
      const applicant = await this.db.getUserById(applicantId);
      if (!applicant) throw new Error('認証申請対象のユーザーが見つかりません');
      if (applicant.verify) throw new Error('このアカウントはすでに認証済みです');
      const existing = await this.db.getOpenModerationVerificationByUserId(applicantId);
      if (existing) throw new Error('すでに確認中の認証申請があります');

      let application;
      try {
        application = await this.db.createModerationReport({
          reporterUserId: applicantId,
          targetKind: 'user',
          targetId: applicantId,
          description: '',
          targetSnapshot: { subjectUser: snapshotUser(applicant) },
          assignmentType: 'verification_application',
          createdAt: this.now().toISOString(),
        });
      } catch (error) {
        if (error?.code === '23505') throw new Error('すでに確認中の認証申請があります');
        throw error;
      }
      return (await this._assignReport(application)) || application;
    });
  }

  async getVerificationApplicationStatus(userId) {
    return this.db.getOpenModerationVerificationByUserId(toSafeInteger(userId, 'userId'));
  }

  async getReportById(reportId) {
    const id = toSafeInteger(reportId, 'reportId', { minimum: 1 });
    const report = await this.db.getModerationReportById(id);
    if (report) report.reports = reportEntriesOf(report);
    return report;
  }

  async getTargetState(report) {
    if (!report || report.targetKind !== 'post') return null;
    const postId = Number(report.targetSnapshot?.post?.id ?? report.targetId);
    if (!Number.isSafeInteger(postId) || postId < 1) return null;
    const post = await this.db.getPostById(postId);
    if (!post) return { exists: false, mask: false, lock: false, mask_reason: null, age_rating: 0 };
    return {
      exists: true,
      mask: Boolean(post.mask),
      lock: Boolean(post.lock),
      mask_reason: typeof post.mask_reason === 'string'
        ? post.mask_reason
        : (typeof post.maskReason === 'string' ? post.maskReason : null),
      age_rating: Number(post.age_rating ?? post.ageRating ?? 0) || 0,
    };
  }

  // groupId: null は絞り込みなし、'' はグループ外への絞り込みとしてそのままアダプタへ渡す
  async listReports({ status = 'assigned', limit = 50, offset = 0, adminId = null, targetKind = null, groupId = null } = {}) {
    let reports;
    if (adminId != null && typeof this.db.listModerationReportsForAdmin === 'function') {
      reports = await this.db.listModerationReportsForAdmin(adminId, { status, limit, offset, targetKind, groupId });
    } else if (typeof this.db.listModerationReports === 'function') {
      reports = await this.db.listModerationReports({ status, limit, offset, targetKind, groupId });
    } else if (typeof this.db.getUnassignedModerationReports === 'function') {
      const unassigned = await this.db.getUnassignedModerationReports(limit + offset);
      reports = unassigned.slice(offset, offset + limit);
    } else {
      reports = [];
    }
    for (const report of reports) report.reports = reportEntriesOf(report);
    return reports;
  }

  async getAssignedReportSummary({ adminId = null, status = 'assigned' } = {}) {
    if (adminId != null && typeof this.db.getModerationReportSummaryForAdmin === 'function') {
      return this.db.getModerationReportSummaryForAdmin(adminId, { status });
    }
    return { total: 0, by_target_kind: {}, by_group: {} };
  }

  async updateReportStatus(reportId, { status, note, action, moderatorId } = {}) {
    const id = toSafeInteger(reportId, 'reportId', { minimum: 1 });
    const adminId = toSafeInteger(moderatorId, 'moderatorId');
    if (status === 'resolved' || status === 'closed') {
      const actions = {};
      if (action === 'delete_post') actions.deletePost = true;
      if (action === 'mask' || action === 'cushion') actions.maskPost = true;
      if (action === 'make_private' || action === 'privatize' || action === 'private') actions.makePrivate = true;
      if (action === 'freeze') actions.freeze = true;
      if (action === 'search_exclude') actions.searchExclude = true;
      if (note) actions.notice = note;
      return this.resolveReport({ reportId: id, adminId, actions });
    }
    if (typeof this.db.updateModerationReport === 'function') {
      const report = await this.getReportById(id);
      await this.assertHandlerQualified(report, adminId);
      return modLog.operation(this.db, 'admin', adminId, 'update_report_status', 'report', id, () => this.db.updateModerationReport(id, { status, note, updatedAt: this.now().toISOString() }), 'failure');
    }
    return this.getReportById(id);
  }

  // 報告画面でも通常のポスト描画で表示できる形で保持する。
  async _snapshotPost(post, author, depth = 0) {
    const authorId = Number(post.userId ?? post.user_id ?? post.userid);
    const attachments = cloneJson(parseAttachments(post.attachments), []);
    for (const attachment of attachments) {
      if (!attachment || typeof attachment !== 'object') continue;
      const sourceKey = attachmentSourceKey(attachment);
      if (sourceKey && !attachment.key) attachment.key = sourceKey;
    }
    const pollIds = [...new Set(attachments
      .filter((attachment) => attachment?.type === 'poll' && attachment.poll_id !== undefined)
      .map((attachment) => String(attachment.poll_id)))];
    if (pollIds.length > 0 && typeof this.db.getPollsByIds === 'function') {
      const polls = await this.db.getPollsByIds(pollIds, null).catch(() => null);
      for (const attachment of attachments) {
        if (attachment?.type === 'poll' && attachment.poll_id !== undefined) {
          attachment.poll = cloneJson(polls?.get?.(String(attachment.poll_id)) || null, null);
        }
      }
    }

    const groupId = post.groupId ?? post.group_id ?? null;
    let group = null;
    if (groupId && typeof this.db.getGroupById === 'function') {
      const found = await this.db.getGroupById(groupId).catch(() => null);
      if (found) {
        group = {
          id: String(found.id ?? groupId),
          name: found.name || '',
          icon_data: found.iconData ?? found.icon_data ?? null,
        };
      }
    }

    const replyTo = post.replyTo ?? post.reply_to ?? post.reply_id ?? null;
    let replyToPost = null;
    if (depth === 0 && replyTo != null) {
      const parent = await this.db.getPostById(replyTo).catch(() => null);
      if (parent) {
        const parentAuthor = await this.db.getUserById(Number(parent.userId ?? parent.user_id)).catch(() => null);
        replyToPost = { id: Number(parent.id), author: snapshotUser(parentAuthor) };
      }
    }

    const repostTo = post.repostTo ?? post.repost_to ?? null;
    let repostedPost = null;
    if (depth === 0 && repostTo != null) {
      const original = await this.db.getPostById(repostTo).catch(() => null);
      if (original) {
        const originalAuthor = await this.db.getUserById(Number(original.userId ?? original.user_id)).catch(() => null);
        repostedPost = await this._snapshotPost(original, originalAuthor, depth + 1);
      }
    }

    const createdAt = post.createdAt ?? post.created_at ?? null;
    const authorSnapshot = snapshotUser(author);
    return {
      id: Number(post.id),
      userId: authorId,
      userid: authorId,
      content: String(post.content || ''),
      attachments,
      mask: Boolean(post.mask),
      mask_reason: post.mask_reason ?? post.maskReason ?? null,
      language: post.language ?? null,
      lock: Boolean(post.lock),
      private: Boolean(post.lock),
      announcement: Boolean(post.announcement),
      groupId,
      group_id: groupId,
      group,
      group_announcement: Boolean(post.groupAnnouncement ?? post.group_announcement),
      scheduled_at: post.scheduledAt ?? post.scheduled_at ?? null,
      reply_id: replyTo == null ? null : Number(replyTo),
      reply_to_post: replyToPost,
      repost_to: repostTo == null ? null : Number(repostTo),
      reposted_post: repostedPost,
      reply_control: post.reply_control ?? post.replyControl ?? 'everyone',
      like_count: Number(post.like_count ?? post.likeCount) || 0,
      star_count: Number(post.star_count ?? post.starCount) || 0,
      reply_count: Number(post.reply_count ?? post.replyCount) || 0,
      repost_count: Number(post.repost_count ?? post.repostCount) || 0,
      impression_count: Number(post.impression_count ?? post.impression_view_count ?? post.impressionViewCount) || 0,
      author: authorSnapshot,
      user: authorSnapshot,
      createdAt,
      created_at: createdAt,
    };
  }

  // 元ファイルが編集・削除で消えても報告側で見えるよう、実ファイルを複製する。
  async _preserveReportAttachments(report) {
    if (!report?.targetSnapshot?.post || !this.storage || typeof this.storage.copy !== 'function') {
      return report;
    }
    const snapshot = cloneJson(report.targetSnapshot, {});
    const posts = [snapshot.post, snapshot.post?.reposted_post].filter(Boolean);
    const targets = [];
    for (const post of posts) {
      for (const attachment of parseAttachments(post.attachments)) {
        const sourceKey = attachmentSourceKey(attachment);
        if (!sourceKey || sourceKey.startsWith('moderation-reports/')) continue;
        targets.push({ attachment, sourceKey });
      }
    }
    if (targets.length === 0) return report;

    const folder = `moderation-reports/${Number(report.id)}-${crypto.randomBytes(16).toString('hex')}`;
    const copiedBySource = new Map();
    let changed = false;
    for (const [index, { attachment, sourceKey }] of targets.entries()) {
      let copied = copiedBySource.get(sourceKey);
      if (!copied) {
        const destinationKey = `${folder}/${safeCopyFileName(sourceKey, index)}`;
        try {
          const result = await this.storage.copy(sourceKey, destinationKey);
          copied = { key: result?.key || result?.id || destinationKey, url: result?.url || null };
        } catch (error) {
          if (error?.code === 'EEXIST') {
            copied = { key: destinationKey, url: null };
          } else {
            console.warn('[moderation] report attachment copy failed:', error.message);
            continue;
          }
        }
        copiedBySource.set(sourceKey, copied);
      }
      attachment.key = copied.key;
      if (copied.url) attachment.url = copied.url;
      else delete attachment.url;
      changed = true;
    }
    if (!changed) return report;
    if (typeof this.db.updateModerationReportSnapshot === 'function') {
      const updated = await this.db.updateModerationReportSnapshot(report.id, snapshot).catch((error) => {
        console.warn('[moderation] report snapshot update failed:', error.message);
        return null;
      });
      if (updated) return updated;
    }
    return { ...report, targetSnapshot: snapshot };
  }

  async _loadDmReportTarget({ reporterUserId, targetKind, targetId }) {
    const [dmId, messageId] = targetKind === 'dm_message'
      ? String(targetId).split(':', 2)
      : [String(targetId), null];
    if (targetKind === 'dm_message' && (!dmId || !messageId)) {
      throw Object.assign(new Error('targetId is invalid'), { statusCode: 400 });
    }
    const notFound = () => Object.assign(new Error(targetKind === 'dm_message'
      ? '報告対象のDMメッセージが見つかりません'
      : '報告対象のDMが見つかりません'), { statusCode: 404 });

    // 窓取得に対応するアダプタでは全履歴を読まず、対象メッセージと直近分だけを取得する。
    const useWindow = typeof this.db.getGroupDmWindowMeta === 'function'
      && typeof this.db.getGroupDmMessageIndex === 'function'
      && typeof this.db.getGroupDmMessageSlice === 'function';
    const dm = useWindow ? await this.db.getGroupDmWindowMeta(dmId) : await this.db.getGroupDm(dmId);
    if (!dm) throw notFound();
    const memberIds = [...new Set((dm.member || []).map(Number).filter(Number.isInteger))];
    const acceptedIds = Array.isArray(dm.accepted)
      ? dm.accepted.map(Number).filter(Number.isInteger)
      : memberIds;
    // 非メンバーと不在のDM・メッセージは同じ応答にし、存在を推測させない。
    if (!memberIds.includes(Number(reporterUserId)) || !acceptedIds.includes(Number(reporterUserId))) {
      throw notFound();
    }
    let targetMessage = null;
    let recentMessagesSource = null;
    if (useWindow) {
      const total = Number(dm.total_count) || 0;
      if (messageId) {
        const targetIndex = await this.db.getGroupDmMessageIndex(dmId, messageId);
        if (targetIndex < 0) throw notFound();
        recentMessagesSource = await this.db.getGroupDmMessageSlice(dmId, Math.max(0, targetIndex - dmEvidence.PREVIOUS_COUNT), targetIndex);
        targetMessage = recentMessagesSource.at(-1);
        // A deletion may shift indexes between lookups; never use the wrong row.
        if (String(targetMessage?.id) !== messageId) throw dmEvidence.error('メッセージが変更されました。もう一度確認してください', 409);
        const after = await this.db.getGroupDmWindowMeta(dmId);
        if (!after || (dm.state_version != null && String(after.state_version) !== String(dm.state_version))) {
          throw dmEvidence.error('メッセージが変更されました。もう一度確認してください', 409);
        }
      } else {
        recentMessagesSource = total > 0
          ? await this.db.getGroupDmMessageSlice(dmId, Math.max(0, total - 10), total - 1)
          : [];
      }
    } else {
      const messages = Array.isArray(dm.post) ? dm.post : [];
      if (messageId) {
        const index = messages.findIndex(message => String(message?.id) === messageId);
        if (index < 0) throw notFound();
        targetMessage = messages[index];
        recentMessagesSource = messages.slice(Math.max(0, index - dmEvidence.PREVIOUS_COUNT), index + 1);
      } else recentMessagesSource = messages.slice(-10);
    }
    if (messageId && !targetMessage) throw notFound();
    if (targetMessage) {
      const authors = [...new Set(recentMessagesSource.map(message => Number(message?.userid)).filter(Number.isInteger))];
      const [blocked, muted] = await Promise.all([
        findBlockedTargetIds(this.db, reporterUserId, authors),
        findMutedTargetIds(this.db, reporterUserId, authors),
      ]);
      const visible = message => !blocked.has(Number(message?.userid)) && !muted.has(Number(message?.userid));
      if (!visible(targetMessage)) throw notFound();
      if (Number(targetMessage.userid) === Number(reporterUserId)) {
        throw Object.assign(new Error('自分のメッセージは報告できません'), { statusCode: 400 });
      }
      dmEvidence.assertReportableTarget(targetMessage);
      recentMessagesSource = recentMessagesSource.filter(visible);
    }
    return { dm, memberIds, targetMessage, recentMessagesSource };
  }

  async getDmMessageReportContext({ reporterUserId, targetId }) {
    const { targetMessage, recentMessagesSource } = await this._loadDmReportTarget({
      reporterUserId, targetKind: 'dm_message', targetId,
    });
    const ids = [...new Set(recentMessagesSource.map(message => Number(message?.userid)).filter(Number.isInteger))];
    const authors = await this.db.getUsersByIds(ids);
    return {
      target_id: String(targetMessage.id),
      messages: recentMessagesSource.map(message => dmEvidence.previewRow(message, String(targetMessage.id))),
      authors: (authors || []).map(user => ({ id: Number(user.id), name: user.name || '' })),
    };
  }

  async _captureTargetSnapshot({ reporterUserId, targetKind, targetId, dmTarget = null }) {
    if (targetKind === 'user') {
      if (Number(reporterUserId) === Number(targetId)) throw new Error('自分自身は報告できません');
      const user = await this.db.getUserById(targetId);
      if (!user) throw new Error('報告対象のユーザーが見つかりません');
      return { subjectUser: snapshotUser(user) };
    }

    if (targetKind === 'post') {
      const post = await this.db.getPostById(targetId);
      if (!post) {
        throw Object.assign(new Error('報告対象のポストが見つかりません'), { statusCode: 404 });
      }
      const authorId = Number(post.userId ?? post.user_id);
      if (authorId === Number(reporterUserId)) throw new Error('自分のポストは報告できません');
      // スナップショットを作る人が見られないポストは取り込まない。
      // 公開ポストの報告とサイト管理者の直接対応は除く。
      if (Number(reporterUserId) > 0
        && !await canViewPost(this.db, post, Number(reporterUserId))) {
        const groupId = post.groupId ?? post.group_id ?? null;
        let allowed = !groupId && await canViewPost(this.db, post, null);
        if (!allowed && !groupId) {
          const requester = await this.db.getUserById(Number(reporterUserId)).catch(() => null);
          allowed = Boolean(requester && (requester.role === 'admin' || requester.admin));
        }
        if (!allowed) {
          throw Object.assign(new Error('報告対象のポストが見つかりません'), { statusCode: 404 });
        }
      }
      const author = await this.db.getUserById(authorId);
      return {
        subjectUser: snapshotUser(author),
        post: await this._snapshotPost(post, author),
      };
    }

    if (targetKind === 'hub_emoji_set') {
      const set = typeof this.db.getHubEmojiSet === 'function'
        ? await this.db.getHubEmojiSet(targetId)
        : null;
      if (!set) throw new Error('報告対象の絵文字セットが見つかりません');
      if (Number(set.ownerId) === Number(reporterUserId)) throw new Error('自分の絵文字セットは報告できません');
      const owner = await this.db.getUserById(Number(set.ownerId));
      return {
        subjectUser: snapshotUser(owner),
        hubEmojiSet: {
          id: String(set.id),
          name: set.name || '',
          summary: set.summary || '',
          creditSuffix: set.creditSuffix || '',
          createdAt: set.createdAt ?? null,
          emojis: (set.emojis || []).map((emoji) => ({
            id: emoji.id,
            name: emoji.name || emoji.id,
            format: emoji.format || '',
          })),
        },
      };
    }

    if (targetKind === 'hub_theme') {
      const theme = typeof this.db.getHubTheme === 'function'
        ? await this.db.getHubTheme(targetId)
        : null;
      if (!theme) throw new Error('報告対象のテーマが見つかりません');
      if (Number(theme.ownerId) === Number(reporterUserId)) throw new Error('自分のテーマは報告できません');
      const owner = await this.db.getUserById(Number(theme.ownerId));
      return {
        subjectUser: snapshotUser(owner),
        hubTheme: {
          id: String(theme.id),
          name: theme.name || '',
          summary: theme.summary || '',
          creditSuffix: theme.creditSuffix || '',
          createdAt: theme.createdAt ?? null,
          colors: cloneJson(theme.colors, {}),
        },
      };
    }

    if (targetKind === 'dm' || targetKind === 'dm_message') {
      const loaded = dmTarget || await this._loadDmReportTarget({ reporterUserId, targetKind, targetId });
      const { dm, memberIds, targetMessage, recentMessagesSource } = loaded;
      const members = await this.db.getUsersByIds(memberIds);
      const recentMessages = (recentMessagesSource || []).map(dmEvidence.historicalRow);
      const author = targetMessage
        ? await this.db.getUserById(Number(targetMessage.userid))
        : null;
      return {
        ...(targetMessage ? {
          subjectUser: snapshotUser(author),
          message: dmEvidence.historicalRow(targetMessage),
        } : {}),
        dm: {
          id: String(dm.id),
          title: dm.title || '',
          members: (members || []).map(snapshotUser).filter(Boolean),
          // Individual-message context is reporter-specific and stored only in
          // dmEvidence; whole-room reports retain their existing limited scope.
          ...(targetMessage ? {} : { recentMessages }),
        },
      };
    }

    throw Object.assign(new Error('targetKind is invalid'), { statusCode: 400 });
  }

  async _chooseLeastLoadedAdmin(excludedAdminIds = [], workloadsCache = null) {
    if (workloadsCache) {
      const excluded = new Set((excludedAdminIds || []).map(Number));
      const rows = [...workloadsCache.entries()]
        .filter(([adminId]) => !excluded.has(adminId))
        .map(([adminId, activeCount]) => ({ adminId, activeCount }));
      if (rows.length === 0) return null;
      const minimum = Math.min(...rows.map((row) => row.activeCount));
      const candidates = rows.filter((row) => row.activeCount === minimum);
      return candidates[crypto.randomInt(candidates.length)];
    }
    const workloads = await this.db.getModerationAdminWorkloads(excludedAdminIds);
    if (!Array.isArray(workloads) || workloads.length === 0) return null;
    const minimum = Math.min(...workloads.map((row) => Number(row.activeCount || 0)));
    const candidates = workloads.filter((row) => Number(row.activeCount || 0) === minimum);
    return candidates[crypto.randomInt(candidates.length)];
  }

  // グループ内のポストの報告は、そのグループのモデレーターが担当する。
  // グループが存在しない場合は null を返し、管理者側の割り当てに委ねる。
  async _groupModeratorIds(groupId) {
    if (!groupId || typeof this.db.getGroupById !== 'function') return null;
    const group = await this.db.getGroupById(groupId).catch(() => null);
    if (!group) return null;
    const memberIds = await this.db.getGroupMemberIdsWithPermission(group.id ?? groupId, 'admin');
    let usersById = null;
    if (typeof this.db.getUsersByIds === 'function') {
      try {
        const users = await this.db.getUsersByIds(memberIds);
        usersById = new Map((users || []).filter(Boolean).map((user) => [Number(user.id), user]));
      } catch (_) {
        usersById = null;
      }
    }
    const fetched = usersById
      ? memberIds.map((userId) => usersById.get(Number(userId)) || null)
      : await Promise.all(memberIds.map((userId) => this.db.getUserById(userId).catch(() => null)));
    return memberIds.filter((userId, index) => fetched[index] && !fetched[index].freeze);
  }

  async canHandleGroupReport(groupId, userId) {
    const group = await this.db.getGroupById(groupId);
    if (!group || group.deletedAt || group.deleted_at) return false;
    const { membership, role } = await resolveGroupMembership(this.db, group, userId);
    return hasPermission(group, membership, role, 'admin');
  }

  // 処分の実行時に担当者の現行資格を再確認する。管理者剥奪やグループの
  // 降格・禁止で資格を失っていたら、未解決の報告は再割り当てして止める。
  async assertHandlerQualified(report, adminId) {
    const groupId = report?.targetSnapshot?.post?.groupId ?? null;
    let qualified = false;
    if (groupId) {
      const moderatorIds = await this._groupModeratorIds(groupId);
      qualified = Array.isArray(moderatorIds)
        && moderatorIds.map(Number).includes(Number(adminId));
    } else {
      const actor = await this.db.getUserById(Number(adminId)).catch(() => null);
      qualified = Boolean(actor && (actor.role === 'admin' || actor.admin));
    }
    if (qualified) return;
    if (report?.status !== 'resolved') {
      try {
        const excluded = [...new Set([
          ...(report.excludedAdminIds || []),
          Number(adminId),
        ].filter(Number.isInteger))];
        await this._assignReport(report, { excludedAdminIds: excluded });
      } catch (error) {
        console.warn(`[moderation] reassignment failed for report ${report.id}:`, error.message);
      }
    }
    const error = new Error('担当資格が失効したため、この報告は対応できません');
    error.statusCode = 403;
    throw error;
  }

  async _chooseGroupModerator(moderatorIds, excludedAdminIds = [], countsCache = null) {
    const candidates = (moderatorIds || []).filter((id) => !excludedAdminIds.includes(id));
    if (candidates.length === 0) return null;
    const counts = await Promise.all(candidates.map(async (id) => {
      if (countsCache?.has(Number(id))) return { adminId: id, activeCount: countsCache.get(Number(id)) };
      const activeCount = typeof this.db.countModerationReportsForAdmin === 'function'
        ? await this.db.countModerationReportsForAdmin(id, 'assigned')
        : 0;
      const normalized = Number(activeCount) || 0;
      countsCache?.set(Number(id), normalized);
      return { adminId: id, activeCount: normalized };
    }));
    const minimum = Math.min(...counts.map((row) => row.activeCount));
    const least = counts.filter((row) => row.activeCount === minimum);
    return least[crypto.randomInt(least.length)];
  }

  async _assignReport(report, { expectedAdminId, excludedAdminIds, claimStaleBefore, workloadsCache = null, groupCache = null } = {}) {
    if (!report || report.status === 'resolved') return null;
    const excluded = [...new Set((excludedAdminIds || report.excludedAdminIds || [])
      .map(Number)
      .filter(Number.isInteger))];
    const groupId = report.targetSnapshot?.post?.groupId || null;
    let selected = null;
    let groupModerator = false;
    if (groupId) {
      // 同一スイープ内ではグループのモデレーターと負荷を1回だけ引く。
      let moderatorIds;
      if (groupCache?.moderatorsByGroup.has(groupId)) {
        moderatorIds = groupCache.moderatorsByGroup.get(groupId);
      } else {
        moderatorIds = await this._groupModeratorIds(groupId);
        groupCache?.moderatorsByGroup.set(groupId, moderatorIds);
      }
      if (moderatorIds !== null) {
        groupModerator = true;
        const snapshotPost = report.targetSnapshot?.post || {};
        const postId = Number(snapshotPost.id || report.targetId);
        const livePost = Number.isSafeInteger(postId) && postId > 0
          ? await this.db.getPostById(postId).catch(() => null)
          : null;
        const postForView = livePost || {
          id: postId,
          userId: snapshotPost.userId ?? snapshotPost.userid,
          groupId,
          lock: Boolean(snapshotPost.lock),
          scheduled_at: snapshotPost.scheduled_at ?? null,
        };
        const conflictIds = new Set([
          Number(snapshotPost.userId ?? snapshotPost.userid),
          ...reportEntriesOf(report).map((entry) => Number(entry.reporter_id)),
        ]);
        const eligibleIds = [];
        if (groupCache && !groupCache.viewableByKey) groupCache.viewableByKey = new Map();
        for (const moderatorId of moderatorIds) {
          if (conflictIds.has(Number(moderatorId)) || excluded.includes(Number(moderatorId))) continue;
          const viewKey = [
            groupId,
            Number(postForView.userId ?? postForView.user_id),
            postForView.scheduledAt ?? postForView.scheduled_at ? 1 : 0,
            Number(moderatorId),
          ].join(':');
          let viewable = groupCache?.viewableByKey.get(viewKey);
          if (viewable === undefined) {
            viewable = await canViewPost(this.db, postForView, Number(moderatorId));
            groupCache?.viewableByKey.set(viewKey, viewable);
          }
          if (viewable) eligibleIds.push(moderatorId);
        }
        selected = await this._chooseGroupModerator(eligibleIds, excluded, groupCache?.countsByAdmin || null);
      }
    }
    if (!selected && !groupModerator) {
      selected = await this._chooseLeastLoadedAdmin(excluded, workloadsCache);
    }
    if (!selected) return null;

    const assignment = {
      adminId: Number(selected.adminId),
      excludedAdminIds: excluded,
      assignedAt: this.now().toISOString(),
    };
    if (groupModerator) assignment.groupModerator = true;
    if (expectedAdminId !== undefined) assignment.expectedAdminId = expectedAdminId;
    if (claimStaleBefore) assignment.claimStaleBefore = claimStaleBefore;
    const assigned = await this.db.assignModerationReport(report.id, assignment);
    if (assigned) {
      if (workloadsCache?.has(assignment.adminId)) {
        workloadsCache.set(assignment.adminId, workloadsCache.get(assignment.adminId) + 1);
      }
      if (groupModerator && groupCache?.countsByAdmin.has(assignment.adminId)) {
        groupCache.countsByAdmin.set(assignment.adminId, groupCache.countsByAdmin.get(assignment.adminId) + 1);
      }
      await this._notifyAssignment(assigned);
    }
    return assigned;
  }

  async _notifyAssignment(report) {
    await modLog.operation(this.db, 'system', null, 'assignment_notice', 'user', report.assignedAdminId, () => createNotificationIfAllowed(this.db, {
      userId: report.assignedAdminId,
      type: 'moderation_assignment',
      message: assignmentNotificationMessage(report),
      target: { kind: 'route', value: `#admin/reports/${report.id}` },
    }));
  }

  async _notifyReporter(report, actionTaken) {
    const reporterId = Number(report.reporterUserId);
    // システムからの報告には通知先のユーザーがいないため、報告者への通知は行わない。
    if (!Number.isSafeInteger(reporterId) || reporterId <= 0) return;
    await modLog.operation(this.db, 'system', null, 'reporter_notice', 'user', reporterId, () => createNotificationIfAllowed(this.db, {
      userId: reporterId,
      type: actionTaken ? 'moderation_action_taken' : 'moderation_no_action',
      target: { kind: 'route', value: '#notifications' },
    }));
  }

  async runAssignmentSweep() {
    const assigned = [];
    // 負荷はスイープ冒頭に1回だけ取得し、割当のたびにローカルで加算する。
    // 割当ごとに取り直すと、同一スイープ内の割当が最少負荷判定に反映されない。
    let workloadsCache = null;
    if (typeof this.db.getModerationAdminWorkloads === 'function') {
      const workloads = await this.db.getModerationAdminWorkloads([]);
      if (Array.isArray(workloads)) {
        workloadsCache = new Map(workloads.map((row) => [Number(row.adminId), Number(row.activeCount || 0)]));
      }
    }
    const groupCache = { moderatorsByGroup: new Map(), countsByAdmin: new Map() };
    const pending = await this.db.getUnassignedModerationReports(100);
    for (const report of pending) {
      // 1件の失敗でスイープ全体を止めない。失敗した報告は次回に回し、後続を先に割り当てる。
      try {
        const result = await this._assignReport(report, { workloadsCache, groupCache });
        if (result) assigned.push(result);
      } catch (error) {
        console.warn(`[moderation] assignment failed for report ${report.id}:`, error.message);
      }
    }

    const cutoff = new Date(this.now().getTime() - this.reassignAfterMs).toISOString();
    // lease が生きている行はスイープから外す。判定を JS 側でやると read→assign の窓が残って二重対応が消えない。
    const claimStaleBefore = new Date(this.now().getTime() - this.claimStaleAfterMs).toISOString();
    // 1サイクルで処理する期限切れは上限まで。残りは次サイクルのスイープで処理する。
    const overdue = await this.db.getOverdueModerationReports(cutoff, claimStaleBefore, 100);
    for (const report of overdue) {
      try {
        const excluded = [...new Set([
          ...(report.excludedAdminIds || []),
          Number(report.assignedAdminId),
        ].filter(Number.isInteger))];
        const result = await this._assignReport(report, {
          expectedAdminId: report.assignedAdminId,
          excludedAdminIds: excluded,
          claimStaleBefore,
          workloadsCache,
          groupCache,
        });
        if (result) assigned.push(result);
      } catch (error) {
        console.warn(`[moderation] reassignment failed for report ${report.id}:`, error.message);
      }
    }
    return assigned;
  }

  getReviewTargetUserIds(report) {
    const snapshot = report?.targetSnapshot || {};
    const ids = [];
    if (snapshot.subjectUser?.id != null) ids.push(Number(snapshot.subjectUser.id));
    for (const member of snapshot.dm?.members || []) {
      if (member?.id != null) ids.push(Number(member.id));
    }
    return [...new Set(ids.filter(Number.isInteger))];
  }

  async resolveReport({ reportId, adminId, actions = {} }) {
    let report;
    try { report = await this.db.getModerationReportById(reportId); } catch (error) {
      await modLog.record(this.db, 'admin', adminId, 'resolve_report', 'report', reportId, 'failure');
      throw error;
    }
    if (report?.status==='resolved' && Number(report.assignedAdminId)===Number(adminId) && Number(report.resolution?.moderatorId)===Number(adminId)) {
      await require('./ReputationService').syncReport(this.db,report);
      return report;
    }
    if (!report || report.status !== 'assigned' || Number(report.assignedAdminId) !== Number(adminId)) {
      throw new Error('この報告を対応する権限がありません');
    }
    await this.assertHandlerQualified(report, adminId);
    if (report.assignmentType === 'freeze_appeal') {
      throw new Error('異議申し立ては承認または拒否で対応してください');
    }
    if (report.assignmentType === 'verification_application') {
      throw new Error('認証申請は承認または拒否で対応してください');
    }

    const normalizedActions = {
      deletePost: Boolean(actions.deletePost),
      maskPost: Boolean(actions.maskPost),
      maskReason: normalizeMaskReason(actions.maskReason),
      makePrivate: Boolean(actions.makePrivate),
      searchExclude: Boolean(actions.searchExclude),
      freeze: Boolean(actions.freeze),
      removeHandleId: Boolean(actions.removeHandleId),
      resetDisplayName: Boolean(actions.resetDisplayName),
      resetBio: Boolean(actions.resetBio),
      resetIcon: Boolean(actions.resetIcon),
      freezeReason: String(actions.freezeReason || '').trim(),
      notice: String(actions.notice || '').trim(),
      targetUserId: actions.targetUserId == null ? null : toSafeInteger(actions.targetUserId, 'targetUserId'),
      falseReport: actions.falseReport === true,
      evidence: String(actions.evidence || '').trim(),
    };
    if (normalizedActions.notice.length > this.descriptionMaxLength) {
      throw new Error(`notice must be ${this.descriptionMaxLength} characters or less`);
    }
    if (normalizedActions.freeze && !normalizedActions.freezeReason) {
      throw new Error('凍結する場合は理由が必要です');
    }
    if (normalizedActions.falseReport && normalizedActions.evidence.length<10) throw new Error('虚偽報告の認定には具体的な根拠が必要です');
    if (normalizedActions.falseReport && ['deletePost','maskPost','makePrivate','searchExclude','freeze','removeHandleId','resetDisplayName','resetBio','resetIcon'].some(key=>normalizedActions[key])) throw new Error('対応する報告を虚偽報告には認定できません');
    if (report.targetSnapshot?.post?.groupId) {
      if (normalizedActions.makePrivate || normalizedActions.searchExclude || normalizedActions.freeze || normalizedActions.removeHandleId || normalizedActions.resetDisplayName || normalizedActions.resetBio || normalizedActions.resetIcon || normalizedActions.falseReport) {
        throw new Error('グループ内の報告では実行できない対応が含まれています');
      }
    }
    const touchesPost = normalizedActions.deletePost || normalizedActions.maskPost || normalizedActions.makePrivate;
    if (touchesPost && report.targetKind !== 'post') {
      throw new Error('ポスト以外はポストへの対応を実行できません');
    }

    const candidateUserIds = this.getReviewTargetUserIds(report);
    if (normalizedActions.notice && normalizedActions.targetUserId == null && candidateUserIds.length === 1) {
      normalizedActions.targetUserId = candidateUserIds[0];
    }
    const needsTargetUser = normalizedActions.searchExclude || normalizedActions.freeze || normalizedActions.removeHandleId || normalizedActions.resetDisplayName || normalizedActions.resetBio || normalizedActions.resetIcon || normalizedActions.notice;
    if (needsTargetUser && !candidateUserIds.includes(Number(normalizedActions.targetUserId))) {
      throw new Error('対応対象ユーザーが報告対象に含まれていません');
    }
    // アカウントへの処分は trust-moderation と同じく、自分自身と他の管理者を対象にできない。
    const touchesAccountSanction = normalizedActions.searchExclude || normalizedActions.freeze || normalizedActions.removeHandleId || normalizedActions.resetDisplayName || normalizedActions.resetBio || normalizedActions.resetIcon;
    if (touchesAccountSanction && normalizedActions.targetUserId != null) {
      if (Number(normalizedActions.targetUserId) === Number(adminId)) {
        throw new Error('自分自身への処分は実行できません');
      }
      const targetUser = await this.db.getUserById(normalizedActions.targetUserId);
      if (targetUser && (targetUser.role === 'admin' || targetUser.admin)) {
        throw new Error('他の管理者への処分は実行できません');
      }
    }

    // 破壊的処理の前に lease を取る: read から resolve までの窓でスイープが割り直しても、
    // claim が assigned_admin_id 一致を要求するので旧担当者はここで止まる。
    // lease であり排他ロックではないので、現担当者の再試行は毎回成功させる。
    const claimed = await this.db.claimModerationReport(report.id, adminId, this.now().toISOString());
    if (!claimed) throw new Error('報告はすでに別の管理者により処理されています');

    const applied = {
      deletePost: false,
      maskPost: false,
      makePrivate: false,
      searchExclude: false,
      freeze: false,
      removeHandleId: false,
      resetDisplayName: false,
      resetBio: false,
      resetIcon: false,
      notice: false,
    };
    const profileReset = {};
    if (normalizedActions.deletePost) {
      const postId = Number(report.targetSnapshot?.post?.id || report.targetId);
      let post, notesToDelete;
      try {
        post = await this.db.getPostById(postId);
        notesToDelete = post ? await this.db.listNotesByPost(postId) : [];
      } catch (error) {
        await modLog.record(this.db, 'admin', adminId, 'delete_post', 'post', postId, 'failure');
        throw error;
      }
      if (post && await modLog.operation(this.db, 'admin', adminId, 'delete_post', 'post', postId, () => this.db.adminDeletePost(postId))) {
        await require('./ReputationService').cancelPostEvents(this.db,postId,notesToDelete);
        require('../utils/TimelineCacheManager').onPostDeleted(postId);
        require('../utils/serialize').invalidateImmutablePostCache(postId);
        applied.deletePost = true;
      } else if (!post) {
        await modLog.record(this.db, 'admin', adminId, 'delete_post', 'post', postId, 'skipped');
      }
    }

    if (applied.deletePost) {
      const postId = Number(report.targetSnapshot?.post?.id || report.targetId);
      if (normalizedActions.maskPost) await modLog.record(this.db, 'admin', adminId, 'mask_post', 'post', postId, 'skipped');
      if (normalizedActions.makePrivate) await modLog.record(this.db, 'admin', adminId, 'make_private', 'post', postId, 'skipped');
    }
    if (!applied.deletePost && (normalizedActions.maskPost || normalizedActions.makePrivate)) {
      const postId = Number(report.targetSnapshot?.post?.id || report.targetId);
      let post;
      try { post = await this.db.getPostById(postId); } catch (error) {
        if (normalizedActions.maskPost) await modLog.record(this.db, 'admin', adminId, 'mask_post', 'post', postId, 'failure');
        if (normalizedActions.makePrivate) await modLog.record(this.db, 'admin', adminId, 'make_private', 'post', postId, 'failure');
        throw error;
      }
      if (!post) {
        if (normalizedActions.maskPost) await modLog.record(this.db, 'admin', adminId, 'mask_post', 'post', postId, 'failure');
        if (normalizedActions.makePrivate) await modLog.record(this.db, 'admin', adminId, 'make_private', 'post', postId, 'failure');
        throw new Error('対象のポストが見つかりません');
      }
      const postUpdates = {};
      if (normalizedActions.maskPost) {
        postUpdates.mask = true;
        postUpdates.mask_reason = normalizedActions.maskReason;
        postUpdates.maskReason = normalizedActions.maskReason;
      }
      if (normalizedActions.makePrivate) postUpdates.lock = true;
      let updated;
      try {
        updated = await this.db.updatePost(postId, postUpdates);
      } catch (error) {
        if (normalizedActions.maskPost) await modLog.record(this.db, 'admin', adminId, 'mask_post', 'post', postId, 'failure');
        if (normalizedActions.makePrivate) await modLog.record(this.db, 'admin', adminId, 'make_private', 'post', postId, 'failure');
        throw error;
      }
      if (normalizedActions.maskPost) await modLog.record(this.db, 'admin', adminId, 'mask_post', 'post', postId, updated ? 'success' : 'failure');
      if (normalizedActions.makePrivate) await modLog.record(this.db, 'admin', adminId, 'make_private', 'post', postId, updated ? 'success' : 'failure');
      if (!updated) throw new Error('ポストの公開範囲を変更できませんでした');
      require('../utils/TimelineCacheManager').updatePost(updated);
      require('../utils/serialize').invalidateImmutablePostCache(postId);
      // 見られなくなった投稿の購読を見直し、変更イベントの配信を止める。
      try {
        await this.realtime?.revalidatePostSubscriptions?.(postId, this.db, updated);
      } catch (error) {
        console.warn('[moderation] post subscription revalidation failed:', error.message);
      }
      applied.maskPost = normalizedActions.maskPost;
      applied.makePrivate = normalizedActions.makePrivate;
    }

    const touchesProfile = normalizedActions.removeHandleId || normalizedActions.resetDisplayName || normalizedActions.resetBio || normalizedActions.resetIcon;
    if (normalizedActions.searchExclude || normalizedActions.freeze || touchesProfile) {
      const updates = {};
      if (normalizedActions.searchExclude) updates.shadow = true;
      if (normalizedActions.freeze) updates.freeze = normalizedActions.freezeReason;
      if (touchesProfile) {
        const targetUser = await this.db.getUserById(normalizedActions.targetUserId);
        if (targetUser) {
          if (normalizedActions.removeHandleId && targetUser.handle_id) { updates.handle_id = null; profileReset.handleId = targetUser.handle_id; }
          if (normalizedActions.resetDisplayName) { updates.name = ''; profileReset.displayName = targetUser.name || ''; }
          if (normalizedActions.resetBio) { updates.me = ''; profileReset.bio = targetUser.me || ''; }
          if (normalizedActions.resetIcon) { updates.icon_data = null; profileReset.iconData = targetUser.icon_data ?? null; }
        }
      }
      let updated;
      try {
        updated = await this.db.updateUserProfile(normalizedActions.targetUserId, updates);
      } catch (error) {
        if (normalizedActions.searchExclude) await modLog.record(this.db, 'admin', adminId, 'search_exclude', 'user', normalizedActions.targetUserId, 'failure');
        if (normalizedActions.freeze) await modLog.record(this.db, 'admin', adminId, 'freeze', 'user', normalizedActions.targetUserId, 'failure');
        if (normalizedActions.removeHandleId) await modLog.record(this.db, 'admin', adminId, 'remove_handle_id', 'user', normalizedActions.targetUserId, 'failure');
        if (normalizedActions.resetDisplayName) await modLog.record(this.db, 'admin', adminId, 'reset_display_name', 'user', normalizedActions.targetUserId, 'failure');
        if (normalizedActions.resetBio) await modLog.record(this.db, 'admin', adminId, 'reset_bio', 'user', normalizedActions.targetUserId, 'failure');
        if (normalizedActions.resetIcon) await modLog.record(this.db, 'admin', adminId, 'reset_icon', 'user', normalizedActions.targetUserId, 'failure');
        throw error;
      }
      if (normalizedActions.searchExclude) await modLog.record(this.db, 'admin', adminId, 'search_exclude', 'user', normalizedActions.targetUserId, updated ? 'success' : 'failure');
      if (normalizedActions.freeze) await modLog.record(this.db, 'admin', adminId, 'freeze', 'user', normalizedActions.targetUserId, updated ? 'success' : 'failure');
      if (normalizedActions.removeHandleId) await modLog.record(this.db, 'admin', adminId, 'remove_handle_id', 'user', normalizedActions.targetUserId, updated && 'handleId' in profileReset ? 'success' : 'failure');
      if (normalizedActions.resetDisplayName) await modLog.record(this.db, 'admin', adminId, 'reset_display_name', 'user', normalizedActions.targetUserId, updated ? 'success' : 'failure');
      if (normalizedActions.resetBio) await modLog.record(this.db, 'admin', adminId, 'reset_bio', 'user', normalizedActions.targetUserId, updated ? 'success' : 'failure');
      if (normalizedActions.resetIcon) await modLog.record(this.db, 'admin', adminId, 'reset_icon', 'user', normalizedActions.targetUserId, updated ? 'success' : 'failure');
      if (!updated) throw new Error('対応対象ユーザーが見つかりません');
      if (normalizedActions.searchExclude) {
        // 検索除外は著者情報のキャッシュにも即時反映する（管理画面の状態変更と同じ経路）。
        require('../utils/serialize').invalidateUserBriefCache(normalizedActions.targetUserId);
        const timelineCacheManager = require('../utils/TimelineCacheManager');
        timelineCacheManager.updatePostAuthor(normalizedActions.targetUserId, { shadow: true });
        timelineCacheManager.invalidateAuthorEntries(normalizedActions.targetUserId);
      }
      applied.searchExclude = normalizedActions.searchExclude;
      applied.freeze = normalizedActions.freeze;
      if (applied.freeze) {
        this.realtime?.closeUser?.(normalizedActions.targetUserId, 1012, 'Account frozen');
      }
      applied.removeHandleId = normalizedActions.removeHandleId && 'handleId' in profileReset;
      applied.resetDisplayName = normalizedActions.resetDisplayName && 'displayName' in profileReset;
      applied.resetBio = normalizedActions.resetBio && 'bio' in profileReset;
      applied.resetIcon = normalizedActions.resetIcon && 'iconData' in profileReset;
      if (applied.removeHandleId || applied.resetDisplayName || applied.resetBio || applied.resetIcon) {
        require('../utils/serialize').invalidateUserBriefCache(normalizedActions.targetUserId);
        require('../utils/TimelineCacheManager').invalidateAuthorEntries(normalizedActions.targetUserId);
      }
    }

    // resolution は resolveModerationReport 呼び出し時にシリアライズされるため、applied.notice は通知発行に先立ち確定させる。
    if (normalizedActions.notice) applied.notice = true;

    const actionTaken = applied.deletePost || applied.maskPost || applied.makePrivate || applied.searchExclude || applied.freeze || applied.removeHandleId || applied.resetDisplayName || applied.resetBio || applied.resetIcon;
    const resolution = {
      actionTaken,
      applied,
      profileReset: Object.keys(profileReset).length > 0 ? profileReset : undefined,
      appliedDigests: {
        ...(applied.maskPost && normalizedActions.maskReason ? { maskReason: reasonDigest(normalizedActions.maskReason) } : {}),
        ...(applied.freeze && normalizedActions.freezeReason ? { freezeReason: reasonDigest(normalizedActions.freezeReason) } : {}),
      },
      targetUserId: normalizedActions.targetUserId,
      notice: normalizedActions.notice || null,
      handledAt: this.now().toISOString(),
      falseReport: normalizedActions.falseReport,
      evidence: normalizedActions.evidence,
      moderatorId: Number(adminId),
    };
    const resolved = await modLog.operation(this.db, 'admin', adminId, 'resolve_report', 'report', report.id, () => this.db.resolveModerationReport(report.id, adminId, resolution), 'failure');
    if (!resolved) throw new Error('報告はすでに別の管理者により処理されています');
    await require('./ReputationService').syncReport(this.db,resolved);

    if (normalizedActions.notice) {
      // 運営からの通知はブロック関係に関わらず届ける。
      await modLog.operation(this.db, 'admin', adminId, 'admin_notice', 'user', normalizedActions.targetUserId, () => createNotificationIfAllowed(this.db, {
        userId: normalizedActions.targetUserId,
        type: 'admin_notice',
        fromUserId: adminId,
        message: normalizedActions.notice,
        target: { kind: 'route', value: '#notifications' },
      }, { bypassBlockCheck: true }));
    }

    const contentNotificationMessage = contentModerationNotificationMessage(applied);
    if (contentNotificationMessage) {
      const authorId = Number(report.targetSnapshot?.subjectUser?.id);
      if (Number.isSafeInteger(authorId) && authorId > 0) {
        const postId = Number(report.targetSnapshot?.post?.id || report.targetId);
        await modLog.operation(this.db, 'admin', adminId, 'content_notice', 'user', authorId, () => createNotificationIfAllowed(this.db, {
          userId: authorId,
          type: 'moderation_action',
          fromUserId: null,
          message: contentNotificationMessage,
          target: applied.deletePost || !Number.isSafeInteger(postId) || postId < 1
            ? { kind: 'route', value: '#notifications' }
            : { kind: 'post', id: postId },
        }));
      }
    }

    const profileResetParts = [];
    if (applied.resetDisplayName) profileResetParts.push('表示名');
    if (applied.resetBio) profileResetParts.push('自己紹介');
    if (applied.resetIcon) profileResetParts.push('アイコン');
    if (applied.removeHandleId) profileResetParts.push('HandleID');
    if (profileResetParts.length > 0 && Number.isSafeInteger(Number(normalizedActions.targetUserId)) && Number(normalizedActions.targetUserId) > 0) {
      await modLog.operation(this.db, 'admin', adminId, 'profile_reset_notice', 'user', normalizedActions.targetUserId, () => createNotificationIfAllowed(this.db, {
        userId: normalizedActions.targetUserId,
        type: 'moderation_action',
        fromUserId: null,
        message: `運営による審査の結果、あなたの${profileResetParts.join('と')}をリセットしました。`,
        target: { kind: 'route', value: '#notifications' },
      }));
    }

    await this._notifyReporter(resolved, actionTaken);
    return resolved;
  }

  async moderatePostDirectly({ adminId, postId, actions = {} }) {
    const targetPostId = toSafeInteger(postId, 'postId', { minimum: 1 });
    return this._moderateDirectly({ adminId, targetKind: 'post', targetId: targetPostId, actions });
  }

  async moderateUserDirectly({ adminId, userId, actions = {} }) {
    const targetUserId = toSafeInteger(userId, 'userId', { minimum: 1 });
    return this._moderateDirectly({ adminId, targetKind: 'user', targetId: targetUserId, actions });
  }

  async _moderateDirectly({ adminId, targetKind, targetId, actions = {} }) {
    const snapshot = await this._captureTargetSnapshot({
      reporterUserId: adminId,
      targetKind,
      targetId,
    });
    const groupId = targetKind === 'post' ? (snapshot.post?.groupId ?? null) : null;
    if (groupId) {
      const moderatorIds = await this._groupModeratorIds(groupId);
      if (!Array.isArray(moderatorIds) || !moderatorIds.map(Number).includes(Number(adminId))) {
        throw Object.assign(new Error('このポストをモデレートする権限がありません'), { statusCode: 403 });
      }
    } else {
      const actor = await this.db.getUserById(Number(adminId)).catch(() => null);
      if (!actor || (actor.role !== 'admin' && !actor.admin)) {
        throw Object.assign(new Error('管理者権限が必要です'), { statusCode: 403 });
      }
    }
    const createdAt = this.now().toISOString();
    snapshot.direct = true;
    snapshot.reports = [{
      reporter_id: Number(adminId),
      description: '',
      created_at: createdAt,
    }];
    const report = await this.db.createModerationReport({
      reporterUserId: Number(adminId),
      targetKind,
      targetId,
      description: '',
      targetSnapshot: snapshot,
      createdAt,
    });
    if (!report) throw new Error('モデレートを開始できませんでした');
    await this._preserveReportAttachments(report);
    const assigned = await this.db.assignModerationReport(report.id, {
      adminId: Number(adminId),
      assignedAt: createdAt,
      ...(groupId ? { groupModerator: true } : {}),
    });
    if (!assigned) throw new Error('モデレートを開始できませんでした');
    return this.resolveReport({ reportId: report.id, adminId, actions });
  }

  async undoResolution({ reportId, adminId }) {
    // 二重実行は報告単位で直列化し、ロックの中で対応を取り直して確認する。
    // claimModerationReport は assigned 状態と担当者一致が前提のため、対応済み
    // （resolved）の取り消しには使えない。取り消しは担当者以外の運営も行える。
    return this._runUndoSerialized(`undo:${reportId}`, async () => {
      let report;
      try { report = await this.db.getModerationReportById(reportId); } catch (error) {
        await modLog.record(this.db, 'admin', adminId, 'undo_resolution', 'report', reportId, 'failure');
        throw error;
      }
      if (!report || report.status !== 'resolved' || report.assignmentType !== 'report') {
        throw new Error('対応済みのリクエストが見つかりません');
      }
      const resolution = report.resolution || {};
      if (resolution.undone) {
        throw new Error('この対応は既に取り消されています');
      }
      await this.assertHandlerQualified(report, adminId);
      const applied = resolution.applied || {};
      const undoneActions = { maskPost: false, makePrivate: false, searchExclude: false, freeze: false, removeHandleId: false, resetDisplayName: false, resetBio: false, resetIcon: false };

      const postId = Number(report.targetSnapshot?.post?.id || report.targetId);
      let postExists = false;
      if ((applied.maskPost || applied.makePrivate) && report.targetKind === 'post' && Number.isSafeInteger(postId) && postId > 0) {
        const post = await this.db.getPostById(postId);
        if (post) {
          postExists = true;
          const postUpdates = {};
          const digests = resolution.appliedDigests || {};
          const maskStillApplied = applied.maskPost && post.mask === true &&
            (!digests.maskReason || reasonDigest(post.mask_reason ?? post.maskReason ?? '') === digests.maskReason);
          const lockStillApplied = applied.makePrivate && post.lock === true;
          if (applied.maskPost && !maskStillApplied) {
            await modLog.record(this.db, 'admin', adminId, 'undo_post_moderation', 'post', postId, 'skipped');
          }
          if (applied.makePrivate && !lockStillApplied) {
            await modLog.record(this.db, 'admin', adminId, 'undo_post_moderation', 'post', postId, 'skipped');
          }
          if (maskStillApplied) { postUpdates.mask = false; postUpdates.mask_reason = null; postUpdates.maskReason = null; }
          if (lockStillApplied) postUpdates.lock = false;
          if (Object.keys(postUpdates).length > 0) {
            const updated = await modLog.operation(this.db, 'admin', adminId, 'undo_post_moderation', 'post', postId, () => this.db.updatePost(postId, postUpdates), 'failure');
            if (updated) {
              require('../utils/TimelineCacheManager').updatePost(updated);
              require('../utils/serialize').invalidateImmutablePostCache(postId);
              undoneActions.maskPost = 'mask' in postUpdates;
              undoneActions.makePrivate = 'lock' in postUpdates;
            }
          }
        }
      }

      const targetUserId = Number(resolution.targetUserId);
      const profileReset = resolution.profileReset || {};
      const wantsProfileRestore = applied.resetDisplayName || applied.resetBio || applied.resetIcon || applied.removeHandleId;
      if ((applied.searchExclude || applied.freeze || wantsProfileRestore) && Number.isSafeInteger(targetUserId) && targetUserId > 0) {
        const targetUser = await this.db.getUserById(targetUserId);
        const updates = {};
        if (targetUser) {
          const digests = resolution.appliedDigests || {};
          if (applied.searchExclude && targetUser.shadow === true) updates.shadow = false;
          if (applied.freeze && targetUser.freeze != null &&
            (!digests.freezeReason || reasonDigest(String(targetUser.freeze)) === digests.freezeReason)) {
            updates.freeze = null;
          }
          if (applied.removeHandleId && targetUser.handle_id == null && typeof profileReset.handleId === 'string' && profileReset.handleId) {
            const holder = typeof this.db.getUserByHandleId === 'function' ? await this.db.getUserByHandleId(profileReset.handleId) : null;
            if (!holder || Number(holder.id) === targetUserId) { updates.handle_id = profileReset.handleId; }
          }
          if (applied.resetDisplayName && typeof profileReset.displayName === 'string' && targetUser.name === '') updates.name = profileReset.displayName;
          if (applied.resetBio && typeof profileReset.bio === 'string' && targetUser.me === '') updates.me = profileReset.bio;
          if (applied.resetIcon && 'iconData' in profileReset && targetUser.icon_data == null) updates.icon_data = profileReset.iconData;
        }
        if (Object.keys(updates).length > 0) {
          const updated = await modLog.operation(this.db, 'admin', adminId, 'undo_user_moderation', 'user', targetUserId, () => this.db.updateUserProfile(targetUserId, updates), 'failure');
          if (updated) {
            if ('shadow' in updates) {
              require('../utils/serialize').invalidateUserBriefCache(targetUserId);
              const timelineCacheManager = require('../utils/TimelineCacheManager');
              timelineCacheManager.updatePostAuthor(targetUserId, { shadow: false });
              timelineCacheManager.invalidateAuthorEntries(targetUserId);
            }
            if ('name' in updates || 'me' in updates || 'icon_data' in updates || 'handle_id' in updates) {
              require('../utils/serialize').invalidateUserBriefCache(targetUserId);
              require('../utils/TimelineCacheManager').invalidateAuthorEntries(targetUserId);
            }
            undoneActions.searchExclude = 'shadow' in updates;
            undoneActions.freeze = 'freeze' in updates;
            undoneActions.removeHandleId = 'handle_id' in updates;
            undoneActions.resetDisplayName = 'name' in updates;
            undoneActions.resetBio = 'me' in updates;
            undoneActions.resetIcon = 'icon_data' in updates;
          }
        } else {
          await modLog.record(this.db, 'admin', adminId, 'undo_user_moderation', 'user', targetUserId, 'skipped');
        }
      }

      const subjectId = Number(report.targetSnapshot?.subjectUser?.id ?? (report.targetKind === 'user' ? report.targetId : null));
      if (Number.isSafeInteger(subjectId) && subjectId > 0) {
        await require('./ReputationService').retractReportTrust(this.db, {
          reportId: report.id,
          userId: subjectId,
          targetKind: report.targetKind,
          targetId: report.targetId,
          reporterId: report.reporterUserId,
          adminId,
          reason: 'モデレート対応の取り消しに伴う実績の取消',
        });
      }

      const nextResolution = {
        ...resolution,
        undone: { by: Number(adminId), at: this.now().toISOString(), actions: undoneActions },
      };
      const updated = await modLog.operation(this.db, 'admin', adminId, 'undo_resolution', 'report', report.id, () => this.db.updateModerationReportResolution(report.id, nextResolution), 'failure');
      if (!updated) throw new Error('対応の取り消しを記録できませんでした');

      const apologyTargetId = Number.isSafeInteger(subjectId) && subjectId > 0 ? subjectId : targetUserId;
      const actuallyUndone = Object.values(undoneActions).some(Boolean);
      if (actuallyUndone && Number.isSafeInteger(apologyTargetId) && apologyTargetId > 0) {
        const subject = undoneActions.maskPost || undoneActions.makePrivate
          ? 'あなたのポストへの対応'
          : undoneActions.searchExclude || undoneActions.freeze
            ? 'あなたのアカウントへの対応'
            : '以前の対応';
        await modLog.operation(this.db, 'admin', adminId, 'moderation_undo_notice', 'user', apologyTargetId, () => createNotificationIfAllowed(this.db, {
          userId: apologyTargetId,
          type: 'moderation_action',
          fromUserId: null,
          message: `運営による審査を見直した結果、${subject}を取り消しました。以前の対応は誤りでした。ご迷惑をおかけし申し訳ありません。`,
          target: postExists && Number.isSafeInteger(postId) && postId > 0
            ? { kind: 'post', id: postId }
            : { kind: 'route', value: '#notifications' },
        }, { bypassBlockCheck: true }));
      }

      return updated;
    });
  }

  async resolveFreezeAppeal({ reportId, adminId, decision }) {
    let appeal;
    try { appeal = await this.db.getModerationReportById(reportId); } catch (error) {
      await modLog.record(this.db, 'admin', adminId, 'resolve_appeal', 'report', reportId, 'failure');
      throw error;
    }
    if (
      !appeal || appeal.assignmentType !== 'freeze_appeal' || appeal.status !== 'assigned' ||
      Number(appeal.assignedAdminId) !== Number(adminId)
    ) {
      throw new Error('この異議申し立てを対応する権限がありません');
    }
    await this.assertHandlerQualified(appeal, adminId);
    if (!['approved', 'rejected'].includes(decision)) {
      throw new Error('異議申し立ての判断が不正です');
    }

    const claimed = await this.db.claimModerationReport(appeal.id, adminId, this.now().toISOString());
    if (!claimed) throw new Error('異議申し立てはすでに別の管理者により処理されています');

    const appellantId = Number(appeal.reporterUserId);
    const action = decision === 'approved' ? 'appeal_approve' : 'appeal_reject';
    const resolved = await modLog.operation(this.db, 'admin', adminId, action, 'report', appeal.id, async () => {
      if (decision === 'approved') {
        const current = await this.db.getUserById(appellantId);
        if (!current) throw new Error('異議申し立て対象のユーザーが見つかりません');
        // 申し立て時と別の理由で凍結し直されていたら、その凍結は残す。
        const snapshotReason = appeal.targetSnapshot?.freezeReason;
        const sameFreeze = snapshotReason == null || current.freeze == null || String(current.freeze) === String(snapshotReason);
        if (sameFreeze) {
          const updated = await modLog.operation(this.db, 'admin', adminId, 'unfreeze', 'user', appellantId, () => this.db.updateUserProfile(appellantId, { freeze: null }), 'failure');
          if (!updated) throw new Error('異議申し立て対象のユーザーが見つかりません');
        } else {
          await modLog.record(this.db, 'admin', adminId, 'unfreeze', 'user', appellantId, 'skipped');
        }
      }
      const resolution = {
      appealDecision: decision,
      actionTaken: decision === 'approved',
      handledAt: this.now().toISOString(),
      };
      return this.db.resolveModerationReport(appeal.id, adminId, resolution);
    }, 'failure');
    if (!resolved) throw new Error('異議申し立てはすでに別の管理者により処理されています');

    await modLog.operation(this.db, 'admin', adminId, 'appeal_notice', 'user', appellantId, () => createNotificationIfAllowed(this.db, {
      userId: appellantId,
      type: decision === 'approved' ? 'appeal_approved' : 'appeal_rejected',
      target: { kind: 'route', value: '#notifications' },
    }));
    return resolved;
  }

  async resolveVerificationApplication({ reportId, adminId, decision }) {
    let application;
    try { application = await this.db.getModerationReportById(reportId); } catch (error) {
      await modLog.record(this.db, 'admin', adminId, 'resolve_verification', 'report', reportId, 'failure');
      throw error;
    }
    if (
      !application || application.assignmentType !== 'verification_application' || application.status !== 'assigned' ||
      Number(application.assignedAdminId) !== Number(adminId)
    ) {
      throw new Error('この認証申請を対応する権限がありません');
    }
    await this.assertHandlerQualified(application, adminId);
    if (!['approved', 'rejected'].includes(decision)) {
      throw new Error('認証申請の判断が不正です');
    }

    const applicantId = Number(application.reporterUserId);
    if (decision === 'approved') {
      const applicant = await this.db.getUserById(applicantId);
      if (!applicant) throw new Error('認証申請対象のユーザーが見つかりません');
      if (applicant.freeze) {
        throw Object.assign(new Error('凍結中のアカウントは認証できません'), { statusCode: 400 });
      }
    }

    const claimed = await this.db.claimModerationReport(application.id, adminId, this.now().toISOString());
    if (!claimed) throw new Error('認証申請はすでに別の管理者により処理されています');

    const action = decision === 'approved' ? 'verification_approve' : 'verification_reject';
    const resolved = await modLog.operation(this.db, 'admin', adminId, action, 'report', application.id, async () => {
      if (decision === 'approved') {
        const updated = await modLog.operation(this.db, 'admin', adminId, 'verify_user', 'user', applicantId, () => this.db.updateUserProfile(applicantId, { verify: true }), 'failure');
        if (!updated) throw new Error('認証申請対象のユーザーが見つかりません');
      }
      const resolution = {
      verificationDecision: decision,
      actionTaken: decision === 'approved',
      handledAt: this.now().toISOString(),
      };
      return this.db.resolveModerationReport(application.id, adminId, resolution);
    }, 'failure');
    if (!resolved) throw new Error('認証申請はすでに別の管理者により処理されています');

    if (decision === 'approved') {
      require('../utils/serialize').invalidateUserBriefCache(applicantId);
      require('../utils/TimelineCacheManager').updatePostAuthor(applicantId, { verify: true });
    }

    await modLog.operation(this.db, 'admin', adminId, 'verification_notice', 'user', applicantId, () => createNotificationIfAllowed(this.db, {
      userId: applicantId,
      type: decision === 'approved' ? 'verification_approved' : 'verification_rejected',
      target: { kind: 'route', value: '#notifications' },
    }));
    return resolved;
  }
}

module.exports = {
  ModerationReportService,
  REPORT_TARGET_KINDS,
  STRING_TARGET_KINDS,
  REPORT_DESCRIPTION_MAX_LENGTH,
  REPORT_REASSIGN_AFTER_MS,
};
