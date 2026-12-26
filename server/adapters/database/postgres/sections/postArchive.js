'use strict';

const appConfig = require('../../../../config');
const { extractViewContent } = require('../../../../utils/viewContent');
const { PostBodyArchiveStore, BLOCK_MAX_POSTS } = require('../../../../services/PostBodyArchive');

// アーカイブに失敗したポストを再試行対象から外す時間。
const POST_ARCHIVE_FAILURE_HOLD_HOURS = 24;

const methods = {
	_postArchiveStore() {
		if (!this._postBodyArchiveStore) {
			this._postBodyArchiveStore = new PostBodyArchiveStore(this.pool);
		}
		return this._postBodyArchiveStore;
	},

	_postArchiveReadMode() {
		const mode = appConfig.postArchive?.readMode;
		return mode === 'shadow' || mode === 'archive' ? mode : 'off';
	},

	_postArchiveActive() {
		return Boolean(appConfig.postArchive?.enabled) || this._postArchiveReadMode() !== 'off';
	},

	// 全文の行に対して、アーカイブ側の本文系を影で照合する（shadow）か差し替える（archive）。
	// アーカイブが無い・壊れている行は PostgreSQL 側の値のまま返す。
	async _applyPostBodyArchive(rows) {
		const mode = this._postArchiveReadMode();
		if (mode === 'off' || this._postArchiveUnavailable || !Array.isArray(rows) || rows.length === 0) {
			return rows;
		}
		const targets = rows.filter((row) => row && row.id != null && row.content !== undefined);
		if (targets.length === 0) return rows;
		let bodies;
		try {
			bodies = await this._postArchiveStore().getMany(targets.map((row) => row.id));
		} catch (error) {
			if (error?.code === '42P01') this._postArchiveUnavailable = true;
			console.warn('[post-archive] read failed, using PostgreSQL body:', error.message);
			return rows;
		}
		for (const row of targets) {
			const body = bodies.get(Number(row.id));
			if (!body) continue;
			if (mode === 'archive') {
				row.content = body.content;
				row.tags = body.tags;
				row.genres = body.genres;
				row.attachments = body.attachments;
				delete row.view_content;
				delete row.viewContent;
				this.postArchiveStats.archiveServed += 1;
			} else {
				this.postArchiveStats.shadowChecks += 1;
				const matches = body.content === (row.content || '')
					&& JSON.stringify(body.tags ?? null) === JSON.stringify(row.tags ?? null)
					&& JSON.stringify(body.genres ?? null) === JSON.stringify(row.genres ?? null)
					&& JSON.stringify(body.attachments ?? null) === JSON.stringify(row.attachments ?? null)
					&& (row.view_content == null || extractViewContent(body.content) === row.view_content);
				if (!matches) {
					this.postArchiveStats.shadowMismatches += 1;
					if (this.postArchiveStats.shadowMismatches <= 5) {
						console.warn(`[post-archive] shadow mismatch on post ${row.id}`);
					}
				}
			}
		}
		return rows;
	},

	// 本文が変わったポストのアーカイブ側を消す。アーカイブの表が無い DB では何もしない。
	async _invalidatePostBodyArchive(client, postId) {
		if (this._postArchiveUnavailable) return;
		try {
			await this._postArchiveStore().delete(client, postId);
		} catch (error) {
			if (error?.code === '42P01') {
				this._postArchiveUnavailable = true;
				return;
			}
			throw error;
		}
	},

	// 期限を過ぎたポストの本文系をアーカイブへ複製する。PostgreSQL 側は消さない。
	// バッチ全体を1トランザクションにすると、1件の決定的な失敗で全体が巻き戻り、
	// 同じ先頭バッチが毎回再試行されて後続が進まなくなる。ブロック単位の
	// トランザクションで進め、失敗したブロックは行単位に分けて、
	// 失敗した行だけ保持期限で後回しにする。
	async archiveColdPostBodies({ limit = null, coldAfterDays = null } = {}) {
		const cfg = appConfig.postArchive || {};
		const days = Math.max(1, Math.trunc(Number(coldAfterDays ?? cfg.coldAfterDays)) || 30);
		const batch = Math.min(5000, Math.max(1, Math.trunc(Number(limit ?? cfg.batchSize)) || 500));
		if (this._postArchiveUnavailable) return { archived: 0, candidates: 0, failed: 0 };
		const candidateSql = `
					 WHERE p.created_at < NOW() - ($1 || ' days')::interval
					   AND p.scheduled_at IS NULL
					   AND (p.archive_hold_until IS NULL OR p.archive_hold_until <= NOW())
					   AND NOT EXISTS (SELECT 1 FROM post_body_archive a WHERE a.post_id = p.id)`;
		let rows;
		try {
			({ rows } = await this.pool.query(
				`SELECT p.id, p.content, p.tags, p.genres, p.attachments
				 FROM posts p
				 ${candidateSql}
				 ORDER BY p.id ASC
				 LIMIT $2`,
				[String(days), batch],
			));
		} catch (error) {
			if (error?.code === '42P01') {
				this._postArchiveUnavailable = true;
				return { archived: 0, candidates: 0, failed: 0 };
			}
			throw error;
		}
		// 対象行をロックして現在の本文を読み直してから保存する。編集で保持期限が
		// 付いた行やアーカイブ済みの行は、この時点で対象から外れる。
		const archiveRows = async (targets) => this._withTransaction(async (client) => {
			const { rows: locked } = await client.query(
				`SELECT p.id, p.content, p.tags, p.genres, p.attachments
				 FROM posts p
				 ${candidateSql}
				   AND p.id = ANY($2::int[])
				 ORDER BY p.id ASC
				 FOR UPDATE OF p`,
				[String(days), targets.map((row) => Number(row.id))],
			);
			let storedTotal = 0;
			for (let offset = 0; offset < locked.length; offset += BLOCK_MAX_POSTS) {
				const { stored } = await this._postArchiveStore()
					.putBatch(client, locked.slice(offset, offset + BLOCK_MAX_POSTS));
				storedTotal += stored;
			}
			return storedTotal;
		});
		let archived = 0;
		let failed = 0;
		for (let offset = 0; offset < rows.length; offset += BLOCK_MAX_POSTS) {
			const block = rows.slice(offset, offset + BLOCK_MAX_POSTS);
			try {
				archived += await archiveRows(block);
				continue;
			} catch (error) {
				if (error?.code === '42P01') {
					this._postArchiveUnavailable = true;
					return { archived, candidates: rows.length, failed };
				}
			}
			for (const row of block) {
				try {
					archived += await archiveRows([row]);
				} catch (error) {
					if (error?.code === '42P01') {
						this._postArchiveUnavailable = true;
						return { archived, candidates: rows.length, failed };
					}
					failed += 1;
					console.warn(`[post-archive] failed to archive post ${row.id}, deferring:`, error.message);
					try {
						await this.pool.query(
							`UPDATE posts SET archive_hold_until = NOW() + ($1 || ' hours')::interval WHERE id = $2`,
							[String(POST_ARCHIVE_FAILURE_HOLD_HOURS), Number(row.id)],
						);
					} catch (holdError) {
						console.warn(`[post-archive] failed to defer post ${row.id}:`, holdError.message);
					}
				}
			}
		}
		return { archived, candidates: rows.length, failed };
	},
};

module.exports = { methods };
