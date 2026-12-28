'use strict';

const crypto = require('crypto');
const { parseJsonSafe, toIsoString } = require('./rowUtils');
const { normalizeUserRow } = require('./userRows');

const ASSIGNED_REPORT_ACCESS_SQL = `EXISTS (
  SELECT 1 FROM users u
  WHERE u.id = r.assigned_admin_id AND COALESCE(u.freeze, '') = ''
    AND CASE WHEN r.target_snapshot->'post'->>'groupId' IS NULL THEN u.admin = TRUE
      ELSE EXISTS (
        SELECT 1 FROM group_memberships gm
        JOIN groups g ON g.id = gm.group_id AND g.deleted_at IS NULL
        LEFT JOIN group_roles gr ON gr.id = gm.role_id AND gr.group_id = gm.group_id
        WHERE gm.user_id = u.id AND gm.status = 'active'
          AND g.id::text = r.target_snapshot->'post'->>'groupId'
          AND (g.owner_id = u.id OR (
            NOT (gr.is_system AND gr.name = 'owner') AND gr.permissions ? 'admin'
          ))
      )
    END
)`;

function normalizeModerationReportRow(row) {
	if (!row) return null;
	const excluded = parseJsonSafe(row.excluded_admin_ids ?? row.excludedAdminIds, []);
	const assignedAdminId = row.assigned_admin_id ?? row.assignedAdminId;
	return {
		id: Number(row.id),
		reporterUserId: Number(row.reporter_user_id ?? row.reporterUserId),
		targetKind: String(row.target_kind ?? row.targetKind),
		targetId: String(row.target_id ?? row.targetId),
		description: row.description || '',
		targetSnapshot: parseJsonSafe(row.target_snapshot ?? row.targetSnapshot, {}),
		assignmentType: String(row.assignment_type ?? row.assignmentType ?? 'report'),
		status: String(row.status || 'pending'),
		assignedAdminId: assignedAdminId == null ? null : Number(assignedAdminId),
		assignedAt: toIsoString(row.assigned_at ?? row.assignedAt),
		excludedAdminIds: Array.isArray(excluded) ? excluded.map(Number).filter(Number.isInteger) : [],
		resolution: parseJsonSafe(row.resolution, null),
		createdAt: toIsoString(row.created_at ?? row.createdAt),
		resolvedAt: toIsoString(row.resolved_at ?? row.resolvedAt),
		claimedAt: toIsoString(row.claimed_at ?? row.claimedAt),
	};
}

const methods = {
	async createModLog(input) {
		const m = require('../../modLogs'); const row = m.normalizeRecord(input, crypto.randomUUID());
		const inserted = await this.pool.query('INSERT INTO mod_logs (id, created_at, actor_type, actor_id, action, target_type, target_id, result) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT (id) DO NOTHING RETURNING id', [row.id,row.createdAt,row.actorType,row.actorId,row.action,row.targetType,row.targetId,row.result]);
		if (!inserted.rowCount) {
			const { rows } = await this.pool.query('SELECT id,created_at AS "createdAt",actor_type AS "actorType",actor_id AS "actorId",action,target_type AS "targetType",target_id AS "targetId",result FROM mod_logs WHERE id=$1', [row.id]);
			if (!rows[0] || !m.sameRecord(rows[0], row)) throw new Error('Mod log ID conflict');
		}
		return row;
	},

	async searchModLogs(input = {}) {
		const m = require('../../modLogs'); const q = m.query(input, 'postgres');
		const { rows } = await this.pool.query(q.sql, q.args);
		return m.page(rows.map(m.mapRow), q.limit);
	},

	async createModerationReport(reportData) {
		const now = reportData.createdAt ? toIsoString(reportData.createdAt) : new Date().toISOString();
		const assignmentType = ['freeze_appeal', 'verification_application'].includes(reportData.assignmentType)
			? reportData.assignmentType
			: 'report';
		const hasExplicitId = reportData.id != null && Number.isSafeInteger(Number(reportData.id)) && Number(reportData.id) > 0;

		const values = [
			Number(reportData.reporterUserId),
			String(reportData.targetKind),
			String(reportData.targetId),
			String(reportData.description || ''),
			JSON.stringify(reportData.targetSnapshot || {}),
			assignmentType,
			now,
		];

		const insertQuery = hasExplicitId
			? `INSERT INTO moderation_reports
				(id, reporter_user_id, target_kind, target_id, description, target_snapshot, assignment_type, status, excluded_admin_ids, created_at)
			   VALUES ($8, $1, $2, $3, $4, $5::jsonb, $6, 'pending', '[]'::jsonb, $7)
			   RETURNING *`
			: `INSERT INTO moderation_reports
				(reporter_user_id, target_kind, target_id, description, target_snapshot, assignment_type, status, excluded_admin_ids, created_at)
			   VALUES ($1, $2, $3, $4, $5::jsonb, $6, 'pending', '[]'::jsonb, $7)
			   RETURNING *`;

		if (hasExplicitId) {
			values.push(Number(reportData.id));
		}

		const { rows } = await this.pool.query(insertQuery, values);
		return normalizeModerationReportRow(rows[0]);
	},

	async getOpenModerationAppealByUserId(userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE reporter_user_id = $1 AND assignment_type = 'freeze_appeal' AND status <> 'resolved'
			 ORDER BY created_at DESC LIMIT 1`,
			[Number(userId)],
		);
		return normalizeModerationReportRow(rows[0]);
	},

	async getOpenModerationVerificationByUserId(userId) {
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE reporter_user_id = $1 AND assignment_type = 'verification_application' AND status <> 'resolved'
			 ORDER BY created_at DESC LIMIT 1`,
			[Number(userId)],
		);
		return normalizeModerationReportRow(rows[0]);
	},

	async getModerationReportById(reportId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM moderation_reports WHERE id = $1 LIMIT 1',
			[Number(reportId)],
		);
		return normalizeModerationReportRow(rows[0]);
	},

	async getOpenModerationReportByTarget(targetKind, targetId, options = {}) {
		const reporterUserId = options.reporterUserId != null ? Number(options.reporterUserId) : null;
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE target_kind = $1 AND target_id = $2 AND assignment_type = 'report' AND status IN ('pending', 'assigned')
			   AND ($3::int IS NULL OR reporter_user_id = $3)
			 ORDER BY created_at ASC, id ASC LIMIT 1`,
			[String(targetKind), String(targetId), reporterUserId],
		);
		return rows[0] ? normalizeModerationReportRow(rows[0]) : null;
	},

	async updateModerationReportSnapshot(reportId, targetSnapshot) {
		const { rows } = await this.pool.query(
			'UPDATE moderation_reports SET target_snapshot = $2::jsonb WHERE id = $1 RETURNING *',
			[Number(reportId), JSON.stringify(targetSnapshot || {})],
		);
		return rows[0] ? normalizeModerationReportRow(rows[0]) : null;
	},

	async listModerationReportsForAdmin(adminId, options = {}) {
		const status = options.status || 'assigned';
		const limit = Math.max(1, Math.min(Number(options.limit) || 50, 100));
		const offset = Math.max(0, Number(options.offset) || 0);
		const targetKind = options.targetKind ? String(options.targetKind) : null;
		const groupId = options.groupId != null ? String(options.groupId) : null;
		const { rows } = await this.pool.query(
			`SELECT r.* FROM moderation_reports r
			 WHERE assigned_admin_id = $1
			   AND ${ASSIGNED_REPORT_ACCESS_SQL}
			   AND ($2::text IS NULL OR status = $2)
			   AND ($5::text IS NULL OR target_kind = $5)
			   AND ($6::text IS NULL OR COALESCE(target_snapshot->'post'->>'groupId', '') = $6)
			 ORDER BY COALESCE(assigned_at, created_at) DESC, id DESC
			 LIMIT $3 OFFSET $4`,
			[Number(adminId), status || null, limit, offset, targetKind, groupId],
		);
		return rows.map(normalizeModerationReportRow);
	},

	async getModerationReportSummaryForAdmin(adminId, options = {}) {
		const status = options.status || 'assigned';
		const { rows } = await this.pool.query(
			`SELECT target_kind, COALESCE(target_snapshot->'post'->>'groupId', '') AS group_id, COUNT(*)::int AS total
			 FROM moderation_reports r
			 WHERE assigned_admin_id = $1 AND ($2::text IS NULL OR status = $2)
			   AND ${ASSIGNED_REPORT_ACCESS_SQL}
			 GROUP BY target_kind, group_id`,
			[Number(adminId), status || null],
		);
		const byTargetKind = {};
		const byGroup = {};
		let total = 0;
		for (const row of rows) {
			const n = Number(row.total || 0);
			total += n;
			byTargetKind[row.target_kind || ''] = (byTargetKind[row.target_kind || ''] || 0) + n;
			const key = row.group_id || '';
			byGroup[key] = (byGroup[key] || 0) + n;
		}
		return { total, by_target_kind: byTargetKind, by_group: byGroup };
	},

	async getModerationAdminWorkloads(excludedAdminIds = []) {
		const excluded = [...new Set((excludedAdminIds || []).map(Number).filter(Number.isInteger))];
		const { rows } = await this.pool.query(
			`SELECT u.id AS admin_id, COUNT(r.id)::int AS active_count
			 FROM users u
			 LEFT JOIN moderation_reports r
			   ON r.assigned_admin_id = u.id AND r.status = 'assigned'
			 WHERE u.admin = TRUE
			   AND u.admin_request_excluded = FALSE
			   AND COALESCE(u."freeze", '') = ''
			   AND NOT (u.id = ANY($1::int[]))
			 GROUP BY u.id`,
			[excluded],
		);
		return rows.map((row) => ({
			adminId: Number(row.admin_id),
			activeCount: Number(row.active_count || 0),
		}));
	},

	async setAdminRequestExcluded(userId, excluded) {
		const { rows } = await this.pool.query(
			'UPDATE users SET admin_request_excluded = $2 WHERE id = $1 AND admin = TRUE RETURNING *',
			[Number(userId), excluded],
		);
		const user = normalizeUserRow(rows[0]);
		if (user) this._updateCachedUser(user.id, { admin_request_excluded: Boolean(excluded) });
		return user;
	},

	async assignModerationReport(reportId, assignment = {}) {
		return this._withTransaction(async (client) => {
			const eligible = await client.query(
				`SELECT id FROM users WHERE id = $1 AND COALESCE("freeze", '') = ''
				   AND ((admin = TRUE AND admin_request_excluded = FALSE) OR $2::boolean) FOR UPDATE`,
				[Number(assignment.adminId), Boolean(assignment.groupModerator)],
			);
			if (!eligible.rows.length) return null;
			const existingRes = await client.query('SELECT * FROM moderation_reports WHERE id = $1 FOR UPDATE', [Number(reportId)]);
			const existing = existingRes.rows[0];
			if (!existing || existing.status === 'resolved') return null;

			if (Object.prototype.hasOwnProperty.call(assignment, 'expectedAdminId') &&
				existing.assigned_admin_id !== null &&
				Number(existing.assigned_admin_id) !== Number(assignment.expectedAdminId)) {
				return null;
			}

			const rawExistingExcluded = Array.isArray(existing.excluded_admin_ids) ? existing.excluded_admin_ids : parseJsonSafe(existing.excluded_admin_ids, []);
			const excluded = [...new Set((Array.isArray(assignment.excludedAdminIds) ? assignment.excludedAdminIds : rawExistingExcluded)
				.map(Number)
				.filter(Number.isInteger))];
			const assignedAt = assignment.assignedAt ? toIsoString(assignment.assignedAt) : new Date().toISOString();

			// スイープの SELECT を信用しない: read→write の窓で旧担当者が再claimすると無条件 UPDATE が lease を潰して二重対応になるため、assign 側で lease を CAS する。
			const claimStaleBefore = assignment.claimStaleBefore == null || assignment.claimStaleBefore === ''
				? null
				: toIsoString(assignment.claimStaleBefore);
			const claimClause = claimStaleBefore === null
				? ''
				: ' AND (claimed_at IS NULL OR claimed_at <= $5::timestamptz)';
			const values = [Number(reportId), Number(assignment.adminId), assignedAt, JSON.stringify(excluded)];
			if (claimStaleBefore !== null) values.push(claimStaleBefore);

			const { rows } = await client.query(
				`UPDATE moderation_reports
				 SET status = 'assigned', assigned_admin_id = $2,
					 assigned_at = $3,
					 excluded_admin_ids = $4::jsonb,
					 claimed_at = NULL
				 WHERE id = $1${claimClause}
				 RETURNING *`,
				values,
			);
			return normalizeModerationReportRow(rows[0]);
		});
	},

	async getOverdueModerationReports(cutoff, claimStaleBeforeIso = null, limit = 100) {
		const cutoffIso = toIsoString(cutoff);
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 100));
		// lease は SQL 側で除外する。JS フィルタだと read→assign の窓で再割り当てが走り二重対応が残る。
		const claimClause = claimStaleBeforeIso == null || claimStaleBeforeIso === ''
			? ''
			: 'AND (claimed_at IS NULL OR claimed_at <= $2::timestamptz)';
		const values = claimClause
			? [cutoffIso, toIsoString(claimStaleBeforeIso), safeLimit]
			: [cutoffIso, safeLimit];
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE status = 'assigned' AND assigned_at IS NOT NULL AND assigned_at <= $1::timestamptz
			 ${claimClause}
			 ORDER BY assigned_at ASC LIMIT $${values.length}`,
			values,
		);
		return rows.map(normalizeModerationReportRow);
	},

	async countModerationReportsForAdmin(adminId, status = 'assigned') {
		const { rows } = await this.pool.query(
			`SELECT COUNT(*)::int AS count FROM moderation_reports
			 WHERE assigned_admin_id = $1 AND ($2::text IS NULL OR status = $2)`,
			[Number(adminId), status || null],
		);
		return Number(rows[0]?.count || 0);
	},

	async getUnassignedModerationReports(limit = 100) {
		const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 100));
		const { rows } = await this.pool.query(
			`SELECT * FROM moderation_reports
			 WHERE status = 'pending'
			 ORDER BY created_at ASC, id ASC LIMIT $1`,
			[safeLimit],
		);
		return rows.map(normalizeModerationReportRow);
	},

	async claimModerationReport(reportId, adminId, claimedAtIso) {
		// 排他ロックではなく lease の更新なので freshness 条件は置かない:
		// 今の担当者が何度でも claim できないと、処理途中で失敗した管理者が期限まで再試行できない。
		const claimedAt = toIsoString(claimedAtIso) || new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE moderation_reports
			 SET claimed_at = $3
			 WHERE id = $1 AND status = 'assigned' AND assigned_admin_id = $2
			 RETURNING *`,
			[Number(reportId), Number(adminId), claimedAt],
		);
		return rows.length ? normalizeModerationReportRow(rows[0]) : null;
	},

	async resolveModerationReport(reportId, adminId, resolution) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`UPDATE moderation_reports
			 SET status = 'resolved', resolution = $3::jsonb, resolved_at = $4, claimed_at = NULL
			 WHERE id = $1 AND assigned_admin_id = $2 AND status = 'assigned'
			 RETURNING *`,
			[Number(reportId), Number(adminId), JSON.stringify(resolution || {}), now],
		);
		return normalizeModerationReportRow(rows[0]);
	},

	async updateModerationReportResolution(reportId, resolution) {
		const { rows } = await this.pool.query(
			`UPDATE moderation_reports
			 SET resolution = $2::jsonb
			 WHERE id = $1 AND status = 'resolved'
			 RETURNING *`,
			[Number(reportId), JSON.stringify(resolution || {})],
		);
		return normalizeModerationReportRow(rows[0]);
	},

	async addLog(entry) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO logs (scratch_id, nyaitter_id, masked_ip_uuid, log_time)
			 VALUES ($1, $2, $3, $4)
			 RETURNING id`,
			[entry.scratch_id || '', entry.nyaitter_id != null ? Number(entry.nyaitter_id) : null, entry.masked_ip_uuid || '', now],
		);
		return rows[0] ? { id: Number(rows[0].id) } : { success: true };
	},

	async getLogs(limit = 20, offset = 0) {
		const normalizedLimit = Math.max(1, Math.min(Number(limit) || 20, 100));
		const normalizedOffset = Math.max(0, Number(offset) || 0);
		const { rows } = await this.pool.query(
			`SELECT * FROM logs
			 ORDER BY log_time DESC, id DESC
			 LIMIT $1 OFFSET $2`,
			[normalizedLimit, normalizedOffset],
		);
		return rows.map((r) => ({
			id: Number(r.id),
			scratch_id: r.scratch_id,
			nyaitter_id: r.nyaitter_id != null ? Number(r.nyaitter_id) : null,
			masked_ip_uuid: r.masked_ip_uuid,
			log_time: toIsoString(r.log_time),
		}));
	},
};

module.exports = { methods };
