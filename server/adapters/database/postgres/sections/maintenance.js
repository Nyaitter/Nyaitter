'use strict';

const {
	exportPostgresSnapshot,
	importPostgresSnapshot,
} = require('../../../../services/DataMigrationSql');
const { normalizeSnapshot } = require('../../../../services/DataMigrationService');
const { toIsoString } = require('./rowUtils');
const { pruneAffinityProjection } = require('./affinityProjection');

function retentionDeleteSql(table, keyColumn, condition) {
	if (!Array.isArray(keyColumn)) {
		return `DELETE FROM ${table} WHERE ${keyColumn} IN (SELECT ${keyColumn} FROM ${table} WHERE ${condition} LIMIT $2)`;
	}
	const keys = keyColumn.join(', ');
	const match = keyColumn.map(column => `target.${column} = picked.${column}`).join(' AND ');
	return `WITH picked AS MATERIALIZED (SELECT ${keys} FROM ${table} WHERE ${condition} LIMIT $2)
	        DELETE FROM ${table} target USING picked WHERE ${match}`;
}

const methods = {
	async exportDataSnapshot() {
		if (!this.pool) throw new Error('PostgreSQL adapter is not connected');
		return exportPostgresSnapshot(this.pool, 'postgres');
	},

	async importDataSnapshot(snapshot, options = {}) {
		if (!this.pool) throw new Error('PostgreSQL adapter is not connected');
		const result = await importPostgresSnapshot(this.pool, normalizeSnapshot(snapshot), options);
		// メッセージ別テーブルは書き込み側の正なので、スナップショットに含まれて
		// 投入済みなら作り直さない。テーブル分が無い古いスナップショットだけ、
		// 移行で入れ替えた group_dms に合わせて post から作り直す。
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows: existingMessages } = await this.pool.query('SELECT 1 FROM group_dm_messages LIMIT 1');
			if (existingMessages.length > 0) {
				this._clearGroupDmReadCache();
				return result;
			}
			await this.pool.query('DELETE FROM group_dm_messages');
			await this.pool.query(
				`INSERT INTO group_dm_messages (dm_id, seq, message_id, sender_id, body)
				 SELECT g.id, elem.ord - 1, elem.value ->> 'id',
				        CASE WHEN elem.value ->> 'userid' ~ '^-?[0-9]+$' THEN (elem.value ->> 'userid')::int END,
				        elem.value
				   FROM group_dms g
				  CROSS JOIN LATERAL jsonb_array_elements(
				          CASE WHEN jsonb_typeof(g.post) = 'array' THEN g.post ELSE '[]'::jsonb END
				        ) WITH ORDINALITY AS elem(value, ord)`,
			);
			// 作り直したテーブルに合わせて集約カラムも揃える（列が無い移行先では失敗させない）。
			await this.pool.query(
				`UPDATE group_dms
				    SET message_count = (SELECT COUNT(*)::int FROM group_dm_messages m WHERE m.dm_id = group_dms.id),
				        latest_message = (SELECT m.body FROM group_dm_messages m WHERE m.dm_id = group_dms.id ORDER BY m.seq DESC LIMIT 1)`,
			).catch(() => {});
		}
		this._clearGroupDmReadCache();
		return result;
	},

	async deleteExpiredRetentionRows({ modLogRetryBefore, modLogSuccessBefore, notificationsBefore, translationTermsBefore, translationsBefore, postEventsCompletedBefore, postEventsFailedBefore, deviceLoginBefore, accountRecoveryBefore, logsBefore, expiredBefore, groupDmSendRequestsBefore, groupHistoryBefore, batchSize = 1000 } = {}) {
		const limit = Math.max(1, Math.min(Math.trunc(Number(batchSize)) || 1000, 10000));
		// translations.created_at はエポックミリ秒のため、翻訳用語だけは数値の締め切りで比較する。
		const targets = [
			['modLogs', 'mod_logs', 'id', `action = 'moderate_post_retry' AND created_at < $1`, modLogRetryBefore],
			['modLogSuccess', 'mod_logs', 'id', `result = 'success' AND created_at < $1`, modLogSuccessBefore],
			['notifications', 'notifications', 'id', 'created_at < $1', notificationsBefore],
			['translationTerms', 'translation_terms', ['translation_id', 'term'], 'translation_id IN (SELECT id FROM translations WHERE created_at < $1)', translationTermsBefore,
				(cutoffIso) => String(new Date(cutoffIso).getTime())],
			['translations', 'translations', 'id', 'created_at < $1', translationsBefore,
				(cutoffIso) => String(new Date(cutoffIso).getTime())],
			['postEventsCompleted', 'post_events', 'id', `status = 'completed' AND processed_at < $1`, postEventsCompletedBefore],
			['postEventsFailed', 'post_events', 'id', `status = 'failed' AND created_at < $1`, postEventsFailedBefore],
			['deviceLoginRequests', 'device_login_requests', 'id', 'expires_at < $1', deviceLoginBefore],
			['accountRecoveryRequests', 'account_recovery_requests', 'id', `status IN ('blocked', 'expired', 'consumed') AND COALESCE(consumed_at, decided_at, started_at) < $1`, accountRecoveryBefore],
			['logs', 'logs', 'id', 'log_time < $1', logsBefore],
			['sessions', 'sessions', 'token', 'expires_at < $1', expiredBefore],
			['loginApprovals', 'login_approvals', 'id', 'expires_at < $1', expiredBefore],
			['groupInvites', 'group_invites', 'id', `status <> 'pending' AND COALESCE(responded_at, created_at) < $1`, groupHistoryBefore],
			['groupJoinRequests', 'group_join_requests', 'id', `status <> 'pending' AND COALESCE(reviewed_at, created_at) < $1`, groupHistoryBefore],
		];
		const counts = {};
		for (const [key, table, keyColumn, condition, cutoff, transformCutoff] of targets) {
			if (cutoff == null) { counts[key] = 0; continue; }
			const cutoffIso = toIsoString(cutoff) || new Date(cutoff).toISOString();
			const cutoffValue = transformCutoff ? transformCutoff(cutoffIso) : cutoffIso;
			const sql = retentionDeleteSql(table, keyColumn, condition);
			let total = 0;
			for (;;) {
				const { rowCount } = await this.pool.query(sql, [cutoffValue, limit]);
				const deleted = Number(rowCount) || 0;
				total += deleted;
				if (deleted < limit) break;
			}
			counts[key] = total;
		}
		// 冪等記録は複合主キーのため、キー列をまとめて照合して削除する。
		if (groupDmSendRequestsBefore == null) {
			counts.groupDmSendRequests = 0;
		} else {
			const cutoffIso = toIsoString(groupDmSendRequestsBefore) || new Date(groupDmSendRequestsBefore).toISOString();
			let total = 0;
			for (;;) {
				const { rowCount } = await this.pool.query(
					`DELETE FROM group_dm_send_requests
					 WHERE (dm_id, sender_id, request_id) IN (
					   SELECT dm_id, sender_id, request_id FROM group_dm_send_requests
					    WHERE created_at < $1
					    LIMIT $2
					 )`,
					[cutoffIso, limit],
				);
				const deleted = Number(rowCount) || 0;
				total += deleted;
				if (deleted < limit) break;
			}
			counts.groupDmSendRequests = total;
		}
		// キーコード証明はセッションとBotトークン単位の記録。消えた
		// セッションと消えた利用者の分は残さない。利用者全体とBotの行は残す。
		if (expiredBefore == null) {
			counts.dmE2eSessionStates = 0;
		} else {
			const cutoffIso = toIsoString(expiredBefore) || new Date(expiredBefore).toISOString();
			let total = 0;
			for (;;) {
				const { rowCount } = await this.pool.query(
					`DELETE FROM dm_e2e_session_state
					  WHERE (user_id, session_hash) IN (
					    SELECT s.user_id, s.session_hash FROM dm_e2e_session_state s
					     WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id = s.user_id)
					        OR (s.session_hash <> '' AND s.session_hash NOT LIKE 'bot:%' AND NOT EXISTS (
					              SELECT 1 FROM sessions sess
					               WHERE sess.user_id = s.user_id
					                 AND sess.token = s.session_hash
					                 AND sess.expires_at > $1))
					     LIMIT $2
					  )`,
					[cutoffIso, limit],
				);
				const deleted = Number(rowCount) || 0;
				total += deleted;
				if (deleted < limit) break;
			}
			counts.dmE2eSessionStates = total;
		}
		// 却下通知の記録は、対象ノートが消えた分だけ残さない。
		{
			let total = 0;
			for (;;) {
				const { rowCount } = await this.pool.query(
					`DELETE FROM reputation_notice_claims
					  WHERE notice_key IN (
					    SELECT notice_key FROM reputation_notice_claims
					     WHERE notice_key ~ '^note-rejected:[0-9]+$'
					       AND NOT EXISTS (
					             SELECT 1 FROM community_notes n
					              WHERE n.id::bigint = substring(notice_key from 15)::bigint)
					     LIMIT $1
					  )`,
					[limit],
				);
				const deleted = Number(rowCount) || 0;
				total += deleted;
				if (deleted < limit) break;
			}
			counts.reputationNoticeClaims = total;
		}
		// 親和性の射影だけを時刻索引から削除。保持下限はDB時刻に合わせる。
		if (expiredBefore != null) counts.postAffinityFeatures = await pruneAffinityProjection(this, limit);
		return counts;
	},
};

module.exports = { methods };
