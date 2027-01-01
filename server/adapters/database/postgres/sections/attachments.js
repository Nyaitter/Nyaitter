'use strict';

const { parseJsonSafe } = require('./rowUtils');
const { normalizePostRow } = require('./postRows');

// Both individual attachment reads and the storage usage list need only the
// post ID and the same visibility inputs. Full post content, tags, attachments,
// and the independent impression metrics row are not used by any reference
// consumer; reading them for every media revalidation wastes IO.
const ATTACHMENT_POST_REFERENCE_COLUMNS =
	'p.id, p.user_id, p.lock, p.age_rating, p.group_id, p.scheduled_at, p.reply_to, p.repost_to, p.post_options';

const methods = {
	async hasProfileImageReference(key, userIds) {
		const { rows } = await this.pool.query(
			`SELECT EXISTS (
				SELECT FROM users WHERE id = ANY($2::int[]) AND (icon_data = $1 OR header_image = $1)
			) AS referenced`,
			[key, userIds],
		);
		return rows[0]?.referenced === true;
	},

	async findDesignatedImageCustody(key) {
		const { rows } = await this.pool.query(
			`SELECT 'group' AS kind, id::text, owner_id, visibility, NULL::int[] AS member, NULL::jsonb AS unread
			 FROM groups WHERE deleted_at IS NULL AND (
			   (icon_custody_key = $1 AND icon_data = $1) OR
			   (header_custody_key = $1 AND header_image = $1)
			 )
			 UNION ALL
			 SELECT 'dm', id::text, host_id, NULL::text, member, unread FROM group_dms
			 WHERE icon_custody_key = $1 AND icon_data = $1`,
			[key],
		);
		return {
			groups: rows.filter(row => row.kind === 'group').map(row => ({
				id: row.id, ownerId: row.owner_id, visibility: row.visibility,
			})),
			groupDms: rows.filter(row => row.kind === 'dm').map(row => ({
				member: row.member,
				accepted: Object.hasOwn(row.unread || {}, '_accepted') ? row.unread._accepted : row.member,
				authorIds: [row.owner_id],
			})),
		};
	},

	async hasDesignatedImageCustody(keys) {
		const { rows } = await this.pool.query(
			`SELECT EXISTS (
				SELECT FROM groups WHERE deleted_at IS NULL AND (
					(icon_custody_key = ANY($1::text[]) AND icon_data = icon_custody_key) OR
					(header_custody_key = ANY($1::text[]) AND header_image = header_custody_key)
				)
				UNION ALL
				SELECT FROM group_dms WHERE icon_custody_key = ANY($1::text[]) AND icon_data = icon_custody_key
			) AS held`,
			[keys],
		);
		return rows[0]?.held === true;
	},

	async findAttachmentReferences(storageKey, { includePosts = true, includeDms = true, includeGroups = false } = {}) {
		const key = String(storageKey || '');
		if (!key) return { posts: [], groupDms: [], groups: [] };
		const isIndexedAssetKey = /^attachments\/[0-9]+\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key);
		const patterns = [JSON.stringify([{ key }]), JSON.stringify([{ id: key }])];
		// 投稿とグループは互いに独立なので並べて引く。
		const [postsResult, groupsResult] = await Promise.all([
			includePosts
				? (isIndexedAssetKey
					? this.pool.query(
						`SELECT ${ATTACHMENT_POST_REFERENCE_COLUMNS} FROM posts p
						 WHERE p.attachments IS NOT NULL AND ny_attachment_keys(p.attachments) @> ARRAY[$1::text]
						 LIMIT 10`,
						[key],
					)
					: this.pool.query(
						`SELECT ${ATTACHMENT_POST_REFERENCE_COLUMNS} FROM posts p
						 WHERE p.attachments @> $1::jsonb OR p.attachments @> $2::jsonb
						 LIMIT 10`,
						patterns,
					))
				: Promise.resolve({ rows: [] }),
			includeGroups
				? this.pool.query(
					`SELECT id, owner_id, visibility, deleted_at FROM groups
					 WHERE icon_data = $1 OR header_image = $1 LIMIT 10`,
					[key],
				)
				: Promise.resolve({ rows: [] }),
		]);
		const posts = postsResult.rows.map((row) => normalizePostRow(row)).filter(Boolean);
		const groups = groupsResult.rows.map(({ id, owner_id, visibility, deleted_at }) => ({ id, ownerId: owner_id, visibility, deletedAt: deleted_at }));
		if (!includeDms) return { posts, groupDms: [], groups };
		const usesMessageTable = await this._groupDmMessagesTableReady(this.pool);
		const { rows } = usesMessageTable && isIndexedAssetKey
			? await this.pool.query(
				`SELECT g.id, g.member, g.unread, matches.author_ids
				 FROM (
				   SELECT m.dm_id, array_agg(DISTINCT m.body->>'userid') FILTER (
				     WHERE COALESCE(m.body->>'deleted', 'false') NOT IN ('true','1')
				       AND NULLIF(m.body->>'deleted_at', '') IS NULL
				   ) AS author_ids
				   FROM group_dm_messages m
				   WHERE m.body ? 'attachments' AND ny_attachment_keys(m.body->'attachments') @> ARRAY[$1::text]
				   GROUP BY m.dm_id
				   LIMIT 10
				 ) matches
				 JOIN group_dms g ON g.id = matches.dm_id`,
				[key],
			)
			: usesMessageTable
				? await this.pool.query(
					`SELECT g.id, g.member, g.unread, matches.author_ids FROM group_dms g
					 CROSS JOIN LATERAL (
					   SELECT COUNT(*) AS hits, array_agg(DISTINCT m.body->>'userid') FILTER (
					     WHERE COALESCE(m.body->>'deleted', 'false') NOT IN ('true','1')
					       AND NULLIF(m.body->>'deleted_at', '') IS NULL
					   ) AS author_ids
					   FROM group_dm_messages m
					   WHERE (m.body->'attachments' @> $1::jsonb OR m.body->'attachments' @> $2::jsonb)
					     AND m.dm_id = g.id
					 ) matches
					 WHERE matches.hits > 0
					 LIMIT 10`,
					patterns,
				)
				: await this.pool.query(
					`SELECT g.id, g.member, g.unread, matches.author_ids FROM group_dms g
					 CROSS JOIN LATERAL (
					   SELECT COUNT(*) AS hits, array_agg(DISTINCT m.body->>'userid') FILTER (
					     WHERE COALESCE(m.body->>'deleted', 'false') NOT IN ('true','1')
					       AND NULLIF(m.body->>'deleted_at', '') IS NULL
					   ) AS author_ids
					   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(g.post) = 'array' THEN g.post ELSE '[]'::jsonb END) m(body)
					   WHERE (m.body->'attachments' @> $1::jsonb OR m.body->'attachments' @> $2::jsonb)
					 ) matches
					 WHERE matches.hits > 0
					 LIMIT 10`,
					patterns,
				);
		const groupDms = rows.map((row) => {
			const member = parseJsonSafe(row.member, []);
			const memberList = Array.isArray(member) ? member.map(Number).filter(Number.isInteger) : [];
			const unread = parseJsonSafe(row.unread, {});
			return {
				id: String(row.id),
				member: memberList,
				accepted: Object.hasOwn(unread || {}, '_accepted')
					? (Array.isArray(unread._accepted) ? unread._accepted.map(Number).filter(Number.isInteger) : [])
					: memberList,
				authorIds: (row.author_ids || []).filter((id) => id != null).map(Number).filter(Number.isSafeInteger),
			};
		});
		return { posts, groupDms, groups };
	},

	async recordAttachmentSource(storageKey, source = {}) {
		const key = String(storageKey || '');
		const userId = Number(source.userId);
		if (!key || !Number.isSafeInteger(userId) || userId <= 0) return false;
		const kind = ['nyaitter', 'bot', 'app'].includes(source.kind) ? source.kind : 'nyaitter';
		const sourceId = kind === 'nyaitter' || source.sourceId == null
			? null
			: String(source.sourceId).slice(0, 200);
		const sourceName = source.sourceName == null ? null : String(source.sourceName).slice(0, 200);
		await this.pool.query(
			`INSERT INTO attachment_sources (storage_key, user_id, source_kind, source_id, source_name)
			 VALUES ($1, $2, $3, $4, $5)
			 ON CONFLICT (storage_key) DO UPDATE
			   SET user_id = EXCLUDED.user_id,
			       source_kind = EXCLUDED.source_kind,
			       source_id = EXCLUDED.source_id,
			       source_name = EXCLUDED.source_name,
			       updated_at = NOW()`,
			[key, userId, kind, sourceId, sourceName],
		);
		return true;
	},

	async getAttachmentSources(storageKeys) {
		const keys = Array.isArray(storageKeys)
			? [...new Set(storageKeys.filter((key) => typeof key === 'string' && key))]
			: [];
		if (keys.length === 0) return {};
		const { rows } = await this.pool.query(
			'SELECT storage_key, source_kind, source_id, source_name FROM attachment_sources WHERE storage_key = ANY($1::text[])',
			[keys],
		);
		const result = {};
		for (const row of rows) {
			result[row.storage_key] = {
				kind: row.source_kind,
				sourceId: row.source_id,
				sourceName: row.source_name,
			};
		}
		return result;
	},

	async deleteAttachmentSources(storageKeys) {
		const keys = Array.isArray(storageKeys)
			? [...new Set(storageKeys.filter((key) => typeof key === 'string' && key))]
			: [];
		if (keys.length === 0) return 0;
		const { rowCount } = await this.pool.query(
			'DELETE FROM attachment_sources WHERE storage_key = ANY($1::text[])',
			[keys],
		);
		return rowCount || 0;
	},

	// ストレージ一覧のページ分の参照先を、種類ごとに1回の問い合わせで集める。
	// 個別の参照（findAttachmentReferences）と同じく、1ファイル・1種類あたり10件までに丸める。
	async findAttachmentUsageBatch(storageKeys, { profileUserIds = [] } = {}) {
		const keys = [...new Set((Array.isArray(storageKeys) ? storageKeys : [])
			.filter((key) => typeof key === 'string' && key))].slice(0, 1000);
		const result = {};
		if (keys.length === 0) return result;
		for (const key of keys) {
			result[key] = { posts: [], groupDms: [], groupDmIcons: [], groups: [], profiles: [], spaces: [], hubEmojiSets: [] };
		}
		const pushEntry = (key, field, value, dedupeId = null, cap = 10) => {
			const bucket = result[key]?.[field];
			if (!bucket || bucket.length >= cap) return;
			if (dedupeId != null && bucket.some((entry) => String(entry.id) === String(dedupeId))) return;
			bucket.push(value);
		};
		const isIndexedAssetKey = (key) => /^attachments\/[0-9]+\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(key);
		const indexedKeys = keys.filter(isIndexedAssetKey);
		const legacyKeys = keys.filter((key) => !isIndexedAssetKey(key));

		if (indexedKeys.length > 0) {
			const { rows: postRows } = await this.pool.query(
				// 一覧用は参照先 ID と canViewPostWithContext が判定する列だけ必要。
				// 本文・タグ・インプレッションは返却しないので、別表の行ごとの探索も不要。
				`SELECT ${ATTACHMENT_POST_REFERENCE_COLUMNS}, ny_attachment_keys(p.attachments) AS _attachment_keys
				 FROM posts p
				 WHERE p.attachments IS NOT NULL AND ny_attachment_keys(p.attachments) && $1::text[]
				 LIMIT 1000`,
				[indexedKeys],
			);
			for (const row of postRows) {
				const matchedKeys = Array.isArray(row._attachment_keys) ? row._attachment_keys : [];
				const post = normalizePostRow(row);
				if (!post) continue;
				for (const key of matchedKeys) pushEntry(key, 'posts', post, post.id);
			}

			const usesMessageTable = await this._groupDmMessagesTableReady(this.pool);
			const { rows: dmRows } = usesMessageTable
				? await this.pool.query(
					`SELECT g.id, g.member, g.unread, matches.keys, matches.author_ids
					 FROM (
					   SELECT m.dm_id,
					          array_agg(DISTINCT k.key) AS keys,
					          array_agg(DISTINCT m.body->>'userid') FILTER (
					            WHERE COALESCE(m.body->>'deleted', 'false') NOT IN ('true', '1')
					              AND NULLIF(m.body->>'deleted_at', '') IS NULL
					          ) AS author_ids
					   FROM group_dm_messages m
					   CROSS JOIN LATERAL unnest(ny_attachment_keys(m.body->'attachments')) AS k(key)
					   WHERE m.body ? 'attachments' AND ny_attachment_keys(m.body->'attachments') && $1::text[]
					   GROUP BY m.dm_id
					   LIMIT 500
					 ) matches
					 JOIN group_dms g ON g.id = matches.dm_id`,
					[indexedKeys],
				)
				: await this.pool.query(
					`SELECT g.id, g.member, g.unread, matches.keys, matches.author_ids FROM group_dms g
					 CROSS JOIN LATERAL (
					   SELECT array_agg(DISTINCT k.key) AS keys,
					          array_agg(DISTINCT m.body->>'userid') FILTER (
					            WHERE COALESCE(m.body->>'deleted', 'false') NOT IN ('true', '1')
					              AND NULLIF(m.body->>'deleted_at', '') IS NULL
					          ) AS author_ids
					   FROM jsonb_array_elements(CASE WHEN jsonb_typeof(g.post) = 'array' THEN g.post ELSE '[]'::jsonb END) m(body)
					   CROSS JOIN LATERAL unnest(ny_attachment_keys(m.body->'attachments')) AS k(key)
					   WHERE ny_attachment_keys(m.body->'attachments') && $1::text[]
					 ) matches
					 WHERE matches.keys IS NOT NULL
					 LIMIT 500`,
					[indexedKeys],
				);
			const dmCache = new Map();
			for (const row of dmRows) {
				const dm = dmCache.get(row.id) || this._attachmentDmReference(row);
				dmCache.set(row.id, dm);
				for (const key of row.keys || []) pushEntry(key, 'groupDms', dm, dm.id);
			}
		}

		if (legacyKeys.length > 0) {
			for (const key of legacyKeys) {
				const refs = await this.findAttachmentReferences(key, { includePosts: true, includeDms: true, includeGroups: true });
				if (!refs) continue;
				for (const post of refs.posts || []) pushEntry(key, 'posts', post, post.id);
				for (const dm of refs.groupDms || []) pushEntry(key, 'groupDms', dm, dm.id);
				for (const group of refs.groups || []) pushEntry(key, 'groups', group, group.id);
			}
		}

		const { rows: dmIconRows } = await this.pool.query(
			'SELECT id, member, unread, icon_data FROM group_dms WHERE icon_data = ANY($1::text[]) LIMIT 500',
			[keys],
		);
		for (const row of dmIconRows) {
			pushEntry(row.icon_data, 'groupDmIcons', this._attachmentDmReference(row), row.id);
		}

		const { rows: groupRows } = await this.pool.query(
			`SELECT id, owner_id, name, visibility, deleted_at, icon_data, header_image FROM groups
			 WHERE icon_data = ANY($1::text[]) OR header_image = ANY($1::text[])
			 LIMIT 500`,
			[keys],
		);
		for (const row of groupRows) {
			const group = {
				id: String(row.id),
				ownerId: Number(row.owner_id),
				name: row.name || '',
				visibility: row.visibility,
				deletedAt: row.deleted_at || null,
			};
			for (const key of new Set([row.icon_data, row.header_image])) {
				if (key) pushEntry(key, 'groups', group, group.id);
			}
		}

		const profileIds = [...new Set((Array.isArray(profileUserIds) ? profileUserIds : [])
			.map(Number).filter((id) => Number.isSafeInteger(id) && id > 0))];
		if (profileIds.length > 0) {
			const { rows: profileRows } = await this.pool.query(
				`SELECT id, name, icon_data, header_image FROM users
				 WHERE id = ANY($2::int[]) AND (icon_data = ANY($1::text[]) OR header_image = ANY($1::text[]))
				 LIMIT 500`,
				[keys, profileIds],
			);
			for (const row of profileRows) {
				for (const [kind, key] of [['avatar', row.icon_data], ['header', row.header_image]]) {
					if (key) pushEntry(key, 'profiles', { id: Number(row.id), name: row.name || '', kind }, row.id);
				}
			}
		}

		const { rows: spaceRows } = await this.pool.query(
			`SELECT id, owner_id, name, visibility, icon_data, header_image FROM spaces
			 WHERE icon_data = ANY($1::text[]) OR header_image = ANY($1::text[])
			 LIMIT 500`,
			[keys],
		);
		for (const row of spaceRows) {
			const space = {
				id: String(row.id),
				ownerId: Number(row.owner_id),
				name: row.name || '',
				visibility: row.visibility,
			};
			for (const key of new Set([row.icon_data, row.header_image])) {
				if (key) pushEntry(key, 'spaces', space, space.id);
			}
		}

		const { rows: emojiRows } = await this.pool.query(
			`SELECT id, owner_id, data FROM hub_emoji_sets
			 WHERE ny_attachment_keys(data->'emojis') && $1::text[]
			 LIMIT 500`,
			[keys],
		);
		for (const row of emojiRows) {
			const data = parseJsonSafe(row.data, {});
			const emojis = Array.isArray(data?.emojis) ? data.emojis : [];
			for (const emoji of emojis) {
				const key = typeof emoji?.key === 'string' ? emoji.key : null;
				if (key) pushEntry(key, 'hubEmojiSets', { id: String(row.id), ownerId: Number(row.owner_id) }, row.id);
			}
		}

		return result;
	},

	_attachmentDmReference(row) {
		const member = parseJsonSafe(row.member, []);
		const memberList = Array.isArray(member) ? member.map(Number).filter(Number.isInteger) : [];
		const unread = parseJsonSafe(row.unread, {});
		return {
			id: String(row.id),
			member: memberList,
			accepted: Object.hasOwn(unread || {}, '_accepted')
				? (Array.isArray(unread._accepted) ? unread._accepted.map(Number).filter(Number.isInteger) : [])
				: memberList,
			authorIds: (row.author_ids || []).filter((id) => id != null).map(Number).filter(Number.isSafeInteger),
		};
	},
};

module.exports = { methods };
