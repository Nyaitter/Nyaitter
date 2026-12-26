'use strict';

const { parseJsonSafe } = require('./rowUtils');
const { postRowColumns, normalizePostRow } = require('./postRows');

const methods = {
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
		let posts = [];
		if (includePosts) {
			const { rows } = isIndexedAssetKey
				? await this.pool.query(
					`SELECT ${postRowColumns('p')} FROM posts p
					 WHERE p.attachments IS NOT NULL AND ny_attachment_keys(p.attachments) @> ARRAY[$1::text]
					 LIMIT 10`,
					[key],
				)
				: await this.pool.query(
					`SELECT ${postRowColumns('p')} FROM posts p
					 WHERE p.attachments @> $1::jsonb OR p.attachments @> $2::jsonb
					 LIMIT 10`,
					patterns,
				);
			posts = rows.map((row) => normalizePostRow(row)).filter(Boolean);
		}
		let groups = [];
		if (includeGroups) {
			const { rows } = await this.pool.query(
				`SELECT id, owner_id, visibility, deleted_at FROM groups
				 WHERE icon_data = $1 OR header_image = $1 LIMIT 10`,
				[key],
			);
			groups = rows.map(({ id, owner_id, visibility, deleted_at }) => ({ id, ownerId: owner_id, visibility, deletedAt: deleted_at }));
		}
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
};

module.exports = { methods };
