'use strict';

const crypto = require('crypto');
const { trackRemoval } = require('../AttachmentCleanup');
const { dmReactionTarget, sameDmReactionTarget, updateDmReactions } = require('../../../../utils/dmReactions');
const { normalizeDmReactions, applyDmReaction } = require('../../../../utils/dmReactions');
const { parseJsonSafe, toIsoString } = require('./rowUtils');

const GROUP_DM_READ_CACHE_TTL_MS = 2000;

const GROUP_DM_READ_CACHE_MAX_ENTRIES = 1000;

// migration 032 で追加した集約カラムが未作成の DB かどうか。
// コードだけ先にデプロイされた環境でも DM 一覧を 500 にしないための判定。
function isMissingGroupDmSummaryColumn(error) {
	return error?.code === '42703'
		|| /column .*message_count.* does not exist/i.test(error?.message || '')
		|| /column .*latest_message.* does not exist/i.test(error?.message || '');
}

function normalizeGroupDmRow(row, viewerId = null) {
	if (!row) return null;
	const member = parseJsonSafe(row.member, []);
	const unread = parseJsonSafe(row.unread, {});
	const time = toIsoString(row.time);
	const createdAt = toIsoString(row.created_at);
	const memberList = Array.isArray(member) ? member.map(Number).filter(Number.isInteger) : [];
	const accepted = Array.isArray(unread?._accepted)
		? unread._accepted.map(Number).filter(Number.isInteger)
		: memberList;

	// 一覧取得(getGroupDmsForUser)では post 全履歴を読まず、集約カラム
	// (message_count / latest_message)だけを受け取る。row.post がある経路
	// (getGroupDm など)は従来どおり全 post を返す。
	let post;
	if (row.post !== undefined) {
		const parsedPost = parseJsonSafe(row.post, []);
		post = Array.isArray(parsedPost) ? parsedPost : [];
	} else {
		const latest = row.latest_message !== undefined ? row.latest_message : row.latest_post;
		post = latest == null ? [] : [latest];
	}

	const rawMessageCount = row.message_count !== undefined && row.message_count !== null
		? Number(row.message_count)
		: post.length;
	const messageCount = Number.isFinite(rawMessageCount) ? rawMessageCount : post.length;

	const res = {
		id: String(row.id),
		host_id: Number(row.host_id ?? row.hostId),
		state_version: String(row.state_version),
		title: row.title || '',
		icon_data: row.icon_data || null,
		member: memberList,
		accepted,
		unread: typeof unread === 'object' && unread !== null ? unread : {},
		post,
		message_count: messageCount,
		time,
		created_at: createdAt,
	};
	if (viewerId != null) {
		res.unread_count = Number(res.unread[viewerId] ?? res.unread[String(viewerId)] ?? 0);
	}
	return res;
}

const methods = {
	async getDmList(userId) {
		const { rows } = await this.pool.query(
			'SELECT * FROM dm_channels WHERE participants @> ARRAY[$1]::int[]',
			[Number(userId)],
		);
		return rows.map((r) => ({
			id: r.id,
			participants: (r.participants || []).map(Number),
			created_at: toIsoString(r.created_at),
		}));
	},

	async getOrCreateDmChannel(userId1, userId2) {
		const u1 = Math.min(Number(userId1), Number(userId2));
		const u2 = Math.max(Number(userId1), Number(userId2));
		const channelId = `${u1}:${u2}`;
		const now = new Date().toISOString();

		const { rows } = await this.pool.query(
			`INSERT INTO dm_channels (id, participants, created_at)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (id) DO NOTHING
			 RETURNING *`,
			[channelId, [u1, u2], now],
		);

		if (rows.length > 0) {
			return {
				id: rows[0].id,
				participants: (rows[0].participants || []).map(Number),
				created_at: toIsoString(rows[0].created_at),
			};
		}

		const existing = await this.pool.query('SELECT * FROM dm_channels WHERE id = $1', [channelId]);
		return existing.rows[0] ? {
			id: existing.rows[0].id,
			participants: (existing.rows[0].participants || []).map(Number),
			created_at: toIsoString(existing.rows[0].created_at),
		} : null;
	},

	async getDmMessages(channelId, limit = 50, offset = 0) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		const { rows } = await this.pool.query(
			`SELECT * FROM dm_messages
			 WHERE channel_id = $1
			 ORDER BY sent_at DESC
			 LIMIT $2 OFFSET $3`,
			[String(channelId), safeLimit, safeOffset],
		);
		return rows.map((r) => ({
			id: Number(r.id),
			channelId: r.channel_id,
			channel_id: r.channel_id,
			senderId: Number(r.sender_id),
			sender_id: Number(r.sender_id),
			content: r.content,
			sentAt: toIsoString(r.sent_at),
			sent_at: toIsoString(r.sent_at),
			readAt: toIsoString(r.read_at),
			read_at: toIsoString(r.read_at),
		}));
	},

	async sendDmMessage(channelId, senderId, content, meta = {}) {
		const now = meta?.sentAt ? toIsoString(meta.sentAt) : new Date().toISOString();
		const hasExplicitId = meta?.id != null && Number.isSafeInteger(Number(meta.id)) && Number(meta.id) > 0;

		const values = [String(channelId), Number(senderId), String(content || ''), now];
		const insertQuery = hasExplicitId
			? `INSERT INTO dm_messages (id, channel_id, sender_id, content, sent_at)
			   VALUES ($5, $1, $2, $3, $4)
			   RETURNING *`
			: `INSERT INTO dm_messages (channel_id, sender_id, content, sent_at)
			   VALUES ($1, $2, $3, $4)
			   RETURNING *`;

		if (hasExplicitId) {
			values.push(Number(meta.id));
		}

		const { rows } = await this.pool.query(insertQuery, values);
		const row = rows[0];
		return row ? {
			id: Number(row.id),
			channelId: row.channel_id,
			channel_id: row.channel_id,
			senderId: Number(row.sender_id),
			sender_id: Number(row.sender_id),
			content: row.content,
			sentAt: toIsoString(row.sent_at),
			sent_at: toIsoString(row.sent_at),
			readAt: toIsoString(row.read_at),
			read_at: toIsoString(row.read_at),
		} : null;
	},

	async markDmMessagesAsRead(channelId, userId) {
		const now = new Date().toISOString();
		await this.pool.query(
			`UPDATE dm_messages SET read_at = $3
			 WHERE channel_id = $1 AND sender_id != $2 AND read_at IS NULL`,
			[String(channelId), Number(userId), now],
		);
	},

	async getUnreadDmCount(userId) {
		const { rows } = await this.pool.query(
			// participants @> ARRAY[$1] は整数配列の GIN 索引 (gin(participants)) を利用できる形。
			`SELECT COUNT(*)::int as count FROM dm_messages m
			 JOIN dm_channels c ON c.id = m.channel_id
			 WHERE c.participants @> ARRAY[$1]::int[]
			   AND m.sender_id != $1
			   AND m.read_at IS NULL`,
			[Number(userId)],
		);
		return Number(rows[0]?.count || 0);
	},

	_clearGroupDmReadCache() {
		this.groupDmReadCacheGeneration += 1;
		this.groupDmReadCache.clear();
	},

	// グループ DM のメッセージ別テーブル (migration 069)。
	// 書き込みは post とこのテーブルへ二重に行い、窓・スライス系の読み取りは
	// このテーブルから返す。テーブル未作成の環境では post 側で処理する。
	async _groupDmMessagesTableReady(client) {
		const cached = this._groupDmMessagesTableState;
		if (cached && (cached.ready || Date.now() - cached.checkedAt < 60000)) return cached.ready;
		let ready = false;
		try {
			const { rows } = await client.query(
				"SELECT 1 FROM information_schema.tables WHERE table_name = 'group_dm_messages' LIMIT 1",
			);
			ready = rows.length > 0;
		} catch (_) {
			ready = false;
		}
		this._groupDmMessagesTableState = { ready, checkedAt: Date.now() };
		return ready;
	},

	async _insertGroupDmMessages(client, dmId, startSeq, messages) {
		const CHUNK = 200;
		for (let offset = 0; offset < messages.length; offset += CHUNK) {
			const slice = messages.slice(offset, offset + CHUNK);
			const placeholders = [];
			const params = [];
			slice.forEach((message, index) => {
				const base = params.length;
				placeholders.push(`($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}::jsonb)`);
				params.push(
					String(dmId),
					startSeq + offset + index,
					message?.id != null ? String(message.id) : null,
					message?.userid != null && Number.isInteger(Number(message.userid)) ? Number(message.userid) : null,
					JSON.stringify(message ?? null),
				);
			});
			await client.query(
				`INSERT INTO group_dm_messages (dm_id, seq, message_id, sender_id, body)
				 VALUES ${placeholders.join(', ')}
				 ON CONFLICT (dm_id, seq) DO UPDATE
				 SET message_id = EXCLUDED.message_id, sender_id = EXCLUDED.sender_id, body = EXCLUDED.body`,
				params,
			);
		}
	},

	async _syncGroupDmMessages(client, dmId, posts) {
		if (!(await this._groupDmMessagesTableReady(client))) return;
		await client.query('DELETE FROM group_dm_messages WHERE dm_id = $1', [String(dmId)]);
		const list = Array.isArray(posts) ? posts : [];
		if (list.length > 0) await this._insertGroupDmMessages(client, dmId, 0, list);
	},

	async _appendGroupDmMessages(client, dmId, startSeq, messages) {
		if (!Array.isArray(messages) || messages.length === 0) return;
		if (!(await this._groupDmMessagesTableReady(client))) return;
		await this._insertGroupDmMessages(client, dmId, startSeq, messages);
	},

	_cachedGroupDmRead(key, loader) {
		const now = Date.now();
		const cached = this.groupDmReadCache.get(key);
		if (cached && cached.expiresAt > now) return cached.value;
		if (cached) this.groupDmReadCache.delete(key);

		if (this.groupDmReadCache.size >= GROUP_DM_READ_CACHE_MAX_ENTRIES) {
			for (const [cachedKey, entry] of this.groupDmReadCache) {
				if (entry.expiresAt <= now) this.groupDmReadCache.delete(cachedKey);
			}
			if (this.groupDmReadCache.size >= GROUP_DM_READ_CACHE_MAX_ENTRIES) {
				const oldestKey = this.groupDmReadCache.keys().next().value;
				if (oldestKey !== undefined) this.groupDmReadCache.delete(oldestKey);
			}
		}

		const generation = this.groupDmReadCacheGeneration;
		const promise = Promise.resolve()
			.then(loader)
			.then((value) => {
				if (
					this.groupDmReadCacheGeneration === generation
					&& this.groupDmReadCache.get(key)?.value === promise
				) {
					this.groupDmReadCache.set(key, {
						value,
						expiresAt: Date.now() + GROUP_DM_READ_CACHE_TTL_MS,
					});
				}
				return value;
			})
			.catch((error) => {
				if (this.groupDmReadCache.get(key)?.value === promise) this.groupDmReadCache.delete(key);
				throw error;
			});
		this.groupDmReadCache.set(key, {
			value: promise,
			expiresAt: Date.now() + GROUP_DM_READ_CACHE_TTL_MS,
		});
		return promise;
	},

	async getGroupDmsForUser(userId, { limit = 50, offset = 0 } = {}) {
		const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 100);
		const safeOffset = Math.max(Number(offset) || 0, 0);
		return this._cachedGroupDmRead(`list:${Number(userId)}:${safeLimit}:${safeOffset}`, async () => {
			// 会話の全メッセージ(post)は一覧では不要。末尾メッセージと件数のみ取得する。
			// member @> ARRAY[$1] は整数配列の GIN 索引 (gin(member)) を利用できる形。
			let rows;
			try {
				({ rows } = await this.pool.query(
					`SELECT id, host_id, title, member, unread, time, created_at,
					        message_count,
					        latest_message
					   FROM group_dms
					  WHERE member @> ARRAY[$1]::int[]
					  ORDER BY time DESC LIMIT $2 OFFSET $3`,
					[Number(userId), safeLimit, safeOffset],
				));
			} catch (error) {
				if (!isMissingGroupDmSummaryColumn(error)) throw error;
				// migration 032 未適用の DB: 集約カラムを使わず従来どおり post 全件から組み立てる。
				if (!this._groupDmSummaryFallbackWarned) {
					this._groupDmSummaryFallbackWarned = true;
					console.warn('[PostgresAdapter] group_dms の message_count/latest_message が未作成です。migration 032 を適用してください。DM 一覧は post 取得にフォールバックします。');
				}
				({ rows } = await this.pool.query(
					`SELECT * FROM group_dms
					  WHERE member @> ARRAY[$1]::int[]
					  ORDER BY time DESC LIMIT $2 OFFSET $3`,
					[Number(userId), safeLimit, safeOffset],
				));
			}
			return rows.map((row) => normalizeGroupDmRow(row, Number(userId)));
		});
	},

	async getGroupDmVisibilityDataForUser(userId, dmIds = null) {
		const ids = dmIds == null ? null : [...new Set(dmIds.map(String))].sort();
		if (ids?.length === 0) return [];
		const cacheKey = ids ? `visibility:${Number(userId)}:${JSON.stringify(ids)}` : `visibility:${Number(userId)}`;
		return this._cachedGroupDmRead(cacheKey, async () => {
			// 未読分の著者だけを返す。退出済みの送信者の判定に使う。
			const unreadAuthorsExpr = await this._groupDmMessagesTableReady(this.pool)
				? `COALESCE((SELECT array_agg(DISTINCT sender_id) FROM (
						SELECT sender_id FROM group_dm_messages
						 WHERE dm_id = group_dms.id AND sender_id IS NOT NULL
						 ORDER BY seq DESC LIMIT (group_dms.unread ->> $2)::int
					) tail), ARRAY[]::int[])`
				: `COALESCE((SELECT array_agg(DISTINCT author_id) FROM (
						SELECT (elem ->> 'userid')::int AS author_id
						  FROM jsonb_array_elements(group_dms.post) WITH ORDINALITY AS t(elem, ord)
						 WHERE ord > jsonb_array_length(group_dms.post) - (group_dms.unread ->> $2)::int
						   AND elem ->> 'userid' ~ '^[0-9]+$'
					) tail), ARRAY[]::int[])`;
			const { rows } = await this.pool.query(
				`SELECT id, member, unread, ${unreadAuthorsExpr} AS unread_author_ids FROM group_dms WHERE member @> ARRAY[$1]::int[] AND (unread ->> $2) ~ '^[0-9]+$' AND (unread ->> $2)::int > 0${ids ? ' AND id = ANY($3::text[])' : ''}`,
				ids ? [Number(userId), String(userId), ids] : [Number(userId), String(userId)],
			);
			return rows.map((row) => ({
				id: String(row.id),
				member: (row.member || []).map(Number),
				accepted: (() => {
					const unread = typeof row.unread === 'object' && row.unread !== null
						? row.unread
						: parseJsonSafe(row.unread, {});
					return Array.isArray(unread._accepted) ? unread._accepted.map(Number) : (row.member || []).map(Number);
				})(),
				unread: typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {}),
				unread_author_ids: (row.unread_author_ids || []).map(Number).filter(Number.isInteger),
			}));
		});
	},

	async getGroupDm(dmId) {
		if (!dmId) return null;
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = await this.pool.query(
				`SELECT id, host_id, title, icon_data, member, unread, time, created_at, state_version, message_count, latest_message
				   FROM group_dms WHERE id = $1 LIMIT 1`,
				[String(dmId)],
			);
			if (!rows[0]) return null;
			const { rows: msgRows } = await this.pool.query(
				'SELECT body FROM group_dm_messages WHERE dm_id = $1 ORDER BY seq',
				[String(dmId)],
			);
			return normalizeGroupDmRow({ ...rows[0], post: msgRows.map((row) => row.body) });
		}
		const { rows } = await this.pool.query(
			'SELECT * FROM group_dms WHERE id = $1 LIMIT 1',
			[String(dmId)],
		);
		return normalizeGroupDmRow(rows[0] || null);
	},

	// 会話の窓取得用メタ情報。post 全件は読まず、件数だけを返す。
	// forCall の場合は通話の参加判定に要る列だけを読み、読み取りキャッシュに相乗りする。
	async getGroupDmWindowMeta(dmId, { forCall = false } = {}) {
		if (!dmId) return null;
		if (forCall) {
			return this._cachedGroupDmRead(`callmeta:${String(dmId)}`, async () => {
				let row;
				try {
					({ rows: [row] } = await this.pool.query(
						`SELECT id, host_id, title, member, unread, time, created_at, state_version, message_count
						   FROM group_dms WHERE id = $1 LIMIT 1`,
						[String(dmId)],
					));
				} catch (error) {
					if (!isMissingGroupDmSummaryColumn(error)) throw error;
					({ rows: [row] } = await this.pool.query(
						`SELECT id, host_id, title, member, unread, time, created_at, state_version
						   FROM group_dms WHERE id = $1 LIMIT 1`,
						[String(dmId)],
					));
					if (row) row.message_count = 0;
				}
				if (!row) return null;
				return normalizeGroupDmRow({ ...row, post: undefined, latest_message: null });
			});
		}
		let row;
		const totalCountExpr = await this._groupDmMessagesTableReady(this.pool)
			? '(SELECT COUNT(*)::int FROM group_dm_messages WHERE dm_id = group_dms.id)'
			: 'jsonb_array_length(post)';
		try {
			({ rows: [row] } = await this.pool.query(
				`SELECT id, host_id, title, icon_data, member, unread, time, created_at, state_version,
				        message_count, ${totalCountExpr} AS total_count
				   FROM group_dms WHERE id = $1 LIMIT 1`,
				[String(dmId)],
			));
		} catch (error) {
			if (!isMissingGroupDmSummaryColumn(error)) throw error;
			({ rows: [row] } = await this.pool.query(
				`SELECT id, host_id, title, icon_data, member, unread, time, created_at, state_version,
				        ${totalCountExpr} AS total_count
				   FROM group_dms WHERE id = $1 LIMIT 1`,
				[String(dmId)],
			));
			if (row) row.message_count = row.total_count;
		}
		if (!row) return null;
		const dm = normalizeGroupDmRow({ ...row, post: undefined, latest_message: null });
		dm.total_count = Number(row.total_count) || 0;
		return dm;
	},

	// メッセージ列の [start, end]（両端含む）の範囲だけを返す。
	async getGroupDmMessageSlice(dmId, start, end) {
		const s = Math.max(0, Math.floor(Number(start)) || 0);
		const e = Math.floor(Number(end));
		if (!Number.isFinite(e) || e < s) return [];
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = await this.pool.query(
				'SELECT body FROM group_dm_messages WHERE dm_id = $1 AND seq >= $2 AND seq <= $3 ORDER BY seq',
				[String(dmId), s, e],
			);
			return rows.map((row) => row.body);
		}
		const { rows } = await this.pool.query(
			`SELECT jsonb_path_query_array(post, '$[${s} to ${e}]') AS slice FROM group_dms WHERE id = $1`,
			[String(dmId)],
		);
		return Array.isArray(rows[0]?.slice) ? rows[0].slice : [];
	},

	// 全メッセージの userid 値（重複あり、順序保持）を返す。著者集合の判定用。
	// start/end 指定時はその範囲（両端含む）の分だけを返す。
	async getGroupDmAuthorIds(dmId, start = null, end = null) {
		let range = null;
		if (start != null && end != null) {
			const s = Math.max(0, Math.floor(Number(start)) || 0);
			const e = Math.floor(Number(end));
			if (!Number.isFinite(e) || e < s) return [];
			range = { s, e };
		}
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = range
				? await this.pool.query(
					'SELECT array_agg(sender_id ORDER BY seq) FILTER (WHERE sender_id IS NOT NULL) AS ids FROM group_dm_messages WHERE dm_id = $1 AND seq >= $2 AND seq <= $3',
					[String(dmId), range.s, range.e],
				)
				: await this.pool.query(
					'SELECT array_agg(sender_id ORDER BY seq) FILTER (WHERE sender_id IS NOT NULL) AS ids FROM group_dm_messages WHERE dm_id = $1',
					[String(dmId)],
				);
			return Array.isArray(rows[0]?.ids) ? rows[0].ids : [];
		}
		const path = range ? `$[${range.s} to ${range.e}].userid` : '$[*].userid';
		const { rows } = await this.pool.query(
			`SELECT jsonb_path_query_array(post, '${path}') AS ids FROM group_dms WHERE id = $1`,
			[String(dmId)],
		);
		return Array.isArray(rows[0]?.ids) ? rows[0].ids : [];
	},

	// 候補著者だけの発言件数を返す。全履歴の著者ID列は返さない。
	async getGroupDmAuthorCounts(dmId, authorIds, start = null, end = null) {
		const counts = new Map();
		const ids = [...new Set((authorIds || []).map(Number).filter(Number.isInteger))];
		if (ids.length === 0) return counts;
		let range = null;
		if (start != null && end != null) {
			const s = Math.max(0, Math.floor(Number(start)) || 0);
			const e = Math.floor(Number(end));
			if (!Number.isFinite(e) || e < s) return counts;
			range = { s, e };
		}
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = range
				? await this.pool.query(
					'SELECT sender_id, COUNT(*)::int AS n FROM group_dm_messages WHERE dm_id = $1 AND sender_id = ANY($2::int[]) AND seq >= $3 AND seq <= $4 GROUP BY sender_id',
					[String(dmId), ids, range.s, range.e],
				)
				: await this.pool.query(
					'SELECT sender_id, COUNT(*)::int AS n FROM group_dm_messages WHERE dm_id = $1 AND sender_id = ANY($2::int[]) GROUP BY sender_id',
					[String(dmId), ids],
				);
			for (const row of rows) counts.set(Number(row.sender_id), Number(row.n) || 0);
			return counts;
		}
		const { rows } = range
			? await this.pool.query(
				`SELECT (e.value->>'userid')::int AS sender_id, COUNT(*)::int AS n
				   FROM group_dms, jsonb_array_elements(post) WITH ORDINALITY AS e(value, ord)
				  WHERE group_dms.id = $1 AND (e.value->>'userid') ~ '^-?[0-9]+$'
				    AND (e.value->>'userid')::int = ANY($2::int[])
				    AND e.ord - 1 >= $3 AND e.ord - 1 <= $4
				  GROUP BY sender_id`,
				[String(dmId), ids, range.s, range.e],
			)
			: await this.pool.query(
				`SELECT (e->>'userid')::int AS sender_id, COUNT(*)::int AS n
				   FROM group_dms, jsonb_array_elements(post) e
				  WHERE group_dms.id = $1 AND (e->>'userid') ~ '^-?[0-9]+$'
				    AND (e->>'userid')::int = ANY($2::int[])
				  GROUP BY sender_id`,
				[String(dmId), ids],
			);
		for (const row of rows) counts.set(Number(row.sender_id), Number(row.n) || 0);
		return counts;
	},

	// 指定 ID のうち会話内に実在するものの集合を返す。
	async getGroupDmExistingMessageIds(dmId, messageIds) {
		const ids = [...new Set((messageIds || []).map(String))];
		const existing = new Set();
		if (ids.length === 0) return existing;
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = await this.pool.query(
				'SELECT DISTINCT message_id AS id FROM group_dm_messages WHERE dm_id = $1 AND message_id = ANY($2::text[])',
				[String(dmId), ids],
			);
			for (const row of rows) existing.add(row.id);
			return existing;
		}
		if (ids.length > 32) {
			const { rows } = await this.pool.query(
				`SELECT DISTINCT e->>'id' AS id FROM group_dms, jsonb_array_elements(post) e
				  WHERE group_dms.id = $1 AND (e->>'id') = ANY($2::text[])`,
				[String(dmId), ids],
			);
			for (const row of rows) existing.add(row.id);
			return existing;
		}
		await Promise.all(ids.map(async (messageId) => {
			const { rows } = await this.pool.query(
				`SELECT jsonb_path_exists(post, '$[*] ? (@.id == $x)', $2::jsonb) AS ex FROM group_dms WHERE id = $1`,
				[String(dmId), JSON.stringify({ x: messageId })],
			);
			if (rows[0]?.ex) existing.add(messageId);
		}));
		return existing;
	},

	// メッセージ ID の配列内位置（0始まり）。無ければ -1。
	async getGroupDmMessageIndex(dmId, messageId) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const { rows } = await this.pool.query(
				'SELECT seq FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 ORDER BY seq LIMIT 1',
				[String(dmId), String(messageId)],
			);
			return rows[0] ? Number(rows[0].seq) : -1;
		}
		const { rows } = await this.pool.query(
			`SELECT (ord - 1)::int AS idx FROM group_dms, jsonb_array_elements(post) WITH ORDINALITY AS t(e, ord)
			  WHERE group_dms.id = $1 AND (e->>'id') = $2 LIMIT 1`,
			[String(dmId), String(messageId)],
		);
		return rows[0] ? Number(rows[0].idx) : -1;
	},

	async createGroupDm(dmData) {
		const hostId = Number(dmData.hostId);
		const member = Array.from(new Set((dmData.member || [hostId]).map(Number).filter(Number.isInteger)));
		const id = crypto.randomUUID();
		const now = new Date().toISOString();
		const title = String(dmData.title || '');
		const unreadObj = dmData.unread && typeof dmData.unread === 'object' ? { ...dmData.unread } : {};
		if (Array.isArray(dmData.accepted)) {
			unreadObj._accepted = dmData.accepted.map(Number).filter(Number.isInteger);
		}

		const { rows } = await this.pool.query(
			`INSERT INTO group_dms (id, host_id, title, member, post, unread, time, created_at)
			 VALUES ($1, $2, $3, $4::int[], '[]'::jsonb, $5::jsonb, $6, $6)
			 RETURNING *`,
			[id, hostId, title, member, JSON.stringify(unreadObj), now],
		);
		this._clearGroupDmReadCache();
		return normalizeGroupDmRow(rows[0], hostId);
	},

	async updateGroupDm(dmId, updates, expectedPost = undefined, expectedState = undefined) {
		const sets = [];
		const values = [];
		let i = 1;

		if (updates.title !== undefined) {
			sets.push(`title = $${i++}`);
			values.push(String(updates.title));
		}
		if (updates.icon_data !== undefined) {
			sets.push(`icon_data = $${i++}`);
			values.push(updates.icon_data == null ? null : String(updates.icon_data));
		}
		if (updates.member !== undefined) {
			const memberSet = Array.from(new Set(updates.member.map(Number).filter(Number.isInteger)));
			sets.push(`member = $${i++}::int[]`);
			values.push(memberSet);
		}
		if (updates.host_id !== undefined || updates.hostId !== undefined) {
			sets.push(`host_id = $${i++}`);
			values.push(Number(updates.host_id ?? updates.hostId));
		}
		if (updates.post !== undefined) {
			const postPlaceholder = `$${i++}`;
			sets.push(`post = ${postPlaceholder}::jsonb`);
			// 一覧用の集約カラムも同時に更新する。
			sets.push(`message_count = jsonb_array_length(${postPlaceholder}::jsonb)`);
			sets.push(`latest_message = CASE WHEN jsonb_array_length(${postPlaceholder}::jsonb) > 0 THEN (${postPlaceholder}::jsonb) -> -1 ELSE NULL END`);
			values.push(JSON.stringify(updates.post));
		}
		if (updates.unread !== undefined) {
			sets.push(`unread = $${i++}::jsonb`);
			values.push(JSON.stringify(updates.unread));
		} else if (updates.accepted !== undefined) {
			sets.push(`unread = jsonb_set(COALESCE(unread, '{}'::jsonb), '{_accepted}', $${i++}::jsonb)`);
			values.push(JSON.stringify(Array.from(new Set(updates.accepted.map(Number).filter(Number.isInteger)))));
		}
		if (updates.time !== undefined) {
			sets.push(`time = $${i++}`);
			values.push(toIsoString(updates.time));
		}

		if (sets.length === 0) {
			this._clearGroupDmReadCache();
			return this.getGroupDm(dmId);
		}

		values.push(String(dmId));
		let condition = '';
		const expectedPostFromTable = expectedPost !== undefined && await this._groupDmMessagesTableReady(this.pool);
		if (expectedPost !== undefined) {
			values.push(JSON.stringify(expectedPost));
			condition += expectedPostFromTable
				? ` AND COALESCE((SELECT jsonb_agg(body ORDER BY seq) FROM group_dm_messages WHERE dm_id = $${i}), '[]'::jsonb) = $${values.length}::jsonb`
				: ` AND post = $${values.length}::jsonb`;
		}
		if (expectedState) {
			values.push(Number(expectedState.host_id), expectedState.member, JSON.stringify(expectedState.accepted));
			condition += ` AND host_id = $${values.length - 2} AND member = $${values.length - 1}::int[] AND COALESCE(unread->'_accepted', to_jsonb(member)) = $${values.length}::jsonb`;
			values.push(String(expectedState.state_version));
			condition += ` AND state_version = $${values.length}::bigint`;
		}
		const rows = await this._withTransaction(async (client) => {
			const { rows: updatedRows } = await client.query(
				`UPDATE group_dms SET ${sets.join(', ')} WHERE id = $${i}${condition} RETURNING *`,
				values,
			);
			if (updatedRows[0] && updates.post !== undefined) {
				await trackRemoval(client);
				await this._syncGroupDmMessages(client, dmId, updates.post);
			}
			return updatedRows;
		});
		this._clearGroupDmReadCache();
		if (!rows[0]) return null;
		// テーブルが正の環境では、post 列でなくテーブルから組み立てた行を返す。
		if (await this._groupDmMessagesTableReady(this.pool)) {
			return this.getGroupDm(dmId);
		}
		return normalizeGroupDmRow(rows[0]);
	},

	async editGroupDmMessage(dmId, messageId, userId, content, e2e = null) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			return this._editGroupDmMessageFromTable(dmId, messageId, userId, content, e2e);
		}
		return this._editGroupDmMessageLegacy(dmId, messageId, userId, content, e2e);
	},

	// メッセージ別テーブルを正とする編集経路。全履歴は読まず、対象の行だけを書き換える。
	async _editGroupDmMessageFromTable(dmId, messageId, userId, content, e2e = null) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT member, unread FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			if (!(row.member || []).map(Number).includes(Number(userId))) return { error: 'forbidden' };
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted : row.member;
			if (!accepted.map(Number).includes(Number(userId))) return { error: 'forbidden' };
			const { rows: msgRows } = await client.query(
				'SELECT seq, body FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 ORDER BY seq LIMIT 1',
				[String(dmId), String(messageId)],
			);
			if (!msgRows[0]) return { error: 'not_found' };
			const message = msgRows[0].body;
			if (Number(message.userid) !== Number(userId) || message.type !== 'user' || message.deleted || message.deleted_at) return { error: 'forbidden' };
			if (Boolean(message.e2e) !== Boolean(e2e)) return { error: 'forbidden' };
			const edited = e2e
				? { ...message, content: '', e2e, edited_at: new Date().toISOString() }
				: { ...message, content, edited_at: new Date().toISOString() };
			await client.query(
				'UPDATE group_dm_messages SET body = $3::jsonb WHERE dm_id = $1 AND seq = $2',
				[String(dmId), msgRows[0].seq, JSON.stringify(edited)],
			);
			// 最終メッセージの編集では集約カラムも合わせる。世代は従来どおり
			// 編集ごとに進める（トリガーは集約列の変化では進めないため明示加算）。
			const { rows: tailRows } = await client.query(
				'SELECT body FROM group_dm_messages WHERE dm_id = $1 ORDER BY seq DESC LIMIT 1',
				[String(dmId)],
			);
			await client.query(
				'UPDATE group_dms SET latest_message = $2::jsonb, state_version = state_version + 1 WHERE id = $1',
				[String(dmId), JSON.stringify(tailRows[0]?.body ?? null)],
			);
			return { message: edited, member: row.member.filter((id) => accepted.map(Number).includes(Number(id))) };
		});
		this._clearGroupDmReadCache();
		return result;
	},

	async _editGroupDmMessageLegacy(dmId, messageId, userId, content, e2e = null) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT * FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			if (!(row.member || []).map(Number).includes(Number(userId))) return { error: 'forbidden' };
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted : row.member;
			if (!accepted.map(Number).includes(Number(userId))) return { error: 'forbidden' };
			const posts = Array.isArray(row.post) ? row.post : parseJsonSafe(row.post, []);
			const index = posts.findIndex((item) => String(item.id) === String(messageId));
			if (index < 0) return { error: 'not_found' };
			const message = posts[index];
			if (Number(message.userid) !== Number(userId) || message.type !== 'user' || message.deleted || message.deleted_at) return { error: 'forbidden' };
			if (Boolean(message.e2e) !== Boolean(e2e)) return { error: 'forbidden' };
			posts[index] = e2e
				? { ...message, content: '', e2e, edited_at: new Date().toISOString() }
				: { ...message, content, edited_at: new Date().toISOString() };
			await client.query('UPDATE group_dms SET post = $2::jsonb, latest_message = $2::jsonb -> -1 WHERE id = $1', [String(dmId), JSON.stringify(posts)]);
			if (await this._groupDmMessagesTableReady(client)) {
				await client.query(
					'UPDATE group_dm_messages SET body = $3::jsonb WHERE dm_id = $1 AND seq = $2',
					[String(dmId), index, JSON.stringify(posts[index])],
				);
			}
			return { message: posts[index], member: row.member.filter((id) => accepted.map(Number).includes(Number(id))) };
		});
		this._clearGroupDmReadCache();
		return result;
	},

	async _getGroupDmMessageEntry(client, dmId, messageId, userId, useTable, { lock = false, allowSystem = false } = {}) {
		const { rows: [dm] } = await client.query(`SELECT member, unread FROM group_dms WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [String(dmId)]);
		if (!dm) return null;
		const query = useTable
			? 'SELECT seq, body FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 LIMIT 2'
			: `SELECT ord - 1 AS seq, body FROM group_dms, jsonb_array_elements(post) WITH ORDINALITY AS messages(body, ord)
				WHERE id = $1 AND body ->> 'id' = $2 LIMIT 2`;
		const { rows } = await client.query(query, [String(dmId), String(messageId)]);
		if (rows.length !== 1) return null;
		const unread = parseJsonSafe(dm.unread, {});
		const target = dmReactionTarget(rows[0].body, dm.member, unread._accepted, userId, { allowSystem });
		return target ? { seq: Number(rows[0].seq), target } : null;
	},

	async getGroupDmReactionTarget(dmId, messageId, userId) {
		const useTable = await this._groupDmMessagesTableReady(this.pool);
		return (await this._getGroupDmMessageEntry(this.pool, dmId, messageId, userId, useTable))?.target ?? null;
	},

	async getGroupDmReadTarget(dmId, messageId, userId) {
		const useTable = await this._groupDmMessagesTableReady(this.pool);
		return (await this._getGroupDmMessageEntry(this.pool, dmId, messageId, userId, useTable, { allowSystem: true }))?.target ?? null;
	},

	async setGroupDmReaction(dmId, messageId, userId, reaction, add, expected) {
		const useTable = await this._groupDmMessagesTableReady(this.pool);
		const result = await this._withTransaction(async (client) => {
			const entry = await this._getGroupDmMessageEntry(client, dmId, messageId, userId, useTable, { lock: true });
			if (!entry) return { error: 'not_found' };
			const { seq, target } = entry;
			if (!sameDmReactionTarget(target, expected)) return { error: 'conflict' };
			const result = updateDmReactions(target.message, Number(userId), reaction, add, target.audience);
			if (result.error) return result;
			if (result.changed) {
				const payload = JSON.stringify(result.message);
				if (useTable) {
					await client.query('UPDATE group_dm_messages SET body = $3::jsonb WHERE dm_id = $1 AND seq = $2', [String(dmId), seq, payload]);
					await client.query(`UPDATE group_dms SET latest_message = CASE WHEN latest_message ->> 'id' = $2 THEN $3::jsonb ELSE latest_message END,
						state_version = state_version + 1 WHERE id = $1`, [String(dmId), String(messageId), payload]);
				} else {
					await client.query(`UPDATE group_dms SET post = jsonb_set(post, $2::text[], $3::jsonb),
						latest_message = CASE WHEN latest_message ->> 'id' = $4 THEN $3::jsonb ELSE latest_message END WHERE id = $1`,
					[String(dmId), [String(seq)], payload, String(messageId)]);
				}
			}
			return { ...result, audience: target.audience };
		});
		if (result.changed) this._clearGroupDmReadCache();
		return result;
	},

	async deleteGroupDmMessage(dmId, messageId, userId, expectedState = undefined) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			return this._deleteGroupDmMessageFromTable(dmId, messageId, userId, expectedState);
		}
		return this._deleteGroupDmMessageLegacy(dmId, messageId, userId, expectedState);
	},

	// メッセージ別テーブルを正とする削除経路。全履歴は読まず、対象の行だけを
	// 削除して seq を詰める。自分のメッセージの返信参照だけを外す範囲と、
	// 世代の進み幅は従来の全置換経路と一致させる。
	async _deleteGroupDmMessageFromTable(dmId, messageId, userId, expectedState = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT host_id, member, unread, state_version FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			const members = (row.member || []).map(Number);
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (expectedState && (String(row.state_version) !== String(expectedState.state_version)
				|| Number(row.host_id) !== Number(expectedState.host_id)
				|| JSON.stringify(members) !== JSON.stringify((expectedState.member || []).map(Number))
				|| JSON.stringify(accepted) !== JSON.stringify((expectedState.accepted || []).map(Number)))) {
				return { error: 'conflict' };
			}
			if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'not_found' };
			const { rows: msgRows } = await client.query(
				'SELECT seq, body FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 ORDER BY seq',
				[String(dmId), String(messageId)],
			);
			if (msgRows.length !== 1) return { error: 'not_found' };
			const target = msgRows[0];
			if (!target.body || target.body.type !== 'user' || Number(target.body.userid) !== Number(userId)) return { error: 'not_found' };
			await trackRemoval(client);
			await client.query('DELETE FROM group_dm_messages WHERE dm_id = $1 AND seq = $2', [String(dmId), target.seq]);
			await client.query(
				`UPDATE group_dm_messages SET body = body - 'reply_to'
				  WHERE dm_id = $1 AND body ->> 'reply_to' = $2 AND body ->> 'type' = 'user' AND body ->> 'userid' = $3`,
				[String(dmId), String(messageId), String(userId)],
			);
			// seq を詰める。主キーと衝突しないよう負数へ退避してから戻す。
			await client.query('UPDATE group_dm_messages SET seq = -seq WHERE dm_id = $1 AND seq > $2', [String(dmId), target.seq]);
			await client.query('UPDATE group_dm_messages SET seq = -seq - 1 WHERE dm_id = $1 AND seq < 0', [String(dmId)]);
			const { rows: tailRows } = await client.query(
				'SELECT body FROM group_dm_messages WHERE dm_id = $1 ORDER BY seq DESC LIMIT 1',
				[String(dmId)],
			);
			await client.query(
				`UPDATE group_dms
				    SET message_count = (SELECT COUNT(*)::int FROM group_dm_messages WHERE dm_id = $1),
				        latest_message = $2::jsonb,
				        state_version = state_version + 1
				  WHERE id = $1`,
				[String(dmId), tailRows[0] ? JSON.stringify(tailRows[0].body) : null],
			);
			return { success: true, message: target.body, audience: members.filter(id => accepted.includes(id)) };
		});
		this._clearGroupDmReadCache();
		return result;
	},

	async _deleteGroupDmMessageLegacy(dmId, messageId, userId, expectedState = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT * FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			const members = (row.member || []).map(Number);
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (expectedState && (String(row.state_version) !== String(expectedState.state_version)
				|| Number(row.host_id) !== Number(expectedState.host_id)
				|| JSON.stringify(members) !== JSON.stringify((expectedState.member || []).map(Number))
				|| JSON.stringify(accepted) !== JSON.stringify((expectedState.accepted || []).map(Number)))) {
				return { error: 'conflict' };
			}
			if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'not_found' };
			const posts = Array.isArray(row.post) ? row.post : parseJsonSafe(row.post, []);
			const matches = posts.filter((message) => String(message?.id) === String(messageId));
			if (matches.length !== 1) return { error: 'not_found' };
			const target = matches[0];
			if (!target || target.type !== 'user' || Number(target.userid) !== Number(userId)) return { error: 'not_found' };
			const next = posts.filter((message) => message !== target).map((message) => {
				if (!message || message.type !== 'user' || Number(message.userid) !== Number(userId) || String(message.reply_to) !== String(messageId)) return message;
				const { reply_to: _replyTo, ...rest } = message;
				return rest;
			});
			await client.query(
				`UPDATE group_dms
				    SET post = $2::jsonb,
				        message_count = jsonb_array_length($2::jsonb),
				        latest_message = CASE WHEN jsonb_array_length($2::jsonb) > 0 THEN ($2::jsonb) -> -1 ELSE NULL END
				  WHERE id = $1`,
				[String(dmId), JSON.stringify(next)],
			);
			if (await this._groupDmMessagesTableReady(client)) {
				await this._syncGroupDmMessages(client, dmId, next);
			}
			return { success: true, message: target, audience: members.filter(id => accepted.includes(id)) };
		});
		this._clearGroupDmReadCache();
		return result;
	},

	// メッセージ別テーブルを正とするリアクション更新。メッセージ本文と独立して
	// 扱い、入力履歴の世代 (state_version) は進めない。
	async updateGroupDmMessageReactions(dmId, messageId, userId, emoji, action) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			const result = await this._withTransaction(async (client) => {
				const { rows } = await client.query('SELECT member, unread FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
				const row = rows[0];
				if (!row) return { error: 'not_found' };
				const members = (row.member || []).map(Number);
				const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
				const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
				if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'forbidden' };
				const { rows: msgRows } = await client.query(
					'SELECT seq, body FROM group_dm_messages WHERE dm_id = $1 AND message_id = $2 ORDER BY seq LIMIT 1',
					[String(dmId), String(messageId)],
				);
				if (!msgRows[0]) return { error: 'not_found' };
				const message = msgRows[0].body;
				if (!message || (message.type && message.type !== 'user') || message.deleted || message.deleted_at) return { error: 'not_found' };
				const applied = applyDmReaction(message.reactions, { emoji, userId, action });
				if (applied.error) return { error: applied.error };
				const reactions = normalizeDmReactions(applied.reactions);
				const updated = { ...message, reactions };
				if (applied.changed) {
					await client.query(
						'UPDATE group_dm_messages SET body = $3::jsonb WHERE dm_id = $1 AND seq = $2',
						[String(dmId), msgRows[0].seq, JSON.stringify(updated)],
					);
				}
				return { message: updated, reactions };
			});
			this._clearGroupDmReadCache();
			return result;
		}
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT member, unread, post FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			const row = rows[0];
			if (!row) return { error: 'not_found' };
			const members = (row.member || []).map(Number);
			const unread = typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {});
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (!members.includes(Number(userId)) || !accepted.includes(Number(userId))) return { error: 'forbidden' };
			const posts = Array.isArray(row.post) ? row.post : parseJsonSafe(row.post, []);
			const index = posts.findIndex((item) => String(item?.id) === String(messageId));
			if (index < 0) return { error: 'not_found' };
			const message = posts[index];
			if (!message || (message.type && message.type !== 'user') || message.deleted || message.deleted_at) return { error: 'not_found' };
			const applied = applyDmReaction(message.reactions, { emoji, userId, action });
			if (applied.error) return { error: applied.error };
			const reactions = normalizeDmReactions(applied.reactions);
			const updated = { ...message, reactions };
			if (applied.changed) {
				posts[index] = updated;
				await client.query(
					'UPDATE group_dms SET post = $2::jsonb, latest_message = $2::jsonb -> -1 WHERE id = $1',
					[String(dmId), JSON.stringify(posts)],
				);
			}
			return { message: updated, reactions };
		});
		this._clearGroupDmReadCache();
		return result;
	},

	async appendToGroupDm(dmId, message, senderId = null, options = undefined) {
		if (await this._groupDmMessagesTableReady(this.pool)) {
			return this._appendToGroupDmTable(dmId, message, senderId, options);
		}
		return this._appendToGroupDmLegacy(dmId, message, senderId, options);
	},

	// メッセージ別テーブルを正とする追記経路。全履歴は読まず、メタ列の行ロックで
	// 採番し、新しい行だけを挿入する。message_count はテーブル側の最大 seq から
	// 導き直すため、集約カラムがずれていてもここで揃う。
	async _appendToGroupDmTable(dmId, message, senderId = null, options = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows: existingRows } = await client.query(
				'SELECT host_id, title, icon_data, member, unread, time, created_at, state_version, latest_message FROM group_dms WHERE id = $1 FOR UPDATE',
				[String(dmId)],
			);
			const row = existingRows[0];
			if (!row) return null;

			const unread = { ...(typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {})) };
			const members = (row.member || []).map(Number);
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (options?.requestId != null && members.includes(Number(senderId))) {
				const { rows } = await client.query('SELECT request_hash, response_message FROM group_dm_send_requests WHERE dm_id = $1 AND sender_id = $2 AND request_id = $3', [String(dmId), Number(senderId), options.requestId]);
				if (rows[0]) {
					if (rows[0].request_hash !== options.requestHash) return { idempotencyConflict: true };
					return { ...normalizeGroupDmRow({ ...row, id: String(dmId) }, senderId), idempotencyReplay: rows[0].response_message };
				}
			}
			if (options) {
				const expected = options.expectedState;
				if (!expected || !members.includes(Number(senderId)) || String(row.state_version) !== String(expected.state_version) || Number(row.host_id) !== Number(expected.host_id) || JSON.stringify(members) !== JSON.stringify(expected.member) || JSON.stringify(accepted) !== JSON.stringify(expected.accepted)) return null;
				if (!accepted.includes(Number(senderId))) return null;
			}
			const time = message.time ? toIsoString(message.time) : new Date().toISOString();
			const appended = [message];
			const { rows: seqRows } = await client.query(
				'SELECT COALESCE(MAX(seq), -1) AS max_seq FROM group_dm_messages WHERE dm_id = $1',
				[String(dmId)],
			);
			const baseSeq = Number(seqRows[0]?.max_seq ?? -1) + 1;
			await this._insertGroupDmMessages(client, dmId, baseSeq, appended);

			if (senderId !== null) {
				unread[String(senderId)] = 0;
				for (const memberId of row.member || []) {
					const normalizedMemberId = Number(memberId);
					if (normalizedMemberId === Number(senderId)) continue;
					const key = String(normalizedMemberId);
					unread[key] = Number(unread[key] || 0) + appended.length;
				}
			}

			// 世代は従来どおり追記ごとに1つ進める。トリガーは post / time の変化で
			// 進める作りだが、この経路では post を書かず time が前回と同値になり得る
			// ため、明示的に加算して進み幅を一致させる。
			const { rows } = await client.query(
				`UPDATE group_dms
				 SET message_count = $2,
				     latest_message = $3::jsonb,
				     time = $4,
				     unread = $5::jsonb,
				     state_version = state_version + 1
				 WHERE id = $1
				 RETURNING host_id, title, icon_data, member, unread, time, created_at, state_version, message_count, latest_message`,
				[String(dmId), baseSeq + appended.length, JSON.stringify(message), time, JSON.stringify(unread)],
			);
			if (options?.requestId != null) {
				await client.query('INSERT INTO group_dm_send_requests (dm_id, sender_id, request_id, request_hash, response_message) VALUES ($1, $2, $3, $4, $5::jsonb)', [String(dmId), Number(senderId), options.requestId, options.requestHash, JSON.stringify(message)]);
			}
			return normalizeGroupDmRow({ ...rows[0], id: String(dmId) }, senderId);
		});
		this._clearGroupDmReadCache();
		return result;
	},

	async _appendToGroupDmLegacy(dmId, message, senderId = null, options = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows: existingRows } = await client.query(
				'SELECT * FROM group_dms WHERE id = $1 FOR UPDATE',
				[String(dmId)],
			);
			const row = existingRows[0];
			if (!row) return null;

			const unread = { ...(typeof row.unread === 'object' && row.unread !== null ? row.unread : parseJsonSafe(row.unread, {})) };
			const members = (row.member || []).map(Number);
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : members;
			if (options?.requestId != null && members.includes(Number(senderId))) {
				const { rows } = await client.query('SELECT request_hash, response_message FROM group_dm_send_requests WHERE dm_id = $1 AND sender_id = $2 AND request_id = $3', [String(dmId), Number(senderId), options.requestId]);
				if (rows[0]) {
					if (rows[0].request_hash !== options.requestHash) return { idempotencyConflict: true };
					return { ...normalizeGroupDmRow(row, senderId), idempotencyReplay: rows[0].response_message };
				}
			}
			if (options) {
				const expected = options.expectedState;
				if (!expected || !members.includes(Number(senderId)) || String(row.state_version) !== String(expected.state_version) || Number(row.host_id) !== Number(expected.host_id) || JSON.stringify(members) !== JSON.stringify(expected.member) || JSON.stringify(accepted) !== JSON.stringify(expected.accepted)) return null;
				if (!accepted.includes(Number(senderId))) return null;
			}
			const time = message.time ? toIsoString(message.time) : new Date().toISOString();
			const posts = Array.isArray(row.post) ? row.post : parseJsonSafe(row.post, []);
			posts.push(message);

		if (senderId !== null) {
			unread[String(senderId)] = 0;
			for (const memberId of row.member || []) {
					const normalizedMemberId = Number(memberId);
					if (normalizedMemberId === Number(senderId)) continue;
					const key = String(normalizedMemberId);
					unread[key] = Number(unread[key] || 0) + 1;
				}
			}

			const { rows } = await client.query(
				`UPDATE group_dms
				 SET post = $1::jsonb,
				     message_count = message_count + $5,
				     latest_message = $1::jsonb -> -1,
				     time = $2,
				     unread = $3::jsonb
				 WHERE id = $4
				 RETURNING *`,
				[JSON.stringify(posts), time, JSON.stringify(unread), String(dmId), 1],
			);
			if (rows[0]) {
				await this._appendGroupDmMessages(client, dmId, posts.length - 1, posts.slice(posts.length - 1));
			}
			if (options?.requestId != null) {
				await client.query('INSERT INTO group_dm_send_requests (dm_id, sender_id, request_id, request_hash, response_message) VALUES ($1, $2, $3, $4, $5::jsonb)', [String(dmId), Number(senderId), options.requestId, options.requestHash, JSON.stringify(message)]);
			}
			return normalizeGroupDmRow(rows[0], senderId);
		});
		this._clearGroupDmReadCache();
		return result;
	},

	async markGroupDmRead(dmId, userId, cursor = null) {
		const useTable = cursor && await this._groupDmMessagesTableReady(this.pool);
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT unread FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			if (!rows[0]) return;
			const unread = { ...(typeof rows[0].unread === 'object' && rows[0].unread !== null ? rows[0].unread : parseJsonSafe(rows[0].unread, {})) };
			const previous = Number(unread[userId] || 0);
			let trailing = 0;
			if (cursor) {
				const entry = await this._getGroupDmMessageEntry(client, dmId, cursor.messageId, userId, useTable, { allowSystem: true });
				if (!entry || Number(entry.target.message.userid) !== cursor.senderId) return { error: 'not_found' };
				const query = useTable ? 'SELECT COUNT(*) AS trailing FROM group_dm_messages WHERE dm_id = $1 AND seq > $2'
					: 'SELECT jsonb_array_length(post) - $2::int - 1 AS trailing FROM group_dms WHERE id = $1';
				const { rows: [count] } = await client.query(query, [String(dmId), entry.seq]);
				trailing = Number(count.trailing);
			}
			unread[String(userId)] = Math.min(previous, trailing);
			const changed = Number(unread[userId]) < previous;
			if (changed) await client.query('UPDATE group_dms SET unread = $2::jsonb WHERE id = $1', [String(dmId), JSON.stringify(unread)]);
			return { unread_count: unread[userId], changed };
		});
		this._clearGroupDmReadCache();
		return result;
	},

	async getGroupDmUnreadCounts(userId) {
		return this._cachedGroupDmRead(`unread-counts:${Number(userId)}`, async () => {
			const { rows } = await this.pool.query(
				`SELECT id, COALESCE((unread ->> $2)::int, 0) AS unread_count FROM group_dms WHERE member @> ARRAY[$1]::int[]`,
				[Number(userId), String(userId)],
			);
			return rows.map((r) => ({ dm_id: r.id, unread_count: Number(r.unread_count || 0) }));
		});
	},

	async getGroupDmUnreadTotal(userId) {
		return this._cachedGroupDmRead(`unread-total:${Number(userId)}`, async () => {
			const { rows } = await this.pool.query(
				`SELECT COALESCE(SUM(COALESCE((unread ->> $2)::int, 0)), 0)::int AS total
				 FROM group_dms WHERE member @> ARRAY[$1]::int[]`,
				[Number(userId), String(userId)],
			);
			return Number(rows[0]?.total || 0);
		});
	},

	async deleteGroupDm(dmId, expectedState = undefined) {
		const values = [String(dmId)];
		let condition = '';
		if (expectedState) {
			values.push(Number(expectedState.host_id), expectedState.member, JSON.stringify(expectedState.accepted), String(expectedState.state_version));
			condition = " AND host_id = $2 AND member = $3::int[] AND COALESCE(unread->'_accepted', to_jsonb(member)) = $4::jsonb AND state_version = $5::bigint";
		}
		const { rowCount } = await this._withTransaction(async (client) => {
			await trackRemoval(client);
			return client.query(`DELETE FROM group_dms WHERE id = $1${condition}`, values);
		});
		this._clearGroupDmReadCache();
		return rowCount > 0;
	},

	async leaveGroupDm(dmId, userId, expectedState = undefined) {
		const result = await this._withTransaction(async (client) => {
			const { rows } = await client.query('SELECT host_id, member, unread, state_version FROM group_dms WHERE id = $1 FOR UPDATE', [String(dmId)]);
			if (!rows[0]) return false;

			const unread = { ...(typeof rows[0].unread === 'object' && rows[0].unread !== null ? rows[0].unread : parseJsonSafe(rows[0].unread, {})) };
			const currentMembers = (rows[0].member || []).map(Number);
			const accepted = Array.isArray(unread._accepted) ? unread._accepted.map(Number) : currentMembers;
			if (!currentMembers.includes(Number(userId))) return false;
			if (expectedState && (String(rows[0].state_version) !== String(expectedState.state_version) || Number(rows[0].host_id) !== Number(expectedState.host_id) || JSON.stringify(currentMembers) !== JSON.stringify(expectedState.member) || JSON.stringify(accepted) !== JSON.stringify(expectedState.accepted))) return false;
			const members = currentMembers.filter((id) => id !== Number(userId));
			unread._accepted = accepted.filter((id) => id !== Number(userId));
			delete unread[String(userId)];

			if (members.length === 0) {
				await trackRemoval(client);
				// 最後の参加者が抜けたらルームごと消す。メッセージは外部キーで連動削除される。
				await client.query('DELETE FROM group_dms WHERE id = $1', [String(dmId)]);
				return true;
			}

			let hostId = Number(rows[0].host_id);
			if (hostId === Number(userId)) {
				// ホストの退出では、残りの承認済みメンバーの先頭へ譲る。
				// 承認済みメンバーが誰も残らなければ会話ごと消す。
				const nextHost = members.find((id) => unread._accepted.includes(id));
				if (nextHost === undefined) {
					await trackRemoval(client);
					await client.query('DELETE FROM group_dms WHERE id = $1', [String(dmId)]);
					return true;
				}
				hostId = nextHost;
			}

			await client.query(
				'UPDATE group_dms SET member = $2::int[], unread = $3::jsonb, host_id = $4 WHERE id = $1',
				[String(dmId), members, JSON.stringify(unread), hostId],
			);
			return true;
		});
		this._clearGroupDmReadCache();
		return result;
	},

	async findGroupDmByMembers(memberIds) {
		const target = Array.from(new Set(memberIds.map(Number).filter(Number.isInteger))).sort((a, b) => a - b);
		if (target.length === 0) return null;
		const { rows } = await this.pool.query(
			`SELECT * FROM group_dms
			 WHERE cardinality(member) = $1
			   AND member @> $2::int[] AND member <@ $2::int[]`,
			[target.length, target],
		);
		if (!rows[0]) return null;
		return normalizeGroupDmRow(rows[0]);
	},

	async getDmPublicKeys(userIds) {
		const ids = Array.from(
			new Set((userIds || []).map(Number).filter((id) => Number.isInteger(id) && id >= 0)),
		);
		if (ids.length === 0) return [];
		const { rows } = await this.pool.query(
			'SELECT user_id, public_key FROM dm_e2e_keys WHERE user_id = ANY($1::int[])',
			[ids],
		);
		return rows.map((row) => ({ user_id: Number(row.user_id), public_key: String(row.public_key) }));
	},

	async setDmPublicKey(userId, publicKey) {
		const now = new Date().toISOString();
		await this.pool.query(
			`INSERT INTO dm_e2e_keys (user_id, public_key, created_at, updated_at)
			 VALUES ($1, $2, $3, $3)
			 ON CONFLICT (user_id)
			 DO UPDATE SET public_key = EXCLUDED.public_key, updated_at = EXCLUDED.updated_at`,
			[Number(userId), String(publicKey), now],
		);
	},

	async getDmKeyMaterial(userId) {
		const { rows } = await this.pool.query(
			`SELECT user_id, public_key, wrapped_private_key, salt, kdf_params, version, challenge, verifier, prev_verifier, rotation_expires_at
			 FROM dm_e2e_keys WHERE user_id = $1`,
			[Number(userId)],
		);
		if (!rows[0]) return null;
		const row = rows[0];
		return {
			user_id: Number(row.user_id),
			public_key: row.public_key ? String(row.public_key) : null,
			wrapped_private_key: row.wrapped_private_key ? String(row.wrapped_private_key) : null,
			salt: row.salt ? String(row.salt) : null,
			version: Number(row.version || 0),
			challenge: row.challenge ? String(row.challenge) : null,
			verifier: row.verifier ? String(row.verifier) : null,
			prev_verifier: row.prev_verifier ? String(row.prev_verifier) : null,
			rotation_expires_at: row.rotation_expires_at ? new Date(row.rotation_expires_at).toISOString() : null,
			kdf_params: row.kdf_params ? JSON.parse(row.kdf_params) : null,
		};
	},

	async setDmKeyMaterial(userId, material) {
		const now = new Date().toISOString();
		const { rows } = await this.pool.query(
			`INSERT INTO dm_e2e_keys (user_id, public_key, wrapped_private_key, salt, kdf_params, version, challenge, verifier, created_at, updated_at)
			 VALUES ($1, $2, $3, $4, $5, 1, $6, $7, $8, $8)
			 ON CONFLICT (user_id)
			 DO UPDATE SET
				public_key = COALESCE(EXCLUDED.public_key, dm_e2e_keys.public_key),
				wrapped_private_key = EXCLUDED.wrapped_private_key,
				salt = EXCLUDED.salt,
				kdf_params = EXCLUDED.kdf_params,
				version = dm_e2e_keys.version + 1,
				challenge = EXCLUDED.challenge,
				verifier = EXCLUDED.verifier,
				prev_verifier = NULL,
				rotation_expires_at = NULL,
				updated_at = EXCLUDED.updated_at
			 RETURNING version`,
			[
				Number(userId),
				material.publicKey == null ? null : String(material.publicKey),
				String(material.wrappedPrivateKey),
				String(material.salt),
				JSON.stringify(material.kdfParams),
				String(material.challenge),
				String(material.verifier),
				now,
			],
		);
		return Number(rows[0].version);
	},

	async updateDmKeyChallenge(userId, patch) {
		const sets = [];
		const values = [Number(userId)];
		const columns = {
			challenge: 'challenge',
			verifier: 'verifier',
			prevVerifier: 'prev_verifier',
			rotationExpiresAt: 'rotation_expires_at',
		};
		for (const [key, column] of Object.entries(columns)) {
			if (!(key in patch)) continue;
			values.push(patch[key] == null ? null : String(patch[key]));
			sets.push(`${column} = $${values.length}`);
		}
		if (sets.length === 0) return;
		await this.pool.query(
			`UPDATE dm_e2e_keys SET ${sets.join(', ')}, updated_at = NOW() WHERE user_id = $1`,
			values,
		);
	},

	async getDmUnlockState(userId, sessionHash) {
		const { rows } = await this.pool.query(
			`SELECT failures, locked, pending_verifier, pending_expires_at, proved_version
			 FROM dm_e2e_session_state WHERE user_id = $1 AND session_hash = $2`,
			[Number(userId), String(sessionHash)],
		);
		if (!rows[0]) return null;
		return {
			failures: Number(rows[0].failures),
			locked: rows[0].locked === true,
			pending_verifier: rows[0].pending_verifier ? String(rows[0].pending_verifier) : null,
			pending_expires_at: rows[0].pending_expires_at ? new Date(rows[0].pending_expires_at).toISOString() : null,
			proved_version: Number(rows[0].proved_version || 0),
		};
	},

	async getDmKeyProofState(userId, sessionHash) {
		const { rows } = await this.pool.query(
			`SELECT k.wrapped_private_key IS NOT NULL AS configured,
			        COALESCE(k.version, 0) AS version,
			        COALESCE(s.proved_version, 0) AS proved_version
			 FROM (SELECT $1::int AS user_id) u
			 LEFT JOIN dm_e2e_keys k ON k.user_id = u.user_id
			 LEFT JOIN dm_e2e_session_state s
			   ON s.user_id = u.user_id AND s.session_hash = $2`,
			[Number(userId), String(sessionHash)],
		);
		const row = rows[0] || {};
		return {
			configured: row.configured === true,
			version: Number(row.version || 0),
			proved_version: Number(row.proved_version || 0),
		};
	},

	async setDmPendingVerifier(userId, sessionHash, pending_verifier, expiresAt) {
		await this.pool.query(
			`INSERT INTO dm_e2e_session_state (user_id, session_hash, pending_verifier, pending_expires_at)
			 VALUES ($1, $2, $3, $4)
			 ON CONFLICT (user_id, session_hash) DO UPDATE SET
				pending_verifier = EXCLUDED.pending_verifier,
				pending_expires_at = EXCLUDED.pending_expires_at,
				updated_at = NOW()`,
			[Number(userId), String(sessionHash), pending_verifier == null ? null : String(pending_verifier), expiresAt],
		);
	},

	async recordDmUnlockFailure(userId, sessionHash, maxFailures) {
		const { rows } = await this.pool.query(
			`INSERT INTO dm_e2e_session_state (user_id, session_hash, failures, locked)
			 VALUES ($1, $2, 1, $3)
			 ON CONFLICT (user_id, session_hash) DO UPDATE SET
				failures = dm_e2e_session_state.failures + 1,
				locked = dm_e2e_session_state.locked
					OR dm_e2e_session_state.failures + 1 >= $4,
				updated_at = NOW()
			 RETURNING failures, locked`,
			[Number(userId), String(sessionHash), Number(maxFailures) <= 1, Number(maxFailures)],
		);
		return { failures: Number(rows[0].failures), locked: rows[0].locked === true };
	},

	async clearDmUnlockFailures(userId, sessionHash = null) {
		if (sessionHash == null) {
			await this.pool.query(
				'UPDATE dm_e2e_session_state SET failures = 0, locked = FALSE, updated_at = NOW() WHERE user_id = $1',
				[Number(userId)],
			);
		} else {
			await this.pool.query(
				`UPDATE dm_e2e_session_state SET failures = 0, locked = FALSE, updated_at = NOW()
				 WHERE user_id = $1 AND session_hash = $2`,
				[Number(userId), String(sessionHash)],
			);
		}
	},

	async markDmProved(userId, sessionHash, version) {
		await this.pool.query(
			`INSERT INTO dm_e2e_session_state (user_id, session_hash, proved_version)
			 VALUES ($1, $2, $3)
			 ON CONFLICT (user_id, session_hash) DO UPDATE SET
				proved_version = EXCLUDED.proved_version,
				updated_at = NOW()`,
			[Number(userId), String(sessionHash), Number(version)],
		);
	},

	async getDmConversationKeyState(dmId, userId) {
		const { rows } = await this.pool.query(
			'SELECT version, user_id, recipient_public_key FROM dm_conversation_keys WHERE dm_id = $1 ORDER BY version, user_id',
			[String(dmId)],
		);
		const versions = new Map();
		for (const row of rows) {
			const version = Number(row.version);
			if (!versions.has(version)) versions.set(version, []);
			versions.get(version).push({ user_id: Number(row.user_id), recipient_public_key: String(row.recipient_public_key) });
		}
		const versionList = [...versions.entries()].map(([version, members]) => ({ version, members }));
		const currentVersion = versionList.length ? versionList[versionList.length - 1].version : 0;
		const mine = currentVersion > 0
			? await this.getDmConversationKey(dmId, currentVersion, userId)
			: null;
		return { current_version: currentVersion, versions: versionList, mine };
	},

	async getDmConversationKeyCurrent(dmId) {
		const { rows } = await this.pool.query(
			`SELECT version, user_id FROM dm_conversation_keys
			 WHERE dm_id = $1
			   AND version = (SELECT MAX(version) FROM dm_conversation_keys WHERE dm_id = $1)
			 ORDER BY user_id`,
			[String(dmId)],
		);
		return {
			current_version: rows.length ? Number(rows[0].version) : 0,
			member_ids: rows.map((row) => Number(row.user_id)),
		};
	},

	async getDmConversationKey(dmId, version, userId) {
		const { rows } = await this.pool.query(
			`SELECT version, wrapped_key, wrapper_public_key FROM dm_conversation_keys
			 WHERE dm_id = $1 AND version = $2 AND user_id = $3`,
			[String(dmId), Number(version), Number(userId)],
		);
		if (!rows[0]) return null;
		return {
			version: Number(rows[0].version),
			wrapped_key: String(rows[0].wrapped_key),
			wrapper_public_key: String(rows[0].wrapper_public_key),
		};
	},

	async setDmConversationKeys(dmId, version, entries, options = {}) {
		const id = String(dmId);
		const ver = Number(version);
		return this._withTransaction(async (client) => {
			if (options.createVersion) {
				const claimed = await client.query(
					`INSERT INTO dm_conversation_key_versions (dm_id, version, created_by)
					 SELECT $1, $2, $3
					 WHERE NOT EXISTS (SELECT 1 FROM dm_conversation_keys WHERE dm_id = $1 AND version = $2)
					 ON CONFLICT (dm_id, version) DO NOTHING
					 RETURNING version`,
					[id, ver, options.createdBy == null ? null : Number(options.createdBy)],
				);
				if (claimed.rows.length === 0) return false;
			}
			if (entries.length === 0) return false;
			const values = [];
			const params = [id, ver];
			for (const entry of entries) {
				const base = params.length;
				values.push(`($1, $2, $${base + 1}, $${base + 2}, $${base + 3}, $${base + 4})`);
				params.push(
					Number(entry.userId),
					String(entry.wrappedKey),
					String(entry.wrapperPublicKey),
					String(entry.recipientPublicKey),
				);
			}
			const inserted = await client.query(
				`INSERT INTO dm_conversation_keys (dm_id, version, user_id, wrapped_key, wrapper_public_key, recipient_public_key)
				 VALUES ${values.join(', ')}
				 ON CONFLICT (dm_id, version, user_id) DO NOTHING
				 RETURNING user_id`,
				params,
			);
			return inserted.rows.length > 0;
		});
	},

	async listGroupDmsForUser(userId) {
		const { rows } = await this.pool.query('SELECT id FROM group_dms WHERE member @> ARRAY[$1]::int[]', [Number(userId)]);
		return rows.map((r) => String(r.id));
	},

	async getSharedDmCount(userId1, userId2) {
		const { rows } = await this.pool.query(
			`SELECT
			 (SELECT COUNT(*)::int FROM dm_channels WHERE participants @> ARRAY[$1::int, $2::int]) +
			 (SELECT COUNT(*)::int FROM group_dms WHERE member @> ARRAY[$1::int, $2::int]) AS cnt`,
			[Number(userId1), Number(userId2)],
		);
		return Number(rows?.[0]?.cnt || 0);
	},
};

module.exports = { methods };
